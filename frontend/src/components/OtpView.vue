<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { useMessage } from 'naive-ui'
import { api } from '../api'
import { withReauth } from '../reauth'
import { useServerClock } from '../composables/useServerClock'
import { useSecretScope } from '../composables/useSecretScope'
import { writeClipboard } from '../utils/clipboard'
import { readSessionStorage, removeSessionStorage, writeSessionStorage } from '../utils/storage'
import VendorMark from './VendorMark.vue'
import { vendorOfName } from '../utils/vendors'
import FlapCode from './FlapCode.vue'
import Icon from './Icon.vue'
import PageMasthead from './PageMasthead.vue'
import SelectMenu from './SelectMenu.vue'

/** @type {import('vue').Ref<any[]>} */
const entries = ref([])
const notice = useMessage(), filter = ref('*'), query = ref('')
/** @type {import('vue').Ref<string[]>} */
const selected = ref([])
const busy = ref(false), error = ref(''), codes = reactive({}), expired = reactive({}), fetching = reactive({}), favoriting = reactive({})
/** @type {Record<string, any>} */
const form = reactive({})
const showEdit = ref(false), editId = ref(''), showImport = ref(false), importText = ref('')
/** @type {import('vue').Ref<any>} */
const preview = ref(null)
/** @type {import('vue').Ref<any>} */
const importResult = ref(null)
function openExport() { error.value = ''; showExport.value = true }
const showExport = ref(false), exportFormat = ref('uris'), deleteId = ref('')
const revealingId = ref('')
/** @type {import('vue').Ref<any>} */
const revealedSecret = ref(null)
const secretQr = ref(''), copiedId = ref('')
let copiedTimer
function closeSecret() { revealedSecret.value = null; secretQr.value = '' }
function clearDisplayedCodes() { for (const k of Object.keys(codes)) delete codes[k] }
const secretScope = useSecretScope(() => { closeSecret(); clearDisplayedCodes(); form.secret = ''; importText.value = ''; preview.value = null; importResult.value = null })
async function copySecretText(text, done) {
  if (await writeClipboard(text)) notice.success(done)
  else notice.error('复制失败，请手动选择内容')
}
async function revealSecret(entry) {
  if (revealingId.value) return
  const epoch = secretScope.epoch()
  revealingId.value = entry.id; error.value = ''
  try {
    const result = await withReauth(() => api(`/api/v1/otp/entries/${entry.id}/secret`, { method: 'POST', body: '{}' }))
    if (!secretScope.isCurrent(epoch)) return
    revealedSecret.value = result; secretQr.value = ''
    try {
      const { toDataURL } = await import('qrcode')
      if (secretScope.isCurrent(epoch) && revealedSecret.value?.id === result.id) {
        const dataUrl = await toDataURL(result.uri, { margin: 1, width: 368, errorCorrectionLevel: 'M' })
        if (secretScope.isCurrent(epoch) && revealedSecret.value?.id === result.id) secretQr.value = dataUrl
      }
    } catch { if (secretScope.isCurrent(epoch)) secretQr.value = '' }
  } catch (e) { if (secretScope.isCurrent(epoch) && e.code !== 'reauth_cancelled') notice.error(e.message) } finally { if (revealingId.value === entry.id) revealingId.value = '' }
}
async function toggleFavorite(entry) {
  if (favoriting[entry.id]) return
  favoriting[entry.id] = true
  const next = !entry.is_favorite
  try {
    const updated = await api(`/api/v1/otp/entries/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ is_favorite: next }) })
    entry.is_favorite = Boolean(updated.is_favorite)
    entries.value = [...entries.value].sort((a, b) =>
      Number(Boolean(b.is_favorite)) - Number(Boolean(a.is_favorite))
      || a.issuer.localeCompare(b.issuer)
      || a.name.localeCompare(b.name)
      || a.id.localeCompare(b.id)
    )
    notice.success(entry.is_favorite ? '已收藏' : '已取消收藏')
  } catch (e) { notice.error(e.message) } finally { favoriting[entry.id] = false }
}
// Entries are grouped by 服务商 (issuer); favorites appear in a top 收藏 section.
const NO_ISSUER = '未填写服务商'
const issuerOf = e => e.issuer.trim() || NO_ISSUER
const issuers = computed(() => [...new Set(entries.value.map(issuerOf))].sort((a, b) => Number(a === NO_ISSUER) - Number(b === NO_ISSUER) || a.localeCompare(b)))
const matchesQuery = e => `${e.issuer} ${e.name} ${e.notes}`.toLowerCase().includes(query.value.trim().toLowerCase())
const filtered = computed(() => entries.value.filter(e => (filter.value === '*' || issuerOf(e) === filter.value) && matchesQuery(e)))
const issuerOptions = computed(() => [{ value: '*', label: '全部服务商', hint: String(entries.value.length) }, ...issuers.value.map(name => ({ value: name, label: name, seed: name, vendor: vendorOfName(name), hint: String(entries.value.filter(e => issuerOf(e) === name).length) }))])
const sections = computed(() => {
  if (filter.value !== '*') return filtered.value.length ? [{ name: filter.value, items: filtered.value }] : []
  const favs = filtered.value.filter(e => e.is_favorite)
  const rest = filtered.value.filter(e => !e.is_favorite)
  const out = []
  if (favs.length) out.push({ name: '收藏', items: favs })
  for (const name of issuers.value) {
    const items = rest.filter(e => issuerOf(e) === name)
    if (items.length) out.push({ name, items })
  }
  return out
})
// Keyboard path for the most common task (find an entry, copy its code):
// while typing in the search box, ↑↓ move the target through the visible rows,
// Enter copies the target's code (TOTP fetches first), Esc clears the search.
const visibleRows = computed(() => sections.value.flatMap(g => g.items))
const target = ref(0)
const targetEntry = computed(() => (query.value.trim() ? visibleRows.value[Math.min(target.value, visibleRows.value.length - 1)] : null))
watch(query, () => { target.value = 0 })
function searchKey(event) {
  if (event.isComposing || event.keyCode === 229) return
  const n = visibleRows.value.length
  if (event.key === 'Escape') { if (query.value) { event.preventDefault(); query.value = '' } return }
  if (!query.value.trim() || !n) return
  const move = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (move) {
    event.preventDefault(); target.value = (Math.min(target.value, n - 1) + move + n) % n
    nextTick(() => document.querySelector(`[data-otp-id="${CSS.escape(visibleRows.value[target.value].id)}"]`)?.scrollIntoView({ block: 'nearest' }))
  } else if (event.key === 'Enter') { event.preventDefault(); void copy(targetEntry.value) }
}
// Toggle selection of currently visible entries without dropping selections made under other filters.
const allVisiblePicked = computed(() => filtered.value.length > 0 && filtered.value.every(e => selected.value.includes(e.id)))
function pickAllVisible() {
  const visibleIds = new Set(filtered.value.map(e => e.id))
  selected.value = allVisiblePicked.value
    ? selected.value.filter(id => !visibleIds.has(id))
    : [...new Set([...selected.value, ...visibleIds])]
}
// A saved or imported entry is brought into view: filters that would hide it
// are cleared, its row scrolls to the centre and is highlighted briefly.
/** @type {import('vue').Ref<string[]>} */
const highlighted = ref([])
let highlightTimer
async function reveal(ids) {
  if (!ids.length) return
  const rows = entries.value.filter(e => ids.includes(e.id))
  if (filter.value !== '*' && rows.some(e => issuerOf(e) !== filter.value)) filter.value = '*'
  if (query.value && rows.some(e => !matchesQuery(e))) query.value = ''
  highlighted.value = ids
  clearTimeout(highlightTimer); highlightTimer = setTimeout(() => { highlighted.value = [] }, 4000)
  await nextTick()
  document.querySelector(`[data-otp-id="${CSS.escape(ids[0])}"]`)?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
}
const iconPaths = { key: 'M15 7a4 4 0 1 1-3 7l-5 5H3v-4l5-5a4 4 0 0 1 7-3Z', shield: 'M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6Z', mail: 'M3 5h18v14H3ZM3 5l9 8 9-8', code: 'm8 5-6 7 6 7m8-14 6 7-6 7', cloud: 'M7 19h11a5 5 0 0 0 0-10A6 6 0 0 0 6 8a5.5 5.5 0 0 0 1 11Z', lock: 'M6 10h12v11H6Zm2 0V6a4 4 0 0 1 8 0v4' }
const remaining = entry => codes[entry.id]?.expires_at ? Math.max(0, Math.ceil((Date.parse(codes[entry.id].expires_at) - now.value) / 1000)) : 0
const shownCode = entry => entry.kind === 'hotp' || remaining(entry) > 0 ? codes[entry.id]?.code : null

function expireCodes() {
  for (const entry of entries.value) {
    if (entry.kind === 'totp' && codes[entry.id] && remaining(entry) === 0) { delete codes[entry.id]; expired[entry.id] = true }
  }
}
const { now, syncServerTime, syncTimer } = useServerClock({
  isActive: () => entries.value.some(entry => entry.kind === 'totp' && codes[entry.id]?.expires_at),
  onTick: expireCodes,
  onVisible: expireCodes
})

async function load() {
  const rows = await api('/api/v1/otp/entries')
  entries.value = rows.items
  if (filter.value !== '*' && !entries.value.some(e => issuerOf(e) === filter.value)) filter.value = '*'
  syncServerTime(rows.server_time)
  selected.value = selected.value.filter(id => entries.value.some(e => e.id === id))
}
function resetForm(entry) {
  for (const key of Object.keys(form)) delete form[key]
  Object.assign(form, {
    name: entry?.name ?? '',
    issuer: entry ? (entry.issuer ?? '') : (filter.value === '*' || filter.value === NO_ISSUER ? '' : filter.value),
    kind: entry?.kind ?? 'totp',
    secret: '',
    algorithm: entry?.algorithm ?? 'SHA1',
    digits: entry?.digits ?? 6,
    period: entry?.period ?? 30,
    counter: entry?.counter ?? 0,
    icon: entry?.icon ?? 'key',
    notes: entry?.notes ?? ''
  })
}
function edit(entry) {
  editId.value = entry?.id || ''
  resetForm(entry)
  error.value = ''; uriNote.value = ''; duplicateConflict.value = false; filledSecret = null
  advanced.value = Boolean(entry) && nonDefault(form)
  showEdit.value = true
}
// Advanced parameters stay folded unless the entry already differs from the defaults.
const advanced = ref(false)
const nonDefault = f => f.algorithm !== 'SHA1' || f.digits !== 6 || (f.kind === 'totp' ? f.period !== 30 : f.counter !== 0) || (f.icon && f.icon !== 'key')
// Pasting a whole otpauth:// link fills the form; the server validates on save
// exactly as for imports (worker/src/otp/formats.ts uriInput).
const uriNote = ref('')
let filledSecret = null
watch(() => form.secret, value => {
  if (value === filledSecret) return
  filledSecret = null; uriNote.value = ''
  if (typeof value !== 'string' || !/^otpauth:\/\//i.test(value.trim())) return
  try {
    const url = new URL(value.trim()), kind = url.hostname.toLowerCase()
    if (!['totp', 'hotp'].includes(kind)) throw new Error()
    const label = decodeURIComponent(url.pathname.slice(1)), colon = label.indexOf(':'), q = url.searchParams
    const issuer = q.get('issuer') ?? (colon === -1 ? '' : label.slice(0, colon))
    const name = issuer && label.startsWith(`${issuer}:`) ? label.slice(issuer.length + 1) : q.has('issuer') || colon === -1 ? label : label.slice(colon + 1)
    const secret = (q.get('secret') || '').replace(/\s+/g, '').toUpperCase()
    if (!secret) { uriNote.value = '链接缺少 secret 参数'; return }
    const parseIntParam = (key, fallback, min, max) => {
      const raw = q.get(key)
      if (raw === null || raw === '') return fallback
      if (!/^\d+$/.test(raw)) throw new Error('bad-param')
      const n = Number(raw)
      if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('bad-param')
      return n
    }
    const algRaw = (q.get('algorithm') || 'SHA1').toUpperCase()
    if (!['SHA1', 'SHA256', 'SHA512'].includes(algRaw)) throw new Error('bad-alg')
    const digits = parseIntParam('digits', 6, 6, 10)
    const period = parseIntParam('period', 30, 1, 86400)
    const counter = parseIntParam('counter', 0, 0, Number.MAX_SAFE_INTEGER - 1)
    if (editId.value && kind !== form.kind) { uriNote.value = '链接类型与现有条目不同，类型不能修改'; return }
    Object.assign(form, { kind, secret, name: name.trim() || form.name, issuer: issuer.trim() || form.issuer,
      algorithm: algRaw, digits, period, counter })
    filledSecret = form.secret; advanced.value ||= nonDefault(form)
    uriNote.value = '已从链接填入账户、服务和参数'
  } catch { uriNote.value = '无法解析这个 otpauth 链接' }
})
// The server refuses a secret that another entry already has (409
// duplicate_secret). The owner can still keep both: the retry sends allow_duplicate.
const duplicateConflict = ref(false)
async function save(allowDuplicate = false) {
  if (busy.value) return
  busy.value = true; error.value = ''; duplicateConflict.value = false
  try {
    const saved = await api(`/api/v1/otp/entries${editId.value ? '/' + editId.value : ''}`, { method: editId.value ? 'PATCH' : 'POST', body: JSON.stringify({ ...form, ...(allowDuplicate ? { allow_duplicate: true } : {}) }) })
    if (editId.value) { delete codes[editId.value]; delete expired[editId.value] }
    form.secret = ''; await load(); window.dispatchEvent(new Event('vv-palette-invalidate')); showEdit.value = false; notice.success('验证器已保存')
    await reveal([saved.id])
  } catch (e) { error.value = e.message; duplicateConflict.value = e.code === 'duplicate_secret' } finally { busy.value = false }
}
async function readCode(entry) {
  if (fetching[entry.id]) return null
  const epoch = secretScope.epoch()
  fetching[entry.id] = true
  try {
    let result
    if (entry.kind === 'hotp') {
      const storageKey = `vv-hotp-${entry.id}`, key = readSessionStorage(storageKey) || crypto.randomUUID()
      writeSessionStorage(storageKey, key)
      result = await api(`/api/v1/otp/${entry.id}/next`, { method: 'POST', headers: { 'Idempotency-Key': key } })
      removeSessionStorage(storageKey); entry.counter = Math.max(entry.counter, result.counter + 1)
    } else result = await api(`/api/v1/otp/${entry.id}`)
    if (!secretScope.isCurrent(epoch)) return null
    codes[entry.id] = result; syncServerTime(result.server_time)
    delete expired[entry.id]
    syncTimer()
    return result.code
  } catch (e) { if (secretScope.isCurrent(epoch)) notice.error(e.message); return null } finally { fetching[entry.id] = false }
}
// TOTP: one click initiates clipboard write inside the user gesture with a
// Promise item so Safari/WebKit keeps transient activation across the fetch.
// HOTP never fetches here: copying must not advance the counter.
async function copy(entry) {
  if (!entry || fetching[entry.id]) return
  const existing = shownCode(entry)
  if (!existing && entry.kind === 'hotp') { notice.info('HOTP 不会自动生成，请先点“生成下一码”'); return }
  const codePromise = existing ? existing : readCode(entry).then(value => { if (!value) throw new Error('missing'); return value })
  const copied = await writeClipboard(codePromise)
  if (!existing) {
    try { await codePromise } catch { return }
  }
  if (!copied) { notice.error('复制失败，请手动选择动态码'); return }
  copiedId.value = entry.id; clearTimeout(copiedTimer); copiedTimer = setTimeout(() => { copiedId.value = '' }, 1600)
  notice.success(`已复制 ${entry.issuer || entry.name} 的动态码`)
}
// Import: the preview marks items whose secret already exists (or repeats an
// earlier item); they are skipped unless the owner ticks 导入重复条目.
const includeDuplicates = ref(false)
/** @type {import('vue').Ref<number[]>} */
const selectedImportIndexes = ref([])
const previewWillImport = (row) => {
  if (!selectedImportIndexes.value.includes(row.index)) return false
  if (!row.duplicate_of) return true
  return includeDuplicates.value
}
const importCount = computed(() => preview.value ? preview.value.items.filter(previewWillImport).length : 0)
function openImport() { error.value = ''; preview.value = null; importResult.value = null; importText.value = ''; includeDuplicates.value = false; selectedImportIndexes.value = []; showImport.value = true }
function backToImportEdit() { preview.value = null; includeDuplicates.value = false; selectedImportIndexes.value = []; error.value = '' }
function closeImport() {
  if (busy.value) return
  const imported = (importResult.value?.items ?? []).filter(r => r.status === 'imported' && r.id).map(r => r.id)
  showImport.value = false; error.value = ''; importText.value = ''; preview.value = null; importResult.value = null; includeDuplicates.value = false; selectedImportIndexes.value = []
  void reveal(imported)
}
async function upload(event) { await readFiles([...event.target.files]); event.target.value = '' }
// A QR shown on a web page is quickest as a screenshot: Ctrl+V / ⌘V while the
// import dialog is open decodes it locally, the same way as an uploaded image.
function pasteImage(event) {
  if (busy.value || !showImport.value || preview.value || importResult.value) return
  const files = [...(event.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'))
  if (!files.length) return
  event.preventDefault(); void readFiles(files)
}
async function readFiles(files) {
  const epoch = secretScope.epoch()
  busy.value = true; error.value = ''; preview.value = null; importResult.value = null
  try {
    const texts = []
    for (const file of files) {
      if (!secretScope.isCurrent(epoch) || !showImport.value) return
      const tag = file.name ? `「${file.name}」` : '图片'
      if (file.size > 10 * 1024 * 1024) throw new Error(`${tag}超过 10 MB 限制`)
      if (file.type.startsWith('image/')) {
        const bitmap = await createImageBitmap(file)
        if (!secretScope.isCurrent(epoch) || !showImport.value) { bitmap.close(); return }
        const canvas = document.createElement('canvas')
        try {
          if (bitmap.width * bitmap.height > 32_000_000) throw new Error(`${tag}尺寸过大`)
          const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height))
          canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale)
          const context = canvas.getContext('2d', { willReadFrequently: true })
          if (!context) throw new Error(`${tag}无法读取图片`)
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height), { default: jsQR } = await import('jsqr')
          if (!secretScope.isCurrent(epoch) || !showImport.value) return
          const result = jsQR(pixels.data, pixels.width, pixels.height)
          if (!result || !/^otpauth(?:-migration)?:\/\//.test(result.data)) throw new Error(`${tag}中未识别到 OTP 二维码`)
          texts.push(result.data)
        } finally { canvas.width = 0; canvas.height = 0; bitmap.close() }
      } else {
        const text = await file.text()
        if (!secretScope.isCurrent(epoch) || !showImport.value) return
        texts.push(text)
      }
    }
    if (secretScope.isCurrent(epoch) && showImport.value) {
      importText.value = [importText.value, ...texts].filter(Boolean).join('\n')
    }
  } catch (e) { if (secretScope.isCurrent(epoch) && showImport.value) error.value = e.message } finally { busy.value = false }
}
async function importEntries(confirm = false) {
  busy.value = true; error.value = ''
  try {
    const body = confirm
      ? { text: importText.value, confirm: true, include_duplicates: includeDuplicates.value, indexes: [...selectedImportIndexes.value] }
      : { text: importText.value, confirm: false }
    const result = await api('/api/v1/otp/import', { method: 'POST', body: JSON.stringify(body) })
    if (!confirm) {
      preview.value = result
      includeDuplicates.value = false
      selectedImportIndexes.value = result.items.map(r => r.index)
    } else {
      importText.value = ''; await load(); window.dispatchEvent(new Event('vv-palette-invalidate'))
      importResult.value = result; preview.value = null; includeDuplicates.value = false; selectedImportIndexes.value = []
    }
  } catch (e) { error.value = e.message } finally { busy.value = false }
}
async function exportEntries() {
  const epoch = secretScope.epoch()
  busy.value = true; error.value = ''
  try {
    const result = await withReauth(() => api('/api/v1/otp/export', { method: 'POST', body: JSON.stringify({ ids: selected.value, format: exportFormat.value }) }))
    if (!secretScope.isCurrent(epoch)) return
    secretScope.downloadBlob(new Blob([result.text], { type: 'text/plain;charset=utf-8' }), exportFormat.value === 'uris' ? 'v-verify-otp.txt' : 'v-verify-2fauth.json')
    closeExport(true)
  } catch (e) { if (secretScope.isCurrent(epoch) && e.code !== 'reauth_cancelled') error.value = e.message } finally { busy.value = false }
}
function closeExport(force = false) { if (!force && busy.value) return; showExport.value = false; error.value = '' }

async function removeEntry() {
  busy.value = true; error.value = ''
  try { await api(`/api/v1/otp/entries/${deleteId.value}?confirm=delete`, { method: 'DELETE' }); delete codes[deleteId.value]; delete expired[deleteId.value]; removeSessionStorage(`vv-hotp-${deleteId.value}`); deleteId.value = ''; await load(); window.dispatchEvent(new Event('vv-palette-invalidate')) } catch (e) { error.value = e.message } finally { busy.value = false }
}
onMounted(() => {
  document.addEventListener('paste', pasteImage)
  void load().catch(e => { error.value = e.message })
})
onUnmounted(() => { clearTimeout(highlightTimer); clearTimeout(copiedTimer); document.removeEventListener('paste', pasteImage) })
</script>
<template>
  <main id="workspace-main" tabindex="-1" class="otp-page">
    <PageMasthead number="05" eyebrow="独立管理你的业务验证器" title="2FA 验证器"><template #actions><button @click="openImport">导入 / 扫码图片</button><button class="primary" @click="edit()">添加验证器</button></template></PageMasthead>
    <div class="otp-toolbar">
      <label class="otp-search-field"><span class="sr-only">搜索服务商、账户名或备注</span><Icon name="search" /><input v-model="query" type="search" placeholder="搜索服务商、账户名或备注" aria-describedby="otp-search-hint" @keydown="searchKey" /></label>
      <SelectMenu v-model="filter" align="end" label="按服务商筛选" :options="issuerOptions" />
      <button class="tool" :disabled="!selected.length" @click="openExport"><Icon name="download" />导出所选<span v-if="selected.length" class="tool-count">{{ selected.length }}</span></button>
    </div>
    <p id="otp-search-hint" class="otp-search-hint muted" aria-live="polite">{{ query.trim() && visibleRows.length && targetEntry ? `回车复制「${targetEntry.issuer || targetEntry.name}」的动态码 · ↑↓ 切换 · Esc 清空` : query.trim() ? '' : '搜索后按回车可直接复制第一个匹配项的动态码' }}</p>
    <p v-if="error && !showEdit && !showImport && !showExport && !deleteId" class="error" role="alert">{{ error }}</p>
    <p v-if="!entries.length" class="otp-empty muted">添加或导入验证器，集中查看 TOTP 动态码和生成 HOTP。</p>
    <p v-else-if="!filtered.length" class="otp-empty muted">没有符合筛选的条目。</p>
    <div v-if="filtered.length" class="otp-list-head">
      <label class="otp-selection"><input type="checkbox" :checked="allVisiblePicked" :indeterminate.prop="!allVisiblePicked && filtered.some(e => selected.includes(e.id))" aria-label="全选本页" @change="pickAllVisible" /></label>
      <span class="muted">{{ selected.length ? `已选 ${selected.length} 个` : `${filtered.length} 个条目` }}</span>
    </div>
    <section v-for="group in sections" :key="group.name" class="otp-section" :aria-label="group.name"><h2 class="otp-section-title">{{ group.name }} <span>{{ group.items.length }}</span></h2>
    <ul class="otp-list"><li v-for="entry in group.items" :key="entry.id" class="otp-entry" :class="{ 'just-added': highlighted.includes(entry.id), 'is-target': targetEntry?.id === entry.id }" :data-otp-id="entry.id">
      <label class="otp-selection"><input v-model="selected" type="checkbox" :value="entry.id" :aria-label="`选择 ${entry.name}`" /></label>
      <span class="otp-mark"><VendorMark :vendor="vendorOfName(entry.issuer || entry.name)" :seed="entry.issuer || entry.name" :size="52" /><svg v-if="entry.icon && entry.icon !== 'key'" class="otp-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path :d="iconPaths[entry.icon] || iconPaths.key" /></svg></span>
      <div class="otp-identity"><strong>{{ entry.issuer || entry.name }}</strong><span v-if="entry.issuer">{{ entry.name }}</span><small>{{ entry.kind.toUpperCase() }} · {{ entry.algorithm }} · {{ entry.digits }} 位<span v-if="entry.kind === 'hotp'"> · 下一计数 {{ entry.counter }}</span><span v-else> · {{ entry.period }} 秒</span></small><p v-if="entry.notes" class="muted">{{ entry.notes }}</p></div>
      <div class="otp-output"><code v-if="shownCode(entry)" class="otp-code"><FlapCode :value="shownCode(entry)" /></code><span v-if="entry.kind === 'totp' && shownCode(entry)" class="otp-bar" aria-hidden="true"><span :style="{ width: `${(remaining(entry) / entry.period) * 100}%` }" :class="{ low: remaining(entry) <= 5 }" /></span><span v-else class="muted">{{ expired[entry.id] ? '已到期，请重新点击显示' : '尚未显示' }}</span><small v-if="entry.kind === 'totp' && codes[entry.id]">{{ remaining(entry) }} 秒后到期</small><small v-if="entry.kind === 'hotp' && codes[entry.id]">已生成 · 计数 {{ codes[entry.id].counter }}</small></div>
      <div class="otp-actions"><button v-if="entry.kind === 'hotp' || !shownCode(entry)" class="tool" :disabled="fetching[entry.id]" @click="readCode(entry)">{{ fetching[entry.id] ? '正在获取…' : entry.kind === 'hotp' ? '生成下一码 / 重试' : '显示当前码' }}</button><button class="tool" :class="copiedId === entry.id ? 'done' : { primary: shownCode(entry) }" :disabled="fetching[entry.id] || (entry.kind === 'hotp' && !shownCode(entry))" @click="copy(entry)"><Icon v-if="copiedId === entry.id" name="check" :size="14" />{{ copiedId === entry.id ? '已复制' : '复制' }}</button><button class="tool tool-quiet otp-fav" :class="{ active: entry.is_favorite }" :aria-pressed="Boolean(entry.is_favorite)" :aria-label="`${entry.is_favorite ? '取消收藏' : '收藏'} ${entry.name}`" :title="entry.is_favorite ? '取消收藏' : '收藏'" :disabled="Boolean(favoriting[entry.id])" @click="toggleFavorite(entry)"><Icon name="star" :size="15" /></button><button class="tool tool-quiet" :disabled="Boolean(revealingId)" :aria-label="`查看密钥 · ${entry.name}`" @click="revealSecret(entry)">{{ revealingId === entry.id ? '验证中…' : '查看密钥' }}</button><button class="tool tool-quiet" @click="edit(entry)">编辑</button><button class="tool tool-quiet tool-danger" :aria-label="`删除 ${entry.name}`" @click="deleteId = entry.id; error = ''">删除</button></div>
    </li></ul></section>
  </main>
  <AppDialog :show="showEdit" :title="editId ? '编辑验证器' : '添加验证器'" size="m" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && !busy && (showEdit = false, form.secret = '', error = '', duplicateConflict = false)"><form @submit.prevent="save()">
    <div class="otp-form-grid"><label>账户名<input v-model="form.name" required maxlength="320" /></label><label>服务商<input v-model="form.issuer" maxlength="320" list="otp-issuers" placeholder="如 GitHub" /><datalist id="otp-issuers"><option v-for="name in issuers.filter(n => n !== NO_ISSUER)" :key="name" :value="name" /></datalist><small>列表按服务商分组</small></label></div>
    <label>{{ editId ? '替换 secret（留空保留）' : 'Base32 secret' }}<input v-model="form.secret" type="password" autocomplete="off" :required="!editId" spellcheck="false" aria-describedby="otp-secret-hint" /><small id="otp-secret-hint" :class="{ error: uriNote.startsWith('无法') || uriNote.startsWith('链接') }" aria-live="polite">{{ uriNote || '也可以直接粘贴完整的 otpauth:// 链接' }}</small></label>
    <div class="otp-form-grid"><label>类型<select v-model="form.kind" :disabled="Boolean(editId)"><option value="totp">TOTP · 按时间变化</option><option value="hotp">HOTP · 手动推进计数</option></select></label></div>
    <details class="otp-advanced" :open="advanced" @toggle="advanced = /** @type {HTMLDetailsElement} */ ($event.target).open"><summary>高级参数（算法、位数、{{ form.kind === 'totp' ? '周期' : '计数器' }}、图标）· {{ form.algorithm }} · {{ form.digits }} 位 · {{ form.kind === 'totp' ? `${form.period} 秒` : `计数 ${form.counter}` }}</summary><div class="otp-form-grid"><label>算法<select v-model="form.algorithm"><option>SHA1</option><option>SHA256</option><option>SHA512</option></select></label><label>位数<input v-model.number="form.digits" type="number" min="6" max="10" required /></label><label v-if="form.kind === 'totp'">周期（秒）<input v-model.number="form.period" type="number" min="1" max="86400" required /></label><label v-else>下一计数器<input v-model.number="form.counter" type="number" min="0" step="1" required /></label><label>本地图标<select v-model="form.icon"><option value="key">钥匙</option><option value="shield">盾牌</option><option value="mail">邮箱</option><option value="code">代码</option><option value="cloud">云</option><option value="lock">锁</option></select></label></div></details>
    <label>备注<textarea v-model="form.notes" rows="2" maxlength="4000" /></label><p v-if="error" class="error" role="alert">{{ error }}<template v-if="duplicateConflict"> 重复的 secret 会生成相同的动态码。<button type="button" class="link-button" :disabled="busy" @click="save(true)">仍要保存</button></template></p><button class="primary" :disabled="busy">保存验证器</button>
  </form></AppDialog>
  <AppDialog :show="showImport" title="导入验证器" size="m" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && closeImport()">
    <p class="muted">支持 otpauth URI、2FAuth schema 1、Aegis 明文 JSON、Bitwarden JSON、2FAS JSON、Ente Auth 和 Google Authenticator 迁移二维码。图片仅在当前浏览器解码。多页迁移请导入同一批次全部图片。</p><p class="muted">网页上的二维码可以截图后直接按 Ctrl+V（Mac 为 ⌘V）粘贴到这里。</p>
    <template v-if="!preview && !importResult"><label>上传文本或二维码图片<input type="file" accept=".txt,.json,image/png,image/jpeg,image/webp" multiple @change="upload" /></label><label>或粘贴导入内容<textarea v-model="importText" rows="6" autocomplete="off" spellcheck="false" /></label><button class="primary" :disabled="busy || !importText.trim()" @click="importEntries()">脱敏预览</button></template>
    <template v-if="preview"><ul class="import-preview"><li v-for="row in preview.items" :key="row.index" :class="{ 'is-duplicate': !previewWillImport(row) }"><label class="checkbox"><input v-model="selectedImportIndexes" type="checkbox" :value="row.index" /><strong class="with-mark"><VendorMark :vendor="vendorOfName(row.issuer || row.name)" :seed="row.issuer || row.name" :size="24" />{{ row.issuer }} · {{ row.name }}</strong></label><small>{{ row.kind.toUpperCase() }} · {{ row.algorithm }} · {{ row.digits }} 位 · {{ row.kind === 'totp' ? row.period + ' 秒' : '计数 ' + row.counter }}</small><code>secret {{ row.secret }}</code><span v-if="row.duplicate_of" class="duplicate-note" :class="row.duplicate_kind === 'batch' ? 'in-batch' : 'existing'">{{ row.duplicate_kind === 'batch' ? '本文件内重复：与' : '你已经有这个了：secret 与' }}{{ row.duplicate_of }}相同{{ includeDuplicates ? '，将一并导入' : '，默认跳过' }}</span></li><li v-for="row in preview.errors" :key="`error-${row.index}`" class="error">第 {{ row.index }} 项：{{ row.message }}</li></ul><p class="muted">将新增验证器；不会覆盖已有条目。</p><label v-if="preview.duplicates" class="checkbox"><input v-model="includeDuplicates" type="checkbox" />仍导入 {{ preview.duplicates }} 个 secret 重复的条目</label><div class="form-actions"><button :disabled="busy" @click="backToImportEdit">返回编辑</button><button class="primary" :disabled="busy || !importCount" @click="importEntries(true)">确认导入 {{ importCount }} 项</button></div></template>
    <template v-if="importResult"><ul class="import-preview"><li v-for="row in importResult.items" :key="row.index">第 {{ row.index }} 项：{{ row.status === 'imported' ? '导入成功' : row.status === 'duplicate' ? `已跳过，secret 与${row.duplicate_of}相同` : row.error }}</li></ul><button class="primary" @click="closeImport">完成</button></template><p v-if="error" class="error" role="alert">{{ error }}</p>
  </AppDialog>
  <AppDialog :show="showExport" title="导出所选验证器" size="s" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && closeExport()"><form @submit.prevent="exportEntries"><p>导出文件包含明文 secret，请保存在安全位置。此操作会记录日志。</p><label>导出格式<select v-model="exportFormat"><option value="uris">otpauth URI 列表</option><option value="2fauth">2FAuth 8.0.2 · schema 1 JSON</option></select></label><p v-if="exportFormat === '2fauth'" class="muted">已验证 2FAuth 8.0.2 导入。该版本不接受标签中的冒号，会将 Steam 发行者改为 Steam 算法；遇到这些条目将停止导出并说明原因。</p><p v-if="error" class="error" role="alert">{{ error }}</p><button class="primary" :disabled="busy">{{ busy ? '导出中…' : '导出' }}</button></form></AppDialog>
  <AppDialog data-secret-dialog :show="Boolean(revealedSecret)" title="验证器密钥" size="s" @update:show="value => !value && closeSecret()"><template v-if="revealedSecret">
    <p class="mailbox-policy-address">{{ revealedSecret.issuer ? `${revealedSecret.issuer} · ${revealedSecret.name}` : revealedSecret.name }}</p>
    <p class="muted">密钥仅在当前弹窗显示，关闭后清除。此操作已记录日志。</p>
    <img v-if="secretQr" class="totp-qr" :src="secretQr" alt="验证器二维码" />
    <div class="secret-row"><code>{{ revealedSecret.secret }}</code><button type="button" @click="copySecretText(revealedSecret.secret, '密钥已复制')">复制密钥</button></div>
    <details><summary>otpauth 链接</summary><div class="secret-row"><code>{{ revealedSecret.uri }}</code><button type="button" @click="copySecretText(revealedSecret.uri, '链接已复制')">复制链接</button></div></details>
    <div class="form-actions"><button type="button" class="primary" @click="closeSecret">关闭</button></div>
  </template></AppDialog>
  <AppDialog :show="Boolean(deleteId)" title="删除验证器" size="s" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && !busy && (deleteId = '', error = '')"><p>将删除此条目的 secret 和 HOTP 发行记录。删除后需重新导入才能恢复取码。</p><p v-if="error" class="error" role="alert">{{ error }}</p><div class="form-actions"><button :disabled="busy" @click="deleteId = ''; error = ''">取消</button><button class="primary" :disabled="busy" @click="removeEntry">确认删除验证器</button></div></AppDialog>
</template>
