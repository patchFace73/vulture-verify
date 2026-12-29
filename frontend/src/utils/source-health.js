// One line of connection state for external sources, plus what the user can do.
// Status codes come from worker/src/sources (error.code values written to
// vv_mailboxes.status/auth_status/read_status).
const LABELS = {
  ready: '正常',
  connection_verified: '连接验证通过',
  unverified: '未验证',
  imap_authorization: 'IMAP 授权失败',
  imap_auth_unsupported: '不支持的 IMAP 认证方式',
  imap_network: 'IMAP 网络错误',
  imap_disconnected: '连接中断',
  imap_folder_mapping: '目录识别失败',
  imap_protocol: 'IMAP 协议错误',
  imap_command_failed: 'IMAP 命令失败',
  imap_message_too_large: '邮件过大',
  time_unknown: '时间未知',
  time_invalid: '时间无效',
  time_future: '未来时间',
  permission_denied: '无权限',
  authorization_expired: '授权失效',
  credential_missing: '凭据缺失',
  refresh_busy: '正在刷新',
  upstream_authorization: '上游授权失败',
  upstream_rate_limited: '限流中',
  upstream_network: '网络错误',
  upstream_timeout: '上游超时',
  upstream_failure: '上游响应失败',
  upstream_invalid_response: '上游响应格式无效',
  upstream_invalid_page: '上游分页地址无效',
  upstream_invalid_time: '上游时间无效',
  upstream_incomplete_body: '邮件正文不完整',
  upstream_encoding: '响应编码不支持',
  url_dns_failed: 'URL 解析失败',
  url_private_target: 'URL 指向内网目标',
  url_redirect_limit: 'URL 重定向次数过多',
  url_redirect_downgrade: 'URL 重定向为明文 HTTP',
  url_redirect_invalid: 'URL 重定向地址无效',
  url_response_too_large: 'URL 响应过大',
  url_invalid_json: 'URL 响应 JSON 无效',
  url_invalid_content: 'URL 响应内容无效',
  incomplete: '分页未完成'
}
export const stateLabel = state => LABELS[state] || '取件失败'

// Credentials must be replaced: only a re-import with new tokens/password helps.
const REAUTH = new Set(['authorization_expired', 'permission_denied', 'imap_authorization', 'imap_auth_unsupported', 'credential_missing', 'upstream_authorization'])
// Passes by itself; retrying later is the whole answer.
const TRANSIENT = new Set(['upstream_rate_limited', 'upstream_network', 'upstream_timeout', 'upstream_failure', 'imap_network', 'imap_disconnected', 'incomplete', 'refresh_busy', 'url_dns_failed'])
// URL source works and saves mail, only its timestamp cannot confirm current validity.
const WARN_TIME = new Set(['time_unknown', 'time_invalid', 'time_future'])
const OK = new Set(['ready', 'connection_verified'])

// tone: ok | idle | wait | warn | error. action: 'reauth' | 'edit_url' | null.
export function sourceHealth(box) {
  if (!box || box.source === 'domain') return null
  const states = box.source === 'url' ? [box.status] : [box.auth_status, box.read_status, box.status]
  const bad = states.find(s => s && !OK.has(s) && s !== 'unverified')
  if (!bad) {
    if (states.every(s => !s || s === 'unverified')) return { tone: 'idle', text: '尚未取件，点“取件”验证连接', action: null }
    return { tone: 'ok', text: '连接正常', action: null }
  }
  if (WARN_TIME.has(bad)) return { tone: 'warn', text: `${stateLabel(bad)}，可查看邮件但不可取当前有效码`, action: box.source === 'url' ? 'edit_url' : null }
  if (REAUTH.has(bad)) return { tone: 'error', text: `${stateLabel(bad)}，需要重新导入凭据`, action: box.source === 'url' ? null : 'reauth' }
  if (TRANSIENT.has(bad)) return { tone: 'wait', text: `${stateLabel(bad)}，稍后再取件`, action: null }
  return { tone: 'error', text: stateLabel(bad), action: box.source === 'url' ? 'edit_url' : null }
}
