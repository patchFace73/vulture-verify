import type { Env } from '../types';
import { assert } from '../errors';
import { senderCondition, senderMatches } from '../rules/engine';
export interface SenderFilter {
  id: string; action: 'block' | 'allow'; sender: string; sender_match: 'exact' | 'regex';
  mailbox_id: string | null; note: string | null; created_at: number;
}
export const FILTER_LIMIT = 200;
export function filterInput(input: any): Omit<SenderFilter, 'id' | 'created_at'> {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'invalid_filter', '过滤规则格式无效');
  assert(input.action === 'block' || input.action === 'allow', 'invalid_filter', '动作必须是 block 或 allow');
  const { sender, sender_match } = senderCondition(input);
  assert(sender, 'invalid_filter', '请填写发件人条件');
  const mailbox_id = input.mailbox_id || null;
  assert(mailbox_id === null || typeof mailbox_id === 'string' && mailbox_id.length <= 100, 'invalid_filter', '邮箱无效');
  // A global allow list would reject everything sent to catch-all addresses.
  assert(input.action === 'block' || mailbox_id, 'invalid_filter', '白名单必须指定邮箱');
  const note = input.note == null || input.note === '' ? null : input.note;
  assert(note === null || typeof note === 'string' && note.length <= 200, 'invalid_filter', '备注最多 200 字符');
  return { action: input.action, sender, sender_match, mailbox_id, note };
}
// Block (global or this mailbox) wins across all observed senders (envelope
// MAIL FROM + all MIME From headers); then, if this mailbox has any allow
// entry, every required sender (all MIME From headers, or envelope fallback)
// must match one. Senders can be forged: this reduces noise, it is not auth.
export function decide(filters: SenderFilter[], mailboxId: string | null, sender: string | string[], requiredAllowSenders?: string[]): 'accept' | 'blocked' | 'not_allowed' {
  const scoped = filters.filter(f => f.mailbox_id === null || f.mailbox_id === mailboxId);
  const list = (Array.isArray(sender) ? sender : [sender]).map(s => s.trim().toLowerCase());
  const nonEmpty = [...new Set(list.filter(Boolean))];
  if (nonEmpty.some(addr => scoped.some(f => f.action === 'block' && senderMatches(f, addr)))) return 'blocked';
  const allows = scoped.filter(f => f.action === 'allow');
  if (!allows.length) return 'accept';
  const required = requiredAllowSenders
    ? [...new Set(requiredAllowSenders.map(s => s.trim().toLowerCase()).filter(Boolean))]
    : (list[0] ? [list[0]] : []);
  return required.length > 0 && required.every(addr => allows.some(f => senderMatches(f, addr))) ? 'accept' : 'not_allowed';
}
export async function senderDecision(env: Env, mailboxId: string | null, sender: string | string[], requiredAllowSenders?: string[]) {
  const rows = await env.DB.prepare(`SELECT * FROM vv_sender_filters WHERE mailbox_id IS NULL ${mailboxId ? 'OR mailbox_id=?' : ''} LIMIT ${FILTER_LIMIT}`)
    .bind(...(mailboxId ? [mailboxId] : [])).all<SenderFilter>();
  return decide(rows.results, mailboxId, sender, requiredAllowSenders);
}
