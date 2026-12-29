import type { Env, Mailbox } from '../types';
import { assert, AppError } from '../errors';
import { decrypt, masterKeys } from '../auth/crypto';
import { archiveWithResult } from '../mail/archive';
import { fetchUrl } from './url-http';
import { parseUrlMail, type UrlConfig } from './url-parse';
import { retryAfter } from './http';

export async function loadUrlConfigWithVersion(env: Env, mailbox: Mailbox): Promise<{ config: UrlConfig; version: number }> {
  assert(mailbox.source === 'url' && mailbox.credential_id, 'invalid_source', 'URL 来源配置不存在', 409);
  const row = await env.DB.prepare('SELECT encrypted,version FROM vv_credentials WHERE id=?').bind(mailbox.credential_id).first<{ encrypted: string; version: number }>();
  assert(row, 'credential_missing', 'URL 配置不存在', 409);
  return { config: JSON.parse(await decrypt(row.encrypted, masterKeys(env), `credential:${mailbox.credential_id}`)), version: row.version };
}
export async function loadUrlConfig(env: Env, mailbox: Mailbox): Promise<UrlConfig> {
  return (await loadUrlConfigWithVersion(env, mailbox)).config;
}
export async function refreshUrl(env: Env, mailbox: Mailbox, deadline = Date.now() + 15_000) {
  assert(!mailbox.retry_after || mailbox.retry_after <= Date.now(), 'upstream_rate_limited', 'URL 正在等待上游退避', 503);
  try {
    const config = await loadUrlConfig(env, mailbox);
    const response = await fetchUrl(config, deadline);
    if (response.status === 429) {
      const retry = retryAfter(response.retryAfter);
      await env.DB.prepare("UPDATE vv_mailboxes SET status='upstream_rate_limited',retry_after=? WHERE id=? AND deleted_at IS NULL AND (status<>'upstream_rate_limited' OR retry_after IS NULL OR retry_after<?)").bind(retry, mailbox.id, retry).run();
      throw new AppError('upstream_rate_limited', 'URL 上游限流，请稍后重试', 503);
    }
    assert(response.status >= 200 && response.status < 300, 'upstream_failure', 'URL 上游取件失败', 502);
    const parsed = await parseUrlMail(response.bytes, response.contentType, config, { runDefaultExtract: false });
    const { message, created } = await archiveWithResult(env, mailbox, { upstreamId: parsed.identity, receivedAt: parsed.receivedAtForArchive, parsed: parsed.mail,
      raw: response.bytes, rawMime: parsed.format === 'eml' ? 'message/rfc822' : response.contentType.split(';')[0] || 'application/octet-stream' });
    // A previously unknown stable identity (or time-bound content identity that
    // arrived slightly ahead of Worker clock) may gain its verified timestamp once,
    // bounded to +60s past initial archive time so stale mail can never be revived.
    if (
      (parsed.stableId || parsed.identityStrategy === 'received_time_and_content') &&
      parsed.timeState === 'known' &&
      parsed.receivedAt !== null &&
      parsed.receivedAt <= message.created_at + 60_000 &&
      message.received_at === null &&
      !message.deleted_at
    ) {
      await env.DB.batch([
        env.DB.prepare('UPDATE vv_receipts SET received_at=? WHERE mailbox_id=? AND upstream_id=? AND received_at IS NULL').bind(parsed.receivedAt, mailbox.id, parsed.identity),
        env.DB.prepare('UPDATE vv_messages SET received_at=?,expires_at=?+ttl_seconds*1000 WHERE id=? AND received_at IS NULL AND deleted_at IS NULL').bind(parsed.receivedAt, parsed.receivedAt, message.id)
      ]);
    }
    const status = parsed.timeState === 'known' ? 'ready' : `time_${parsed.timeState}`;
    await env.DB.prepare('UPDATE vv_mailboxes SET status=?,retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status<>? OR retry_after IS NOT NULL)').bind(status, mailbox.id, status).run();
    return {
      status: 'ok' as const,
      archived: created ? 1 : 0,
      pages: 1,
      time_state: parsed.timeState,
      ...(parsed.timeState === 'future' && parsed.receivedAt !== null ? { future_at: parsed.receivedAt } : {}),
      message_id: message.id,
      limitation: parsed.limitation
    };
  } catch (e) {
    if (e instanceof AppError && e.code !== 'upstream_rate_limited' && e.code !== 'mailbox_disabled') await env.DB.prepare('UPDATE vv_mailboxes SET status=? WHERE id=? AND deleted_at IS NULL AND status<>?').bind(e.code, mailbox.id, e.code).run();
    throw e;
  }
}
