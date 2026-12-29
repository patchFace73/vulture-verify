import type { Env, MessageRow } from '../types';
import { assert } from '../errors';

export interface MailFilters { since?: number; from?: string; subject?: string; folder?: string }
export function filters(query: Record<string, string>): MailFilters {
  const since = query.since === undefined ? undefined : Date.parse(query.since);
  assert(since === undefined || Number.isFinite(since), 'invalid_since', 'since 必须是有效时间');
  assert(!query.from || query.from.length <= 320, 'invalid_from', '发件人地址过长');
  assert(!query.subject || query.subject.length <= 500, 'invalid_subject', '主题筛选过长');
  assert(!query.folder || ['inbox', 'junkemail'].includes(query.folder), 'invalid_folder', '文件夹筛选无效');
  return { since, from: query.from?.toLowerCase(), subject: query.subject, folder: query.folder || undefined };
}
export function filterSql(f: MailFilters, alias = 'm') {
  const clauses: string[] = [], params: (string | number)[] = [];
  if (f.since !== undefined) { clauses.push(`${alias}.received_at>=?`); params.push(f.since); }
  if (f.from) { clauses.push(`${alias}.sender_address=?`); params.push(f.from); }
  if (f.subject) { clauses.push(`instr(lower(${alias}.subject),lower(?))>0`); params.push(f.subject); }
  if (f.folder) { clauses.push(`${alias}.mailbox_folder=?`); params.push(f.folder); }
  return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
}
export function isFresh(received: number | null, expires: number | null, now: number) {
  return received !== null && expires !== null && received <= now && now < expires;
}
export async function localCode(env: Env, mailboxId: string, f: MailFilters = {}, clock = Date.now) {
  const now = clock(), where = filterSql(f);
  const row = await env.DB.prepare(`SELECT m.id,m.mailbox_id,m.source,m.sender_address,m.received_at,m.expires_at,
    e.status,e.code,e.link,e.type,e.confidence,e.rule FROM vv_messages m JOIN vv_extractions e ON e.message_id=m.id
    WHERE m.mailbox_id=? AND m.deleted_at IS NULL AND m.received_at>? AND m.received_at<=? AND m.expires_at>?
    AND (e.status='ok' OR (e.status='ambiguous' AND e.candidates<>'[]')) ${where.sql} ORDER BY m.received_at DESC,m.id DESC LIMIT 1`)
    // The schema caps each immutable receipt TTL at 300s. Older receipts cannot
    // be fresh, so bound the indexed scan even when no candidate matches.
    .bind(mailboxId, now - 300_000, now, now, ...where.params).first<MessageRow & { status: string; code: string; link: string; type: string; confidence: number; rule: string }>();
  const responseAt = clock(), server_time = new Date(responseAt).toISOString();
  if (row && isFresh(row.received_at, row.expires_at, responseAt)) {
    if (row.status === 'ambiguous') return { status: 'ambiguous', code: null, link: null, reason: 'multiple_candidates', message_id: row.id, server_time };
    return { status: 'ok', code: row.code, link: row.link, type: row.type, message_id: row.id, mailbox_id: row.mailbox_id,
      source: row.source, from: row.sender_address, received_at: new Date(row.received_at!).toISOString(),
      expires_at: new Date(row.expires_at!).toISOString(), server_time,
      remaining_seconds: Math.max(0, Math.ceil((row.expires_at! - responseAt) / 1000)), confidence: row.confidence, rule: row.rule };
  }
  const noSince = filterSql({ ...f, since: undefined });
  const createdBound = f.since !== undefined ? Math.max(now - 300_000, f.since - 1) : now - 300_000;
  const unknown = await env.DB.prepare(`SELECT m.id FROM vv_messages m WHERE m.mailbox_id=? AND m.deleted_at IS NULL AND m.received_at IS NULL AND m.created_at>? ${noSince.sql} LIMIT 1`)
    .bind(mailboxId, createdBound, ...noSince.params).first();
  return { status: unknown ? 'time_unknown' : 'not_found', code: null, link: null,
    reason: unknown ? 'received_time_unknown' : 'no_unexpired_match', server_time: new Date(clock()).toISOString() };
}
