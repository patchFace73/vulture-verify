// Hand-off from the reader to the rules page: "write a rule from this mail".
// Only identifiers and headers travel (id, subject, sender address); the body is
// read server-side by message_id when the rule is tested.
import { readSessionStorage, removeSessionStorage, writeSessionStorage } from './storage'
const KEY = 'vv-rule-from-mail'
export function stashRuleDraft(mail) {
  writeSessionStorage(KEY, JSON.stringify({ id: mail.id, subject: mail.subject || '', sender: mail.sender_address || '' }))
}
export function takeRuleDraft() {
  const raw = readSessionStorage(KEY)
  removeSessionStorage(KEY)
  try { const v = JSON.parse(raw); return v && typeof v.id === 'string' ? v : null } catch { return null }
}
