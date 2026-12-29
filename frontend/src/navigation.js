// Pages in PRD 4.10 order; `source` marks the four mail pages. Graph and IMAP
// are separate routes. /developer, because /api/* belongs to the backend.
export const PAGES = [
  { key: 'domain', name: '域名邮箱', short: '域名', source: 'domain' }, { key: 'outlook', name: 'Outlook Graph', short: 'Graph', source: 'outlook_graph' },
  { key: 'imap', name: 'IMAP', short: 'IMAP', source: 'imap' }, { key: 'url', name: 'URL 邮箱', short: 'URL', source: 'url' },
  { key: 'otp', name: '2FA', short: '2FA' }, { key: 'rules', name: '提取规则', short: '规则' }, { key: 'developer', name: 'API', short: 'API' }, { key: 'settings', name: '设置', short: '设置' }
].map((page, i) => ({ ...page, number: String(i + 1).padStart(2, '0') }))
export const pageOf = key => PAGES.find(page => page.key === key) ?? PAGES[0]
export const pageOfSource = source => PAGES.find(page => page.source === source) ?? PAGES[0]
export const pageFromPath = path => pageOf(path.replace(/^\/+|\/+$/g, '')).key

// Opening one mailbox from elsewhere (command palette, standby screen). The
// workspace may not be mounted yet, so the request waits here until the page of
// the right source takes it; the page being left must not.
let requested = null
export function requestMailbox({ id, source }) {
  requested = { id, source }
  window.dispatchEvent(new CustomEvent('vv-open-mailbox'))
}
export function takeRequestedMailbox(source) {
  if (requested?.source !== source) return null
  const { id } = requested
  requested = null
  return id
}
