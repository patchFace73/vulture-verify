import type { Env, Mailbox, MessageRow } from '../types';
import { liveMessage } from '../mail/messages';
import { AppError, assert } from '../errors';
import { microsoftTokenMeta, invalidateMicrosoftToken } from './credentials';
import { readBounded, retryAfter } from './http';
import { commonParseMail } from '../common';

export async function ensureGraphMime(env: Env, message: MessageRow): Promise<MessageRow> {
  if (message.raw_key) return message;
  const box = await env.DB.prepare("SELECT * FROM vv_mailboxes WHERE id=? AND source='outlook_graph' AND deleted_at IS NULL AND enabled=1").bind(message.mailbox_id).first<Mailbox>();
  assert(box?.credential_id, 'mailbox_disabled', 'Graph 连接已停止，无法下载尚未保存的原文', 409);
  assert(!box.retry_after || box.retry_after <= Date.now(), 'upstream_rate_limited', 'Graph 正在等待上游退避', 503);
  const deadline = Date.now() + 30_000;
  let auth = await microsoftTokenMeta(env, box.credential_id, 'graph', deadline);
  let response: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch(`https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(message.upstream_id)}/$value`, {
        headers: { Authorization: `Bearer ${auth.token}`, Prefer: 'IdType="ImmutableId"', Accept: 'message/rfc822' },
        redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, deadline - Date.now()))
      });
    } catch { throw new AppError('upstream_network', 'Graph 原文下载失败', 502); }
    if (response.status === 401) {
      void response.body?.cancel().catch(() => {});
      await invalidateMicrosoftToken(env, box.credential_id, 'graph', auth.token);
      if (auth.cached && attempt === 0 && Date.now() < deadline) {
        auth = await microsoftTokenMeta(env, box.credential_id, 'graph', deadline);
        continue;
      }
      await env.DB.prepare("UPDATE vv_mailboxes SET status='authorization_expired',auth_status='authorization_expired',read_status='authorization_expired' WHERE id=? AND deleted_at IS NULL AND (status<>'authorization_expired' OR auth_status<>'authorization_expired' OR read_status<>'authorization_expired')")
        .bind(box.id).run();
      throw new AppError('authorization_expired', 'Graph 授权已失效', 502);
    }
    break;
  }
  if (response.status === 429) {
    const retry = retryAfter(response.headers.get('Retry-After'));
    await env.DB.prepare("UPDATE vv_mailboxes SET status='upstream_rate_limited',read_status='upstream_rate_limited',retry_after=? WHERE id=? AND deleted_at IS NULL AND (status<>'upstream_rate_limited' OR read_status<>'upstream_rate_limited' OR retry_after IS NULL OR retry_after<?)").bind(retry, box.id, retry).run();
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new AppError(response.status === 429 ? 'upstream_rate_limited' : response.status === 403 ? 'permission_denied' : response.status === 404 ? 'upstream_message_missing' : 'upstream_failure', 'Graph 无法提供此邮件原文', response.status === 429 ? 503 : 502);
  }
  const raw = await readBounded(response, 25 * 1024 * 1024, deadline);
  let attachments: Awaited<ReturnType<typeof commonParseMail>>['attachments'] = [], attachmentsTruncated = false, parseStatus = 'ready';
  try {
    const parsedMail = await commonParseMail(raw);
    attachments = parsedMail.attachments;
    attachmentsTruncated = Boolean(parsedMail.attachmentsTruncated);
  } catch { parseStatus = 'parse_failed'; }
  // Same `<n>-<kind>` key form as archive.ts. Older Graph objects were written as
  // `raw` / `attachment-<n>`; backup and restore still accept those.
  const attempt = crypto.randomUUID(), rawKey = `${message.id}/${attempt}/0-raw`;
  const objects = [
    { key: rawKey, kind: 'raw', bytes: raw, name: null as string | null, mime: 'message/rfc822', cid: null as string | null },
    ...attachments.map((a, i) => ({ key: `${message.id}/${attempt}/${i + 1}-attachment`, kind: 'attachment', bytes: a.content,
      name: a.filename, mime: a.mimeType, cid: a.contentId || null }))
  ];
  const now = Date.now();
  const objectKeysJson = JSON.stringify(objects.map(o => o.key));
  const objectMetaJson = JSON.stringify(objects.map(o => ({ key: o.key, kind: o.kind, filename: o.name, mime: o.mime, size: o.bytes.byteLength, cid: o.cid })));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO vv_objects(key,kind,filename,mime_type,size,content_id,created_at)
      SELECT json_extract(value,'$.key'),json_extract(value,'$.kind'),json_extract(value,'$.filename'),
      json_extract(value,'$.mime'),json_extract(value,'$.size'),json_extract(value,'$.cid'),? FROM json_each(?)`
    ).bind(now, objectMetaJson),
    env.DB.prepare('INSERT INTO vv_cleanup_jobs(key,next_attempt) SELECT value,? FROM json_each(?)').bind(now + 600_000, objectKeysJson)
  ]);
  try {
    for (const object of objects) {
      await env.BUCKET.put(object.key, object.bytes, { httpMetadata: { contentType: object.mime } });
      object.bytes = new Uint8Array(0);
    }
  } catch (error) {
    await env.DB.prepare('UPDATE vv_cleanup_jobs SET next_attempt=? WHERE key IN (SELECT value FROM json_each(?))').bind(now, objectKeysJson).run().catch(() => {});
    throw error;
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE vv_messages SET raw_key=?,mime_status=?,attachments_truncated=? WHERE id=? AND raw_key IS NULL AND deleted_at IS NULL
      AND EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND enabled=1 AND deleted_at IS NULL)`).bind(rawKey, parseStatus, Number(attachmentsTruncated), message.id, box.id),
    env.DB.prepare(`UPDATE vv_objects SET message_id=? WHERE key IN (SELECT value FROM json_each(?))
      AND EXISTS(SELECT 1 FROM vv_messages WHERE id=? AND raw_key=? AND deleted_at IS NULL)`).bind(message.id, objectKeysJson, message.id, rawKey),
    env.DB.prepare('DELETE FROM vv_cleanup_jobs WHERE key IN (SELECT key FROM vv_objects WHERE key IN (SELECT value FROM json_each(?)) AND message_id=?)').bind(objectKeysJson, message.id),
    env.DB.prepare('UPDATE vv_cleanup_jobs SET next_attempt=? WHERE key IN (SELECT key FROM vv_objects WHERE key IN (SELECT value FROM json_each(?)) AND message_id IS NULL)').bind(now, objectKeysJson)
  ]);
  const current = await liveMessage(env, message.id);
  assert(current?.raw_key, 'mailbox_disabled', '下载期间邮件或连接已停止', 409);
  return current;
}
