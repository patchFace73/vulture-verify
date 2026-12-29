import type { Env } from '../../worker/src/types';
import { AppError, assert } from '../../worker/src/errors';
import { constantTimeEqual, sha256 } from '../../worker/src/auth/crypto';
import { SMTP_REASONS, precheckRecipient, receiveDomain } from '../../worker/src/mail/domain';
import { log } from '../../worker/src/log';

const domainOf = (to: string) => to.trim().toLowerCase().split('@')[1] || '';
const smtpReasonFor = (error: AppError) =>
  SMTP_REASONS[error.message] || (error.code === 'sender_rejected' ? 'Sender rejected by mailbox policy' : 'Recipient does not exist or is closed');

export async function ingest(request: Request, env: Env, token: string) {
  assert(token.length >= 64, 'ingest_disabled', '投递入口未启用', 503);
  const supplied = request.headers.get('authorization') || '';
  assert(constantTimeEqual(supplied, `Bearer ${token}`), 'unauthorized', '投递凭据无效', 401);
  assert(request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'message/rfc822', 'invalid_delivery', '必须提交 RFC822 原文');
  const recipient = (request.headers.get('x-envelope-to') || '').trim().toLowerCase();
  const domain = domainOf(recipient);
  const envelopeFrom = (request.headers.get('x-envelope-from') || '').trim().toLowerCase().slice(0, 320);
  const id = request.headers.get('x-delivery-id') || '';
  const receivedAt = Number(request.headers.get('x-received-at'));
  assert(/^[a-zA-Z0-9_-]{16,128}$/.test(id) && recipient.length <= 320 && recipient.includes('@'), 'invalid_delivery', '投递标识或信封无效');
  assert(Number.isSafeInteger(receivedAt) && receivedAt > 0 && receivedAt <= Date.now() + 120_000, 'invalid_delivery', '首次收件时间无效');
  // Check delivery receipt and recipient/envelope-sender policy before reading
  // up to 25 MiB of raw MIME into memory.
  const existing = await env.DB.prepare('SELECT recipient,raw_hash,received_at FROM vv_ingest_deliveries WHERE id=?')
    .bind(id).first<{ recipient: string; raw_hash: string; received_at: number }>();
  if (!existing) {
    try {
      await precheckRecipient(env, recipient, receivedAt, envelopeFrom || undefined);
    } catch (error) {
      if (error instanceof AppError && (error.code === 'recipient_rejected' || error.code === 'sender_rejected')) {
        const detail = smtpReasonFor(error);
        log('mail.receive', { outcome: 'rejected', reason: error.code === 'sender_rejected' ? 'sender' : 'recipient', detail, domain });
        return Response.json({ status: 'rejected', permanent: true, code: error.code, smtp_reason: detail }, { status: 422 });
      }
      throw error;
    }
  }
  const raw = new Uint8Array(await request.arrayBuffer());
  assert(raw.length > 0, 'mail_empty', '邮件原文为空', 400);
  assert(raw.length <= 25 * 1024 * 1024, 'body_too_large', '邮件超过 25 MiB 限制', 413);
  const hash = await sha256(raw);
  if (existing) {
    assert(existing.recipient === recipient && existing.raw_hash === hash, 'delivery_conflict', '同一投递标识的信封或原文发生变化', 409);
  }
  const inserted = await env.DB.prepare('INSERT OR IGNORE INTO vv_ingest_deliveries VALUES(?,?,?,?,?)').bind(id, recipient, hash, receivedAt, Date.now()).run();
  const receipt = (await env.DB.prepare('SELECT * FROM vv_ingest_deliveries WHERE id=?').bind(id).first<{ recipient: string; raw_hash: string; received_at: number }>())!;
  assert(receipt.recipient === recipient && receipt.raw_hash === hash, 'delivery_conflict', '同一投递标识的信封或原文发生变化', 409);
  if (existing || inserted.meta.changes === 0) {
    const archived = await env.DB.prepare(`SELECT m.id,m.mailbox_id,m.received_at,m.parse_status
      FROM vv_mailboxes b JOIN vv_messages m ON m.mailbox_id=b.id
      WHERE b.source='domain' AND b.address=? AND m.upstream_id=?`).bind(recipient, hash)
      .first<{ id: string; mailbox_id: string; received_at: number | null; parse_status: string }>();
    if (archived) {
      const reportedTime = archived.received_at ?? receipt.received_at;
      const deduplicated = reportedTime !== receivedAt || (archived.received_at !== null && archived.received_at !== receipt.received_at);
      log('mail.receive', { outcome: 'accepted', domain, bytes: raw.length, mailbox_id: archived.mailbox_id, message_id: archived.id, parse_status: archived.parse_status, deduplicated: true });
      return Response.json({ status: 'ok', message_id: archived.id, received_at: new Date(reportedTime).toISOString(), ...(deduplicated ? { deduplicated: true } : {}) });
    }
  }
  try {
    const message = await receiveDomain(env, recipient, raw, receipt.received_at, envelopeFrom || undefined);
    const reportedTime = message.received_at ?? receipt.received_at;
    const deduplicated = reportedTime !== receivedAt || (message.received_at !== null && message.received_at !== receipt.received_at);
    log('mail.receive', { outcome: 'accepted', domain, bytes: raw.length, mailbox_id: message.mailbox_id, message_id: message.id, parse_status: message.parse_status, ...(deduplicated ? { deduplicated: true } : {}) });
    return Response.json({ status: 'ok', message_id: message.id, received_at: new Date(reportedTime).toISOString(), ...(deduplicated ? { deduplicated: true } : {}) });
  } catch (error) {
    if (error instanceof AppError && (error.code === 'recipient_rejected' || error.code === 'sender_rejected')) {
      // Only remove the receipt when no concurrent request has already archived
      // this exact message into vv_messages, keeping retry idempotency intact.
      await env.DB.prepare(`DELETE FROM vv_ingest_deliveries WHERE id=?
        AND NOT EXISTS(SELECT 1 FROM vv_mailboxes b JOIN vv_messages m ON m.mailbox_id=b.id
          WHERE b.source='domain' AND b.address=? AND m.upstream_id=?)`).bind(id, recipient, hash).run();
      const detail = smtpReasonFor(error);
      log('mail.receive', { outcome: 'rejected', reason: error.code === 'sender_rejected' ? 'sender' : 'recipient', detail, domain });
      return Response.json({ status: 'rejected', permanent: true, code: error.code, smtp_reason: detail }, { status: 422 });
    }
    throw error;
  }
}
