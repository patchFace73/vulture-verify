import type { Env, Mailbox } from '../types';
import { AppError, assert } from '../errors';
import { refreshImap } from './imap';
import { refreshGraph } from './graph';
import { refreshUrl } from './url';
import { withinDeadline } from './http';
import { log } from '../log';

// Best-effort sharing within an isolate; no cache after completion. A request
// requiring a wider Graph window must never reuse a narrower code query.
const pending = new WeakMap<D1Database, Map<string, { task: Promise<Refresh>; deadline: number }>>();
type Refresh = Awaited<ReturnType<typeof refreshImap>> | Awaited<ReturnType<typeof refreshGraph>> | Awaited<ReturnType<typeof refreshUrl>>;
// Claim this mailbox's current 5 s poll slot. True means this caller should do
// the upstream fetch for the slot: nobody claimed it yet, or the claimant
// covered a narrower window (later `since`) than this caller needs. A losing
// claim writes nothing, so pollers cost at most one write per mailbox per slot.
export const SLOT_MS = 5000;
export interface SlotResult {
  state: 'inflight' | 'ok' | 'incomplete' | 'time_unknown' | 'time_invalid' | 'time_future' | 'error';
  error_code: string | null;
  error_message: string | null;
  error_status: number | null;
  updated_at: number;
}
export async function claimRefreshSlot(env: Env, mailboxId: string, since: number, now = Date.now()) {
  const slot = Math.floor(now / SLOT_MS);
  const claimId = crypto.randomUUID();
  const won = await env.DB.prepare(`INSERT INTO vv_refresh_slots(mailbox_id,slot,since,claim_id,state,error_code,error_message,error_status,updated_at)
    SELECT ?,?,?,?,'inflight',NULL,NULL,NULL,? WHERE EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL)
    ON CONFLICT(mailbox_id) DO UPDATE SET slot=excluded.slot,since=excluded.since,claim_id=excluded.claim_id,state='inflight',error_code=NULL,error_message=NULL,error_status=NULL,updated_at=excluded.updated_at
    WHERE EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=excluded.mailbox_id AND deleted_at IS NULL)
      AND (vv_refresh_slots.slot<excluded.slot OR (vv_refresh_slots.slot=excluded.slot AND vv_refresh_slots.since>excluded.since))
    RETURNING slot,claim_id`).bind(mailboxId, slot, since, claimId, now, mailboxId).first<{ slot: number; claim_id: string }>();
  return { claimed: Boolean(won), slot, claimId: won?.claim_id ?? '' };
}
export async function completeRefreshSlot(
  env: Env,
  mailboxId: string,
  slot: number,
  claimId: string,
  outcome: { state: Exclude<SlotResult['state'], 'inflight'>; error?: AppError }
) {
  await env.DB.prepare(
    'UPDATE vv_refresh_slots SET state=?,error_code=?,error_message=?,error_status=?,updated_at=? WHERE mailbox_id=? AND slot=? AND claim_id=?'
  )
    .bind(
      outcome.state,
      outcome.error?.code ?? null,
      outcome.error?.message ?? null,
      outcome.error?.status ?? null,
      Date.now(),
      mailboxId,
      slot,
      claimId
    )
    .run()
    .catch(() => {});
}
export async function waitRefreshSlot(env: Env, mailboxId: string, slot: number, waitUntil: number, neededSince = Number.MAX_SAFE_INTEGER): Promise<SlotResult | null> {
  while (true) {
    const row = await env.DB.prepare('SELECT slot,since,state,error_code,error_message,error_status,updated_at FROM vv_refresh_slots WHERE mailbox_id=? AND slot>=?')
      .bind(mailboxId, slot)
      .first<SlotResult & { slot: number; since: number }>();
    if (!row || row.since > neededSince) return null;
    if (row.state !== 'inflight' || Date.now() >= waitUntil) return row;
    await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(1, waitUntil - Date.now()))));
  }
}
export async function refreshMailbox(env: Env, box: Mailbox, options: { since?: number; deadline?: number } = {}): Promise<Refresh> {
  assert(box.enabled && !box.deleted_at, 'mailbox_disabled', '邮箱已停止取件', 409);
  const deadline = options.deadline ?? Date.now() + 30_000;
  assert(deadline > Date.now(), 'upstream_timeout', '取件时间预算已耗尽', 504);
  assert(box.source === 'outlook_graph' || box.source === 'url' || box.source === 'imap', 'source_unavailable', '此来源尚未启用取件适配器', 503);
  let map = pending.get(env.DB);
  if (!map) { map = new Map(); pending.set(env.DB, map); }
  // Use the exact since boundary for Graph/IMAP; single-message URL ignores since.
  const credential = box.credential_id ? await env.DB.prepare('SELECT version FROM vv_credentials WHERE id=?').bind(box.credential_id).first<{ version: number }>() : null;
  const scopeSince = box.source === 'url' ? 'url' : (options.since ?? 'all');
  const key = `${box.id}:${credential?.version ?? 0}:${scopeSince}`;
  const active = map.get(key);
  if (active && active.deadline >= Math.min(deadline, Date.now() + 5_000)) return withinDeadline(active.task, deadline);
  const started = Date.now();
  const run = box.source === 'outlook_graph' ? refreshGraph(env, box, options.since, deadline) : box.source === 'imap' ? refreshImap(env, box, options.since, deadline) : refreshUrl(env, box, deadline);
  // One line per real upstream fetch (not per shared waiter): codes and counts only.
  const task = run.then(result => {
    log('source.refresh', { source: box.source, mailbox_id: box.id, outcome: result.status, archived: 'archived' in result ? result.archived : undefined, ms: Date.now() - started });
    return result;
  }, error => {
    log('source.refresh', { source: box.source, mailbox_id: box.id, outcome: 'error', error_code: error instanceof Error && 'code' in error ? String(error.code) : 'internal_error', ms: Date.now() - started });
    throw error;
  });
  const entry = { task, deadline };
  map.set(key, entry);
  try { return await task; } finally { if (map.get(key) === entry) map.delete(key); }
}
