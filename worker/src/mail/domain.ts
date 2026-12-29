// Domain/address handling evolved from the upstream newAddress + email entry.
import type { Env, Mailbox, ParsedMail } from '../types';
import { assert } from '../errors';
import { commonParseMail, extractRawFromAddresses, parseHeaderAddresses } from '../common';
import { sha256 } from '../auth/crypto';
import { archive } from './archive';
import { senderDecision } from './sender-filter';
import { log } from '../log';

export function addressPolicy(env: Pick<Env, 'MIN_ADDRESS_LEN' | 'MAX_ADDRESS_LEN' | 'ADDRESS_CHARSET'>) {
  const min = env.MIN_ADDRESS_LEN ?? 1, max = env.MAX_ADDRESS_LEN ?? 30;
  const alphabet = env.ADDRESS_CHARSET ?? 'abcdefghijklmnopqrstuvwxyz0123456789';
  assert(/^[a-z0-9._+-]+$/.test(alphabet) && alphabet.replaceAll('.', '').length > 0 && new Set(alphabet).size === alphabet.length && Number.isInteger(min) && Number.isInteger(max) && max >= min && max <= 64 && min > 0,
    'invalid_address_config', '地址字符集或长度配置无效', 503);
  return { min, max, alphabet };
}
export function domainAddress(env: Env, prefix: string | undefined, domain: string | undefined) {
  const domains = env.DOMAINS.map(s => s.trim().toLowerCase());
  const host = (domain || domains[0] || '').trim().toLowerCase();
  assert(domains.includes(host), 'invalid_domain', '域名未配置');
  const { min, max, alphabet } = addressPolicy(env);
  let name = prefix?.trim().toLowerCase();
  if (!name) {
    name = '';
    const length = Math.max(min, Math.min(12, max));
    // Rejection sampling avoids bias from modulo reduction.
    while (name.length < length) {
      const allowed = !name || name.endsWith('.') || name.length === length - 1 ? alphabet.replaceAll('.', '') : alphabet;
      const n = crypto.getRandomValues(new Uint8Array(1))[0];
      if (n < 256 - 256 % allowed.length) name += allowed[n % allowed.length];
    }
  }
  assert(name.length >= min && name.length <= max && [...name].every(c => alphabet.includes(c)) && !name.startsWith('.') && !name.endsWith('.') && !name.includes('..'),
    'invalid_address', '邮箱前缀不符合字符或长度要求');
  return `${name}@${host}`;
}
// Catch-all inbound mail accepts standard RFC 5322 local-part characters
// (a-z, 0-9, ., _, +, -, length 1–64, no leading/trailing/consecutive dots)
// independently of the stricter random-generation charset.
function validCatchAllLocal(local: string) {
  return local.length >= 1 && local.length <= 64 && /^[a-z0-9._+-]+$/.test(local) && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..');
}
export async function createDomainMailbox(env: Env, input: { prefix?: string; domain?: string; expires_at?: number | null; ttl_seconds?: number | null }, { catchAll = false } = {}) {
  const host = (input.domain || env.DOMAINS[0] || '').trim().toLowerCase();
  const address = catchAll
    ? (() => {
        const local = (input.prefix || '').trim().toLowerCase();
        assert(env.DOMAINS.map(s => s.trim().toLowerCase()).includes(host), 'recipient_rejected', '不接受此收件域名');
        assert(validCatchAllLocal(local), 'recipient_rejected', '收件地址格式无效');
        return `${local}@${host}`;
      })()
    : domainAddress(env, input.prefix, input.domain);
  const now = Date.now();
  assert(input.expires_at == null || Number.isSafeInteger(input.expires_at) && input.expires_at > now, 'invalid_expiry', '地址过期时间无效');
  assert(input.ttl_seconds == null || Number.isInteger(input.ttl_seconds) && input.ttl_seconds >= 180 && input.ttl_seconds <= 300, 'invalid_ttl', '有效期必须为 180–300 秒');
  const id = `mb_${crypto.randomUUID()}`;
  const result = await env.DB.prepare(`INSERT OR IGNORE INTO vv_mailboxes(id,source,address,name,status,expires_at,ttl_seconds,created_at)
    VALUES(?,'domain',?,?,'ready',?,?,?)`).bind(id, address, address, input.expires_at ?? null, input.ttl_seconds ?? null, now).run();
  assert(result.meta.changes === 1, 'address_exists', '地址已存在或已删除，不能自动重建', 409);
  return (await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(id).first<Mailbox>())!;
}
const closedReason = (b: Mailbox, receivedAt: number) =>
  b.deleted_at ? '地址已删除' : !b.enabled ? '地址已停用' : b.expires_at && b.expires_at <= receivedAt ? '地址已过期' : null;
