// Text helpers shared by the mail list and the reader.
export const countdown = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
export const secondsLeft = (until, now) => Math.max(0, Math.ceil((until - now) / 1000))
export const clock = value => new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
export const fullDate = value =>
  value == null
    ? '收件时间未知'
    : new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })
// List rows: time only for today, month/day this year, full date otherwise.
export function shortDate(value, now) {
  if (value == null) return '时间未知'
  const d = new Date(value), today = new Date(now)
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  if (d.getFullYear() === today.getFullYear()) return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
  return d.toLocaleDateString('zh-CN')
}
export const folderName = value => ({ inbox: '收件箱', junkemail: '垃圾邮件' })[value] || '全部邮件'
// The list shows the display name; the full address stays in the title and the reader.
export const senderName = mail => mail.sender?.match(/^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/)?.[1] || mail.sender || '未知发件人'
// Copyable only while inside the mail's own window (the server omits the code otherwise).
export const rowCode = (mail, now) => Boolean((mail.valid_code || mail.valid_link) && mail.expires_at > now)
// Parse an <input type="datetime-local"> value strictly so invalid values never
// turn into NaN and silently serialize as null (no expiration).
export function parseLocalDateTime(value) {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : NaN
}
// Share of the mail's window still left, 0–1, for the countdown bars.
export function windowLeft(mail, now) {
  if (!mail?.expires_at || mail.received_at == null) return 0
  return Math.max(0, Math.min(1, (mail.expires_at - now) / (mail.expires_at - mail.received_at || 1)))
}
