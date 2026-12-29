<script setup>
import { ref, onMounted, onUnmounted } from 'vue'
import AppDialog from './AppDialog.vue'
import AppearanceSettings from './AppearanceSettings.vue'
import VendorMark from './VendorMark.vue'
import { vendorOfRule } from '../utils/vendors'
import GlideSlab from './GlideSlab.vue'
import PageMasthead from './PageMasthead.vue'
import { useMessage } from 'naive-ui'
import { api } from '../api'
import { loadSettings, invalidateSettings } from '../settings'
import { withReauth } from '../reauth'
import { useSecretScope } from '../composables/useSecretScope'
// Tabs: 有效期与保留, 发件人过滤, 安全, 日志, 数据库, 维护 (定时清理状态 + 立即清理), Worker 配置, 外观与动效 (AppearanceSettings).
// API Key lives on its own top-level page (ApiView).
const notice = useMessage()
/** @type {import('vue').Ref<Record<string, any>>} */
const settings = ref({})
/** @type {import('vue').Ref<Record<string, any>>} */
const security = ref({})
/** @type {import('vue').Ref<any[]>} */
const events = ref([])
const error = ref(''), busy = ref(false)
/** @type {import('vue').Ref<any>} */
const database = ref(null)
/** @type {import('vue').Ref<any>} */
const config = ref(null)
/** @type {import('vue').Ref<any[]>} */
const boxes = ref([])
const tab = ref('general')
/** @type {import('vue').Ref<any>} */
const setup = ref(null)
const confirmCode = ref('')
/** @type {import('vue').Ref<string[]>} */
const recoveryCodes = ref([])
const currentPassword = ref(''), newPassword = ref(''), confirmPassword = ref(''), revokeKeys = ref(false)
const TABS = [['general', '有效期与保留'], ['filters', '发件人过滤'], ['security', '安全'], ['audit', '日志'], ['database', '数据库'], ['maintenance', '维护'], ['worker', 'Worker 配置'], ['appearance', '外观与动效']]
// Log filters: categories are fixed server-side groups (worker/src/settings/routes.ts AUDIT_CATEGORIES).
const AUDIT_CATEGORIES = [['', '全部类别'], ['login', '登录与验证'], ['mail', '邮件删除与恢复'], ['export', '导出'], ['security', '安全与 API Key'], ['rules', '规则与提取'], ['otp', '2FA'], ['sources', '外部来源'], ['maintenance', '维护与设置']]
// Quick values for the two seconds fields; the TTL range is only 180–300.
const TTL_PRESETS = [['3 分钟', 180], ['4 分钟', 240], ['5 分钟', 300]], RETENTION_PRESETS = [['5 分钟', 300], ['1 小时', 3600], ['1 天', 86400], ['7 天', 604800]]
const auditCategory = ref(''), auditFailed = ref(false)
function auditQuery(last) {
  const q = new URLSearchParams()
  if (last) {
    q.set('before', String(last.created_at))
    if (last.id) q.set('before_id', String(last.id))
  }
  if (auditCategory.value) q.set('category', auditCategory.value)
  if (auditFailed.value) q.set('failed', '1')
  const s = q.toString(); return s ? `?${s}` : ''
}
let auditEpoch = 0
/** @type {AbortController | null} */
let auditAbort = null
const loadingOlder = ref(false)
function reloadAudit() {
  auditEpoch++
  auditAbort?.abort(); auditAbort = null
  error.value = ''
  void loadTab('audit', true).catch(() => { /* Error is shown in the page. */ })
}
// Log actions as written by worker/src (audit() calls); unknown ones show as-is.
const ACTIONS = {
  login: '登录', reauthenticate: '重新验证', 'settings.update': '修改有效期与保留',
  'api_key.create': '创建 API Key', 'api_key.revoke': '撤销 API Key',
  'sender_filter.create': '添加发件人过滤', 'sender_filter.delete': '删除发件人过滤',
  'security.totp.enable': '启用登录验证器', 'security.totp.disable': '关闭登录验证器', 'security.password.update': '更改密码', 'security.key_rewrap': '轮换加密密钥',
  'rule.create': '添加提取规则', 'rule.update': '修改提取规则', 'rule.delete': '删除提取规则', 'rule.builtin_update': '修改提取规则', 'rule.builtin_restore': '恢复提取规则',
  'mail.reextract': '重新提取', 'url.create': '添加 URL 来源', 'url.update': '修改 URL 来源', 'url.import': '导入 URL 来源', 'url.credentials.export': '导出 URL 来源',
  'otp.create': '添加 2FA', 'otp.update': '修改 2FA', 'otp.delete': '删除 2FA', 'otp.import': '导入 2FA', 'otp.read': '读取 2FA 码', 'otp.secret.read': '查看 2FA 密钥', 'otp.export': '导出 2FA',
  'outlook.import': '导入 Outlook 账号', 'imap.import': '导入 IMAP 账号', 'outlook.credentials.export': '导出 Outlook 凭据', 'imap.credentials.export': '导出 IMAP 凭据',
  'otp.group.create': '添加 2FA 分组', 'otp.group.delete': '删除 2FA 分组', 'otp.hotp.advance': '生成 HOTP 下一码', 'otp.hotp.replay': '重放 HOTP 码',
  'maintenance.scheduled': '手动运行定时清理', 'maintenance.old_mail': '删除旧邮件', 'maintenance.expired_addresses': '删除过期地址', 'maintenance.old_logs': '删除旧日志',
  'mail.delete': '删除邮件', 'mail.restore': '撤销删除邮件', 'mail.clear': '清空历史邮件', 'mailbox.create': '创建邮箱', 'mailbox.policy': '修改邮箱策略', 'mailbox.delete': '删除邮箱'
}
// Resource text for the log list: mail deletions record "<mailbox>:<count>", mailbox deletions "<mailbox>:keep|delete".
const resourceText = e => {
  if (['mail.delete', 'mail.restore'].includes(e.action)) { const [, n] = (e.resource || '').split(':'); return n ? `${n} 封` : '' }
  if (e.action === 'mailbox.delete') { const [box, history] = (e.resource || '').split(':'); return `${box}${history === 'delete' ? ' · 连同历史邮件' : history === 'keep' ? ' · 保留历史邮件' : ''}` }
  return e.resource || ''
}
const RESULTS = { ok: '成功', partial: '部分完成', denied: '已拒绝', failed: '失败' }
const actionName = a => ACTIONS[a] || a
const failed = r => r && !['ok', 'partial'].includes(r)
const auditMore = ref(true)
const fmt = t => new Date(t).toLocaleString('zh-CN')
const bytes = n => n == null ? '不可用' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`
const humanSeconds = v => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) return ''; if (n % 86400 === 0) return `= ${n / 86400} 天`; if (n % 3600 === 0) return `= ${n / 3600} 小时`; if (n % 60 === 0) return `= ${n / 60} 分钟`; return '' }
const TABLE_NAMES = { vv_mailboxes: '邮箱', vv_messages: '邮件（含删除墓碑）', vv_extractions: '提取记录', vv_objects: 'R2 对象', vv_cleanup_jobs: '待清理对象', vv_otp_entries: '2FA 条目', vv_rules: '提取规则', vv_api_keys: 'API Key', vv_audit_events: '日志', vv_sessions: '会话', vv_sender_filters: '发件人过滤' }
async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); notice.success(done) } catch { notice.error('无法写入剪贴板，请手动选择复制') }
}
const qr = ref('')
async function renderQr(uri) {
  // Generated locally; the secret never leaves the page.
  try { const { toDataURL } = await import('qrcode'); qr.value = await toDataURL(uri, { margin: 1, width: 368, errorCorrectionLevel: 'M' }) } catch { qr.value = '' }
}
function downloadRecovery() {
  secretScope.downloadBlob(new Blob([`V Verify 登录恢复码（每个只能使用一次）\n\n${recoveryCodes.value.join('\n')}\n`], { type: 'text/plain' }), 'v-verify-recovery-codes.txt')
}
function clearSecrets() {
  setup.value = null; qr.value = ''; confirmCode.value = ''; recoveryCodes.value = []
  currentPassword.value = ''; newPassword.value = ''; confirmPassword.value = ''; revokeKeys.value = false; passwordError.value = ''
}
const secretScope = useSecretScope(clearSecrets)
const loaded = new Set(), pendingLoads = new Map()
let tabSeq = 0
/** @type {import('vue').Ref<any[]>} */
const filters = ref([])
const filterForm = ref({ action: 'block', sender_match: 'exact', sender: '', mailbox_id: '', note: '' })
async function loadTab(name, force = false) {
  const myTabSeq = tabSeq
  if (name === 'audit') {
    if (!force && loaded.has('audit')) return
    auditAbort?.abort()
    const controller = new AbortController()
    auditAbort = controller
    const epoch = ++auditEpoch
    try {
      const res = await api(`/api/v1/audit${auditQuery()}`, { signal: controller.signal })
      if (epoch === auditEpoch) { events.value = res.items; auditMore.value = events.value.length === 100; loaded.add('audit') }
    } catch (e) {
      if (e.name !== 'AbortError' && epoch === auditEpoch && tab.value === 'audit') { error.value = e.message; throw e }
    } finally {
      if (auditAbort === controller) auditAbort = null
    }
    return
  }
  if (pendingLoads.has(name)) {
    try { await pendingLoads.get(name) } catch { /* Previous failure must not block a forced retry. */ }
    if (!force) return
  }
  if (!force && loaded.has(name)) return
  const request = (async () => {
    try {
      if (name === 'general') settings.value = await loadSettings({ force })
      else if (name === 'security') security.value = await api('/api/v1/security')
      else if (name === 'database' || name === 'maintenance') database.value = await api('/api/v1/admin/database')
      else if (name === 'worker') config.value = await api('/api/v1/admin/config')
      else if (name === 'filters') { const [list, mailboxes] = await Promise.all([api('/api/v1/sender-filters'), api('/api/v1/mailboxes?source=domain')]); filters.value = list.items; boxes.value = mailboxes.items }
      loaded.add(name)
    } catch (e) { if (myTabSeq === tabSeq && tab.value === name) error.value = e.message; throw e }
    finally { pendingLoads.delete(name) }
  })()
  pendingLoads.set(name, request)
  return request
}
async function selectTab(name) {
  if (tab.value === 'security' && name !== 'security') secretScope.clear()
  tabSeq++
  tab.value = name; error.value = ''
  try { await loadTab(name, ['audit', 'database', 'maintenance', 'worker'].includes(name)) } catch { /* Error is shown in the page. */ }
}
// Sensitive steps go through withReauth: asked unless verified within the last 5 minutes.
async function action(fn) {
  busy.value = true
  try { await withReauth(fn) } catch (e) { if (e.code !== 'reauth_cancelled') notice.error(e.message) } finally { busy.value = false }
}
async function loadOlder() {
  if (loadingOlder.value) return
  const epoch = auditEpoch
  const last = events.value.at(-1)
  loadingOlder.value = true
  try {
    const page = (await api(`/api/v1/audit${auditQuery(last)}`)).items
    if (epoch !== auditEpoch) return
    events.value = [...events.value, ...page.filter(e => !events.value.some(x => x.id === e.id))]; auditMore.value = page.length === 100
  } catch (e) { if (epoch === auditEpoch) notice.error(e.message) }
  finally { loadingOlder.value = false }
}
const optionalInt = value => (value === '' || value === null || value === undefined ? null : value)
async function save() { await action(async () => {
  const { mail_ttl_seconds, mail_retention_days, extraction_retention_seconds, delete_extracted_mail, audit_retention_days } = settings.value
  await api('/api/v1/settings', { method: 'PATCH', body: JSON.stringify({ mail_ttl_seconds, mail_retention_days: optionalInt(mail_retention_days), extraction_retention_seconds, delete_extracted_mail, audit_retention_days: optionalInt(audit_retention_days) }) })
  invalidateSettings(); notice.success('设置已保存'); await loadTab('general', true)
}) }
// 立即清理: each run is bounded; remaining > 0 means "run again".
const cleanDays = ref({ old_mail: 30, old_logs: 90 })
/** @type {import('vue').Ref<'scheduled' | 'old_mail' | 'expired_addresses' | 'old_logs' | null>} */
const confirmClean = ref(null)
/** @type {import('vue').Ref<Record<string, { processed: number; remaining: number }>>} */
const lastClean = ref({})
const CLEAN = {
  scheduled: { title: '立即运行一次定时清理', text: () => '按当前保留策略处理到期邮件和提取记录，删除待清理的 R2 对象，并按日志保留天数删除旧日志。与每小时的定时任务相同。' },
  old_mail: { title: '删除旧邮件', text: d => `删除 ${d} 天前收到的全部本地邮件（所有邮箱，不看邮箱策略），连同提取记录、原文和附件。保留身份墓碑，重新同步不会恢复。无法撤销。` },
  expired_addresses: { title: '删除已过期的地址', text: () => '删除所有已过期的域名地址，连同它们的本地邮件。地址保留停止收件标记。无法撤销。' },
  old_logs: { title: '删除旧日志', text: d => `删除 ${d} 天前的日志。无法撤销。` }
}
async function runClean() { const kind = confirmClean.value; if (!kind) return; await action(async () => {
  const result = await api('/api/v1/admin/cleanup', { method: 'POST', body: JSON.stringify({ action: kind, days: cleanDays.value[kind] }) })
  lastClean.value = { ...lastClean.value, [kind]: result }; confirmClean.value = null
  if (kind === 'expired_addresses') window.dispatchEvent(new Event('vv-palette-invalidate'))
  notice.success(result.remaining ? `已处理 ${result.processed} 项，还剩 ${result.remaining} 项，可再次运行` : `已完成，处理 ${result.processed} 项`)
  database.value = await api('/api/v1/admin/database')
}) }
async function addFilter() {
  if (busy.value) return
  await action(async () => {
    const f = filterForm.value
    await api('/api/v1/sender-filters', { method: 'POST', body: JSON.stringify({ ...f, mailbox_id: f.mailbox_id || null }) })
    filterForm.value = { ...f, sender: '', note: '' }; notice.success('发件人过滤已添加'); await loadTab('filters', true)
  })
}
async function removeFilter(id) { await action(async () => { await api(`/api/v1/sender-filters/${id}`, { method: 'DELETE' }); notice.success('发件人过滤已删除'); await loadTab('filters', true) }) }
async function beginTotp() {
  const epoch = secretScope.epoch()
  await action(async () => {
    const res = await api('/api/v1/security/totp/setup', { method: 'POST' })
    if (!secretScope.isCurrent(epoch)) return
    setup.value = res; qr.value = ''
    await renderQr(res.uri)
    if (!secretScope.isCurrent(epoch)) { qr.value = ''; setup.value = null }
  })
}
async function confirmTotp() {
  const epoch = secretScope.epoch()
  await action(async () => {
    const result = await api('/api/v1/security/totp/confirm', { method: 'POST', body: JSON.stringify({ code: confirmCode.value }) })
    if (!secretScope.isCurrent(epoch)) return
    recoveryCodes.value = result.recovery_codes; setup.value = null; qr.value = ''; confirmCode.value = ''; await loadTab('security', true)
  })
}
async function disableTotp() { await action(async () => { await api('/api/v1/security/totp', { method: 'DELETE' }); await loadTab('security', true); notice.success('登录验证器已关闭') }) }
const passwordError = ref('')
async function changePassword() {
  passwordError.value = ''
  const current = currentPassword.value, next = newPassword.value, confirm = confirmPassword.value, revoke = revokeKeys.value
  if (next !== confirm) { passwordError.value = '两次输入的新密码不一致'; return }
  if (next === current) { passwordError.value = '新密码不能与旧密码相同'; return }
  busy.value = true
  try {
    await withReauth(() => api('/api/v1/security/password', { method: 'POST', body: JSON.stringify({ current_password: current, password: next, revoke_api_keys: revoke }) }))
    currentPassword.value = ''; newPassword.value = ''; confirmPassword.value = ''; revokeKeys.value = false
    setup.value = null; qr.value = ''; confirmCode.value = ''
    loaded.delete('audit')
    notice.success(revoke ? '密码已更新，其他会话已退出并已撤销全部 API Key' : '密码已更新，其他会话已退出')
  } catch (e) { if (e.code !== 'reauth_cancelled') passwordError.value = e.message } finally { busy.value = false }
}
onMounted(() => { void loadTab('general').catch(() => {}) })
onUnmounted(() => { auditAbort?.abort(); auditAbort = null })
</script>

<template>
  <main id="workspace-main" tabindex="-1" class="settings-page">
    <PageMasthead number="08" eyebrow="工作空间" title="设置">有效期与保留、发件人过滤、账户安全、日志、数据库、维护、运行配置和外观。</PageMasthead>
    <nav class="settings-tabs" aria-label="设置分类"><GlideSlab selector="[aria-current=page]" /><button v-for="[id, name] in TABS" :key="id" :aria-current="tab === id ? 'page' : undefined" @click="selectTab(id)">{{ name }}</button></nav>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <section v-if="tab === 'general'" class="settings-section"><h2>有效期与保留</h2><p class="muted">有效期决定能否取码，保留期决定历史内容保存多久。邮箱策略可以对单个邮箱覆盖这些值。</p>
      <form @submit.prevent="save">
        <label>新邮件验证码有效期（秒）<input v-model.number="settings.mail_ttl_seconds" type="number" min="180" max="300" required /><small>180–300 秒。修改仅影响新归档邮件。</small></label>
        <div class="preset-row" role="group" aria-label="有效期快捷值"><button v-for="[name, s] in TTL_PRESETS" :key="name" type="button" :aria-pressed="settings.mail_ttl_seconds === s" @click="settings.mail_ttl_seconds = s">{{ name }}</button></div>
        <label>邮件保留天数<input v-model.number="settings.mail_retention_days" type="number" min="1" placeholder="留空表示永久" /></label>
        <label>提取记录保留时间（秒）<input v-model.number="settings.extraction_retention_seconds" type="number" min="300" required /><small v-if="humanSeconds(settings.extraction_retention_seconds)">{{ humanSeconds(settings.extraction_retention_seconds) }}</small></label>
        <div class="preset-row" role="group" aria-label="保留时间快捷值"><button v-for="[name, s] in RETENTION_PRESETS" :key="name" type="button" :aria-pressed="settings.extraction_retention_seconds === s" @click="settings.extraction_retention_seconds = s">{{ name }}</button></div>
        <label class="checkbox"><input v-model="settings.delete_extracted_mail" type="checkbox" />提取记录到期时同时删除命中的整封邮件</label>
        <label>日志保留天数<input v-model.number="settings.audit_retention_days" type="number" min="1" max="3650" placeholder="留空表示永久" /><small>定时清理每小时删除超过天数的日志。</small></label>
        <button class="primary" :disabled="busy">保存设置</button>
      </form>
      <p class="muted section-break">定时清理状态与立即清理在 <button type="button" class="link-button" @click="selectTab('maintenance')">维护</button> 分页。</p>
    </section>
    <AppearanceSettings v-if="tab === 'appearance'" />
    <section v-if="tab === 'maintenance'" class="settings-section"><h2>定时清理</h2>
      <p class="muted">每小时按“有效期与保留”的策略自动运行一次，每次处理有上限，积压会在之后几次继续处理。</p>
      <dl v-if="database" class="kv-list"><div><dt>上次运行</dt><dd>{{ database.cleanup_last_run ? `${fmt(database.cleanup_last_run.at)} · 删除对象 ${database.cleanup_last_run.removed} 个${database.cleanup_last_run.failed ? ` · 失败 ${database.cleanup_last_run.failed} 个（稍后重试）` : ''}` : '尚未运行' }}</dd></div><div><dt>待清理对象</dt><dd>{{ database.cleanup_jobs.n }} 个{{ database.cleanup_jobs.retrying ? `，其中 ${database.cleanup_jobs.retrying} 个在重试` : '' }}</dd></div></dl>
      <h2 class="section-break">立即清理</h2>
      <p class="muted">每次最多处理 500 项并显示剩余数量；剩余不为 0 时可以再运行一次。删除前会确认。</p>
      <ul class="maintenance-list">
        <li><div><strong>立即运行一次定时清理</strong><small>与每小时的定时任务相同</small></div><button :disabled="busy" @click="confirmClean = 'scheduled'">运行</button></li>
        <li><div><strong>删除旧邮件</strong><small>所有邮箱中早于指定天数的本地邮件</small></div><label class="inline-days"><input v-model.number="cleanDays.old_mail" type="number" min="1" max="3650" aria-label="旧邮件天数" /> 天前</label><button class="danger-action" :disabled="busy || !(cleanDays.old_mail >= 1)" @click="confirmClean = 'old_mail'">删除…</button></li>
        <li><div><strong>删除已过期的地址</strong><small>过期的域名地址及其邮件</small></div><button class="danger-action" :disabled="busy" @click="confirmClean = 'expired_addresses'">删除…</button></li>
        <li><div><strong>删除旧日志</strong><small>早于指定天数的日志</small></div><label class="inline-days"><input v-model.number="cleanDays.old_logs" type="number" min="1" max="3650" aria-label="旧日志天数" /> 天前</label><button class="danger-action" :disabled="busy || !(cleanDays.old_logs >= 1)" @click="confirmClean = 'old_logs'">删除…</button></li>
      </ul>
      <p v-for="(r, kind) in lastClean" :key="kind" class="muted clean-result">{{ CLEAN[kind].title }}：处理 {{ r.processed }} 项{{ r.remaining ? `，还剩 ${r.remaining} 项` : '，已全部完成' }}</p>
    </section>
    <AppDialog :show="Boolean(confirmClean)" :title="confirmClean ? CLEAN[confirmClean].title : ''" size="s" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && !busy && (confirmClean = null)"><p>{{ confirmClean ? CLEAN[confirmClean].text(cleanDays[confirmClean]) : '' }}</p><div class="form-actions"><button :disabled="busy" @click="confirmClean = null">取消</button><button class="primary" :disabled="busy" @click="runClean">{{ busy ? '处理中…' : confirmClean === 'scheduled' ? '运行' : '确认删除' }}</button></div></AppDialog>
    <section v-if="tab === 'filters'" class="settings-section"><h2>发件人过滤</h2>
      <p class="muted">只作用于域名邮箱收件，在自动建档之前检查。黑名单优先于白名单；某个邮箱设置了白名单后，只接收匹配的发件人。发件人可以伪造，过滤用于减少垃圾邮件，不作为身份证明。被拒绝的邮件不保存。</p>
      <form @submit.prevent="addFilter"><div class="otp-form-grid">
        <label>动作<select v-model="filterForm.action"><option value="block">黑名单：拒收</option><option value="allow">白名单：只收</option></select></label>
        <label>作用范围<select v-model="filterForm.mailbox_id" :required="filterForm.action === 'allow'"><option value="" :disabled="filterForm.action === 'allow'">全部域名邮箱</option><option v-for="b in boxes" :key="b.id" :value="b.id">{{ b.address }}</option></select><small>{{ filterForm.action === 'allow' ? '白名单必须指定邮箱，否则会挡住所有自动建档地址。' : '留空作用于全部域名邮箱。' }}</small></label>
        <label>匹配方式<select v-model="filterForm.sender_match"><option value="exact">完整地址或 @domain</option><option value="regex">正则（匹配整个地址）</option></select></label>
        <label>发件人<input aria-label="发件人" v-model="filterForm.sender" required spellcheck="false" :placeholder="filterForm.sender_match === 'regex' ? '.+@(?:[a-z0-9-]+\\.)*example\\.com' : 'spam@example.com 或 @example.com'" :maxlength="filterForm.sender_match === 'regex' ? 512 : 320" /></label>
      </div><label>备注<input v-model="filterForm.note" maxlength="200" placeholder="可选" /></label><button class="primary" :disabled="busy">添加过滤</button></form>
      <ul class="settings-list"><li v-for="f in filters" :key="f.id"><VendorMark :vendor="vendorOfRule(f)" :seed="f.sender" :size="36" /><span><strong>{{ f.action === 'block' ? '拒收' : '只收' }} · {{ f.sender_match === 'regex' ? `正则 ${f.sender}` : f.sender }}</strong><small>{{ f.mailbox_id ? f.mailbox_address || '已删除的邮箱' : '全部域名邮箱' }}{{ f.note ? ` · ${f.note}` : '' }}</small></span><button class="danger-action" :disabled="busy" :aria-label="`删除过滤 ${f.sender}`" @click="removeFilter(f.id)">删除过滤</button></li></ul>
      <p v-if="!filters.length" class="muted">暂无发件人过滤，所有发件人都会被接收。</p>
    </section>
    <section v-if="tab === 'security'" class="settings-section"><h2>登录验证器</h2>
      <p class="muted">登录验证器与被管理的业务 2FA 相互独立。启用后，登录需要密码和动态码；查看 2FA 密钥、导出凭据、创建 API Key 等敏感操作需要单独验证（登录不算验证），只问动态码，验证后 5 分钟内不再询问。</p>
      <p>状态：{{ security.totp_enabled ? '已启用' : '未启用' }}</p>
      <button v-if="!security.totp_enabled && !setup" :disabled="busy" @click="beginTotp">设置登录验证器</button><details v-else-if="security.totp_enabled"><summary>关闭登录验证器</summary><p>关闭后登录只需要密码，重新验证改为输入密码。其他会话将退出。</p><button :disabled="busy" @click="disableTotp">确认关闭</button></details>
      <form v-if="setup" class="secret-once" @submit.prevent="confirmTotp"><p>用验证器扫描二维码，或手动输入密钥，再输入当前动态码。</p><img v-if="qr" class="totp-qr" :src="qr" alt="登录验证器二维码" /><div class="secret-row"><code>{{ setup.secret }}</code><button type="button" @click="copyText(setup.secret, '密钥已复制')">复制密钥</button></div><label>六位动态码<input v-model="confirmCode" inputmode="numeric" maxlength="6" required autocomplete="one-time-code" /></label><button class="primary" :disabled="busy">确认启用</button></form>
      <div v-if="recoveryCodes.length" class="secret-once"><strong>离线保存恢复码，每个只能使用一次</strong><pre>{{ recoveryCodes.join('\n') }}</pre><div class="form-actions"><button @click="copyText(recoveryCodes.join('\n'), '恢复码已复制')">复制全部</button><button @click="downloadRecovery">下载 .txt</button><button class="primary" @click="recoveryCodes = []">已离线保存</button></div></div>
      <form class="section-break" @submit.prevent="changePassword"><h2>更改密码</h2>
        <label>旧密码<input v-model="currentPassword" type="password" autocomplete="current-password" required /></label>
        <label>新密码<input v-model="newPassword" type="password" autocomplete="new-password" minlength="12" required /><small>至少 12 个字符</small></label>
        <label>确认新密码<input v-model="confirmPassword" type="password" autocomplete="new-password" minlength="12" required /></label>
        <label class="checkbox"><input v-model="revokeKeys" type="checkbox" />一并撤销全部现有 API Key</label>
        <p v-if="passwordError" class="error" role="alert">{{ passwordError }}</p>
        <button :disabled="busy">更新密码并退出其他会话</button></form>
    </section>
    <section v-if="tab === 'audit'" class="settings-section"><h2>日志</h2><p class="muted">记录登录、导出、安全设置和管理操作，只记操作、资源与结果，不记录敏感值。保留天数在“有效期与保留”中设置。</p>
      <div class="audit-filters"><label>类别<select v-model="auditCategory" aria-label="日志类别" @change="reloadAudit"><option v-for="[value, name] in AUDIT_CATEGORIES" :key="value" :value="value">{{ name }}</option></select></label><label class="checkbox"><input v-model="auditFailed" type="checkbox" @change="reloadAudit" />只看失败与拒绝</label></div>
      <ul class="settings-list"><li v-for="event in events" :key="event.id" :class="{ 'audit-failed': failed(event.result) }"><span><strong>{{ actionName(event.action) }}</strong><small>{{ event.actor === 'owner' ? '所有者' : `API Key ${event.actor}` }}{{ resourceText(event) ? ` · ${resourceText(event)}` : '' }} · {{ RESULTS[event.result] || event.result }}</small></span><time>{{ fmt(event.created_at) }}</time></li></ul><p v-if="!events.length">{{ auditCategory || auditFailed ? '没有符合筛选的日志。' : '暂无日志。' }}</p><button v-else-if="auditMore" class="load-more" :disabled="loadingOlder" @click="loadOlder">{{ loadingOlder ? '加载中…' : '加载更早的日志' }}</button></section>
    <section v-if="tab === 'database'" class="settings-section"><h2>数据库</h2>
      <template v-if="database">
        <p :class="database.schema.ok ? 'source-health tone-ok' : 'notice-line'" class="db-schema"><span v-if="database.schema.ok" class="health-dot" aria-hidden="true" />{{ database.schema.ok ? '结构已是最新' : '数据库结构落后于代码，部分功能会失败' }}</p>
        <dl class="kv-list"><div><dt>代码要求的迁移</dt><dd><code>{{ database.schema.required }}</code></dd></div><div><dt>已应用的迁移</dt><dd><code>{{ database.schema.applied || '无' }}</code></dd></div><div><dt>数据库大小</dt><dd>{{ bytes(database.size_bytes) }}</dd></div><div><dt>R2 对象</dt><dd>{{ database.objects.n }} 个 · {{ bytes(database.objects.bytes) }}</dd></div><div><dt>有效邮件</dt><dd>{{ database.messages_live }} 封</dd></div></dl>
        <h3>表行数</h3><table class="docs-table db-tables"><tbody><tr v-for="(n, t) in database.tables" :key="t"><td>{{ TABLE_NAMES[t] || t }}<code>{{ t }}</code></td><td>{{ n }}</td></tr></tbody></table>
        <p class="muted section-break">迁移不能在页面中执行：必须先开启维护模式并做加密备份（见 docs/runbooks/cloudflare.md），再运行</p><pre class="usage">{{ database.migrate_command }}</pre>
      </template><p v-else class="muted">正在读取…</p>
    </section>
    <section v-if="tab === 'worker'" class="settings-section"><h2>Worker 配置</h2><p class="muted">只读。修改请编辑部署配置（Cloudflare 为 worker/wrangler.remote.toml，Node 为环境变量）后重新部署。密钥只显示是否已配置，从不显示值。</p>
      <template v-if="config">
        <dl class="kv-list"><div><dt>运行环境</dt><dd>{{ config.runtime === 'cloudflare' ? 'Cloudflare Workers' : 'Node' }}</dd></div><div><dt>站点地址 APP_ORIGIN</dt><dd><code>{{ config.vars.APP_ORIGIN }}</code></dd></div><div><dt>收件域名 DOMAINS</dt><dd><code v-for="d in config.vars.DOMAINS" :key="d" class="chip-code">{{ d }}</code><span v-if="!config.vars.DOMAINS.length">未配置</span></dd></div><div><dt>未登记地址 CATCH_ALL</dt><dd>{{ config.vars.CATCH_ALL === 'create' ? 'create：自动建档' : 'reject：拒收' }}</dd></div><div><dt>维护模式</dt><dd>{{ config.vars.MAINTENANCE_MODE ? '开启' : '关闭' }}</dd></div><div><dt>地址长度</dt><dd>{{ config.vars.MIN_ADDRESS_LEN ?? '默认' }} – {{ config.vars.MAX_ADDRESS_LEN ?? '默认' }}</dd></div><div><dt>地址字符集</dt><dd>{{ config.vars.ADDRESS_CHARSET ?? '默认' }}</dd></div><div><dt>定时清理</dt><dd>每小时</dd></div></dl>
        <h3>密钥与绑定</h3><dl class="kv-list"><div v-for="(on, k) in { ...config.secrets, ...config.bindings }" :key="k"><dt><code>{{ k }}</code></dt><dd>{{ on ? '已配置' : '未配置' }}</dd></div></dl>
      </template><p v-else class="muted">正在读取…</p>
    </section>
  </main>
</template>