function normalizeEnvelopeSender(raw?: string): string {
  if (!raw?.trim()) return '';
  const parsed = parseHeaderAddresses(raw);
  if (parsed.length && parsed[0].address) return parsed[0].address;
  return raw.trim().replace(/^<+|>+$/g, '').trim().toLowerCase();
}
// Lightweight pre-read guard: checks domain, mailbox state, catch-all validity
// and SMTP envelope sender blocklist before buffering a up-to-25 MiB raw stream.
export async function precheckRecipient(env: Env, to: string, receivedAt: number, envelopeFrom?: string) {
  const address = to.trim().toLowerCase();
  const [prefix, host, extra] = address.split('@');
  assert(prefix && host && !extra && env.DOMAINS.map(x => x.trim().toLowerCase()).includes(host), 'recipient_rejected', '不接受此收件域名');
  const mailbox = await env.DB.prepare("SELECT * FROM vv_mailboxes WHERE source='domain' AND address=?").bind(address).first<Mailbox>();
  assert(mailbox ? !closedReason(mailbox, receivedAt) : env.CATCH_ALL === 'create', 'recipient_rejected', mailbox ? closedReason(mailbox, receivedAt)! : '地址未登记');
  if (!mailbox) assert(validCatchAllLocal(prefix), 'recipient_rejected', '收件地址格式无效');
  const cleanEnvelopeFrom = normalizeEnvelopeSender(envelopeFrom);
  if (cleanEnvelopeFrom) {
    const decision = await senderDecision(env, mailbox?.id ?? null, cleanEnvelopeFrom);
    if (decision === 'blocked') assert(false, 'sender_rejected', '发件人已被屏蔽');
  }
  return { address, prefix, host, mailbox, cleanEnvelopeFrom };
}
export async function receiveDomain(env: Env, to: string, raw: Uint8Array, receivedAt: number, envelopeFrom?: string) {
  const { address, prefix, host, mailbox: initial, cleanEnvelopeFrom } = await precheckRecipient(env, to, receivedAt, envelopeFrom);
  const find = () => env.DB.prepare("SELECT * FROM vv_mailboxes WHERE source='domain' AND address=?").bind(address).first<Mailbox>();
  let mailbox = initial;
  const headerFroms = extractRawFromAddresses(raw);
  let parsed: ParsedMail, status = 'ok';
  try { parsed = await commonParseMail(raw); }
  catch {
    status = 'failed';
    parsed = { sender: headerFroms[0] || cleanEnvelopeFrom || '', senderAddress: headerFroms[0] || cleanEnvelopeFrom, subject: '解析失败', text: '', html: '', headers: [], attachments: [] };
  }
  // Check blocklist against EVERY observed sender (parsed From, independent
  // raw From header scan, and SMTP envelope MAIL FROM), so malformed MIME or
  // multi-From headers cannot bypass sender filters. Allow lists must match
  // EVERY MIME From address (falling back to envelope MAIL FROM if absent).
  const mimeFroms = [...new Set([...(parsed.senderAddress ? [parsed.senderAddress] : []), ...(parsed.fromAddresses ?? []), ...headerFroms].filter(Boolean))];
  const requiredAllow = mimeFroms.length ? mimeFroms : (cleanEnvelopeFrom ? [cleanEnvelopeFrom] : []);
  const senders = [...mimeFroms, cleanEnvelopeFrom];
  const decision = await senderDecision(env, mailbox?.id ?? null, senders, requiredAllow);
  assert(decision === 'accept', 'sender_rejected', decision === 'blocked' ? '发件人已被屏蔽' : '发件人不在此邮箱的白名单中');
  if (!mailbox) {
    try { mailbox = await createDomainMailbox(env, { prefix, domain: host }, { catchAll: true }); }
    catch (e) { mailbox = await find(); if (!mailbox) throw e; }
    // A concurrent delivery may have created it; a fresh address has no allow list yet.
    assert(!closedReason(mailbox, receivedAt), 'recipient_rejected', closedReason(mailbox, receivedAt) || '');
  }
  // Envelope mailbox + exact MIME identity deduplicates transport re-delivery;
  // changed MIME, including received headers, remains a separate message.
  try {
    return await archive(env, mailbox, { upstreamId: await sha256(raw), receivedAt, parsed, raw, parseStatus: status });
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'mailbox_disabled') {
      const latest = await find();
      const reason = latest ? closedReason(latest, receivedAt) : '地址已删除';
      assert(false, 'recipient_rejected', reason || '地址已停用');
    }
    throw e;
  }
}
// SMTP reply text must be ASCII (RFC 5321); non-ASCII reasons are mangled or
// replaced by the sending server, so bounces need these plain English forms.
export const SMTP_REASONS: Record<string, string> = {
  '不接受此收件域名': 'Recipient domain is not accepted here', '地址未登记': 'No such mailbox',
  '收件地址格式无效': 'Recipient address is not valid here',
  '地址已停用': 'Mailbox is disabled', '地址已过期': 'Mailbox has expired', '地址已删除': 'Mailbox has been deleted',
  '发件人已被屏蔽': 'Sender is blocked by the recipient', '发件人不在此邮箱的白名单中': 'Sender is not on this mailbox allow list'
};
// Logs carry the recipient domain, sizes and ids only: never local parts,
// senders, subjects or bodies.
const domainOf = (to: string) => to.trim().toLowerCase().split('@')[1] || '';
export async function email(message: ForwardableEmailMessage, env: Env) {
  // Maintenance must refuse before touching the envelope or stream.
  if (env.MAINTENANCE_MODE === 'true') { log('mail.receive', { outcome: 'deferred', reason: 'maintenance' }); throw new Error('Maintenance: delivery not archived'); }
  const receivedAt = Date.now(), domain = domainOf(message.to);
  if (message.rawSize > 25 * 1024 * 1024) { log('mail.receive', { outcome: 'rejected', reason: 'too_large', domain, bytes: message.rawSize }); message.setReject('Message exceeds the 25 MiB size limit'); return; }
  try {
    // Reject invalid domains, stopped/unregistered recipients, and blocked
    // envelope senders before allocating up to 25 MiB for the raw stream.
    await precheckRecipient(env, message.to, receivedAt, message.from);
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const archived = await receiveDomain(env, message.to, raw, receivedAt, message.from);
    log('mail.receive', { outcome: 'accepted', domain, bytes: raw.length, mailbox_id: archived.mailbox_id, message_id: archived.id, parse_status: archived.parse_status });
  } catch (e) {
    if (e instanceof Error && 'code' in e && (e.code === 'recipient_rejected' || e.code === 'sender_rejected')) {
      const reason = SMTP_REASONS[e.message] || 'Message rejected';
      log('mail.receive', { outcome: 'rejected', reason: e.code === 'sender_rejected' ? 'sender' : 'recipient', detail: reason, domain });
      message.setReject(reason);
    } else {
      // Retryable storage errors must not silently accept and lose mail.
      log('mail.receive', { outcome: 'error', domain, error_code: e instanceof Error && 'code' in e ? String(e.code) : 'internal_error' });
      throw e;
    }
  }
}
