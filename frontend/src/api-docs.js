// Script-facing endpoints shown on the API page. Source of truth for the full
// contract is docs/design/backend.md (API 合同); keep both in step when routes change.
// {origin} is replaced with the current site in the page.
export const SCOPES = [
  ['mail:read', '读取邮件和验证码'], ['mail:manage', '创建、停用、删除邮箱和邮件'],
  ['otp:read', '读取 2FA 当前码'], ['otp:manage', '添加、编辑、删除 2FA 条目'],
  ['otp:advance', '生成 HOTP 下一码（会推进计数器）'], ['credentials:export', '查看 2FA 密钥与导出 Outlook / IMAP / URL / 2FA 凭据']
]
export const SECTIONS = [
  { title: '取验证码', items: [
    { method: 'GET', path: '/api/v1/code?address=…&wait=30', scope: 'mail:read', text: '按地址取当前有效的验证码或验证链接。wait 为 0–30 秒，期间没有新码会一直等待；多个来源有同一地址时加 source=domain|outlook_graph|imap|url。',
      example: 'curl -H "Authorization: Bearer $VV_KEY" \\\n  "{origin}/api/v1/code?address=you@example.com&wait=30"',
      response: '{"status":"ok","code":"482913","type":"numeric","message_id":"msg_…","expires_at":"…","remaining_seconds":241,"server_time":"…"}' },
    { method: 'GET', path: '/api/v1/mailboxes/{id}/code?wait=30', scope: 'mail:read', text: '按邮箱 ID 取码；Graph / IMAP / URL 来源会先取件再判断。' }
  ] },
  { title: '邮箱与邮件', items: [
    { method: 'GET', path: '/api/v1/mailboxes?source=domain', scope: 'mail:read', text: '列出邮箱，含未读数与最近来信时间。' },
    { method: 'POST', path: '/api/v1/mailboxes', scope: 'mail:manage', text: '创建域名邮箱。body：{"prefix":"可选","domain":"可选","expires_at":毫秒时间戳,"ttl_seconds":"可选，180–300"}。',
      example: 'curl -X POST -H "Authorization: Bearer $VV_KEY" -H "Content-Type: application/json" \\\n  -d \'{"prefix":"signup"}\' "{origin}/api/v1/mailboxes"' },
    { method: 'POST', path: '/api/v1/mailboxes/delete', scope: 'mail:manage', text: '批量删除邮箱（可混合来源）。body：{"ids":[…],"history":"keep"}，1–200 个；history 必填，keep 保留本地历史邮件，delete 一并删除且无法撤销。任一 ID 无效则全部不删。上游邮箱不受影响。' },
    { method: 'GET', path: '/api/v1/mailboxes/{id}/messages?subject=…', scope: 'mail:read', text: '邮件列表，cursor 分页，每页 50 封。' },
    { method: 'GET', path: '/api/v1/messages/{id}', scope: 'mail:read', text: '邮件正文、附件元数据和提取结果。' },
    { method: 'POST', path: '/api/v1/mailboxes/{id}/messages/delete', scope: 'mail:manage', text: '删除本地邮件。body：{"ids":[…]}，1–50 个；邮件立即从列表与取码中消失，60 秒内可恢复（响应带 undo_ms）。上游邮箱不受影响。' },
    { method: 'POST', path: '/api/v1/mailboxes/{id}/messages/restore', scope: 'mail:manage', text: '恢复 60 秒内删除的邮件。body：{"ids":[…]}，返回 restored 数量；超过窗口的邮件不会恢复。' },
    { method: 'POST', path: '/api/v1/mailboxes/{id}/refresh', scope: 'mail:read', text: '外部来源立即取件（域名邮箱是推送，无需调用）。' }
  ] },
  { title: '2FA', items: [
    { method: 'GET', path: '/api/v1/otp?name=账户名', scope: 'otp:read', text: '按账户名取 TOTP 当前码；同名多项返回 409，改用 ID。',
      example: 'curl -H "Authorization: Bearer $VV_KEY" "{origin}/api/v1/otp?name=demo@acme.example"',
      response: '{"status":"ok","type":"totp","code":"162914","remaining_seconds":21,"expires_at":"…"}' },
    { method: 'GET', path: '/api/v1/otp/{id}', scope: 'otp:read', text: '按 ID 取 TOTP 当前码。HOTP 返回 409，GET 不推进计数器。' },
    { method: 'POST', path: '/api/v1/otp/{id}/next', scope: 'otp:advance', text: '生成 HOTP 下一码。必须带 8–200 字符的 Idempotency-Key 请求头，同一个键重试不会再次推进。' },
    { method: 'GET', path: '/api/v1/otp/entries', scope: 'otp:read', text: '列出条目元数据，不含 secret。' }
  ] }
]
export const ERRORS = [
  ['401', 'Key 无效、已撤销或已过期'], ['403', '缺少作用域，或需要重新验证'], ['404', '资源不存在，或不在 Key 允许的邮箱范围内'],
  ['409', '结果有歧义（多个候选或多个来源），或状态冲突'], ['429', '超过 Key 的每分钟请求上限（默认 60）'], ['503', '维护中，或存储当天配额用尽']
]
