<script setup>
import { computed, onMounted, onUnmounted, reactive, ref, nextTick, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { NDrawer, useMessage } from 'naive-ui'
import { api } from '../api'
import AccountImport from './AccountImport.vue'
import UrlSourceDialog from './UrlSourceDialog.vue'
import MailSidebar from './MailSidebar.vue'
import MailboxPolicy from './MailboxPolicy.vue'
import CredentialExport from './CredentialExport.vue'
import ExpiryPresets from './ExpiryPresets.vue'
import Icon from './Icon.vue'
import SelectMenu from './SelectMenu.vue'
import VendorMark from './VendorMark.vue'
import { vendorOfMailbox } from '../utils/vendors'
import GlideSlab from './GlideSlab.vue'
import MailReader from './MailReader.vue'
import MailRow from './MailRow.vue'
import HatchScene from './HatchScene.vue'
import { useBulkMail } from '../composables/useBulkMail'
import { useMailboxes } from '../composables/useMailboxes'
import { useMailList } from '../composables/useMailList'
import { useMailReader } from '../composables/useMailReader'
import { useMailWatch } from '../composables/useMailWatch'
import { useServerClock } from '../composables/useServerClock'
import { LIST_MAX, LIST_MIN, useListLayout } from '../composables/useListLayout'
import { hhmm, useClock } from '../composables/useClock'
import { takeRequestedMailbox } from '../navigation'
import { writeClipboard } from '../utils/clipboard'
import { folderName, parseLocalDateTime, rowCode } from '../utils/format'
import { sourceHealth } from '../utils/source-health'
import { stashRuleDraft } from '../utils/rule-draft'

const notice = useMessage()
const props = defineProps({ source: { type: String, default: 'domain' } })
const emit = defineEmits(['standby'])

const showUrl = ref(false), editingUrl = ref(''), showImport = ref(false), showExport = ref(false)
const showPolicy = ref(false), showCreate = ref(false), drawer = ref(false)
/** @type {import('vue').Ref<any[]>} */
const policyTargets = ref([])
/** @type {import('vue').Ref<any[]>} */
const exportTargets = ref([])
const policyView = ref('policy'), reauthFor = ref('')
const prefix = ref(''), createExpiry = ref(''), creating = ref(false)
/** @type {import('vue').Ref<HTMLElement | null>} */
const list = ref(null)
/** @type {import('vue').Ref<any>} */
const reader = ref(null)

let pendingDrawerAction
function openFromSidebar(kind) {
  const open = () => {
    ;({ create: showCreate, import: showImport, policy: showPolicy, url: showUrl, export: showExport })[kind].value = true
  }
  if (drawer.value) { pendingDrawerAction = open; drawer.value = false }
  else open()
}
function afterDrawerLeave() { const open = pendingDrawerAction; pendingDrawerAction = null; open?.() }
function openUrl(id = '') { editingUrl.value = id; openFromSidebar('url') }
function openReauth() { reauthFor.value = mailbox.value?.address || ''; openFromSidebar('import') }
function openExport(targets) { exportTargets.value = targets; openFromSidebar('export') }

// Brief “已复制” state on the button that was used (address or a row's code).
const copied = ref('')
let copiedTimer
function flashCopied(key) { copied.value = key; clearTimeout(copiedTimer); copiedTimer = setTimeout(() => { copied.value = '' }, 1600) }

const { listWidth, collapsed, setCollapsed, resizeKey, resizeStart } = useListLayout()
const FOLDERS = [{ value: '', label: '全部邮件' }, { value: 'inbox', label: '收件箱' }, { value: 'junkemail', label: '垃圾邮件' }]

let syncTimerRef = () => {}
/** @type {(_iso?: string) => void} */
let syncServerTimeRef = () => {}

const boxState = useMailboxes({
  source: () => props.source,
  onSelectionCleared: () => {
    listPrimed = false
    lastLatest = undefined
    maxSeenSortTime = 0
    recentRestoredIds.clear()
    clearUndo()
    bulk.endSelecting()
    mailReader.closeReader()
    mailList.cancelList()
    mailList.mails.value = []
    mailList.error.value = ''
  },
  onReady: async id => {
    if (id) await mailList.loadMails()
    else { mailList.loading.value = false; syncTimerRef() }
  },
  onError: e => { mailList.error.value = e.message; mailList.loading.value = false }
})
const {
  mailboxes, selectedMailbox, mailbox, domains, domain, includeHistory,
  boxPicking, boxPicked, highlightedBoxes,
  setBoxPicking, pickBox, setPickedBoxes, bumpUnread, setUnread,
  loadMailboxes, refreshMailboxCounts, openNew
} = boxState

let unmounted = false, listPrimed = false, maxSeenSortTime = 0
const recentRestoredIds = new Set()
/** @type {string | null | undefined} */
let lastLatest = undefined
let sidebarTick = 0
const sortTimeOf = m => m?.sort_time ?? m?.received_at ?? 0

const mailList = useMailList({
  selectedMailbox,
  syncServerTime: iso => syncServerTimeRef(iso),
  onLoaded: items => {
    bulk.keepPicks(items)
    listPrimed = true
    for (const m of items) {
      const t = sortTimeOf(m)
      if (t > maxSeenSortTime) maxSeenSortTime = t
    }
    if (!query.value) lastLatest = items[0]?.id ?? null
  },
  onAfterLoad: () => syncTimerRef()
})
const { mails, loading, error, query, folder, nextCursor, searchPending, loadMails, searchSoon } = mailList

const mailReader = useMailReader({
  selectedMailbox, mailbox, mails, getNow: () => now.value, listRef: list, readerRef: reader, notice, bumpUnread,
  syncServerTime: iso => syncServerTimeRef(iso),
  syncTimer: () => syncTimerRef()
})
const { selected, reading, pendingReads, lastReadId, htmlMode, remoteAllowed, showRemoteConfirm, copying, actionBusy, closeReader, read, markUnread, reextract, fetchOriginal, back } = mailReader

const bulk = useBulkMail({
  mails, mailboxId: selectedMailbox, notice, bumpUnread,
  closeIfOpen: ids => { if (ids.includes(selected.value?.id)) closeReader() },
  reload: () => loadMails(), refreshCounts: () => refreshMailboxCounts(),
  focusList: async () => { await nextTick(); list.value?.focus({ preventScroll: true }) },
  onDeleted: () => { if (query.value) lastLatest = undefined },
  onRestored: ids => {
    for (const id of ids) recentRestoredIds.add(id)
    setTimeout(() => { for (const id of ids) recentRestoredIds.delete(id) }, 15_000)
  }
})
const { selecting, picked, allPicked, markingRead, toggleSelecting, pick, pickAll, markPickedRead, undo, clearUndo, undoDelete, confirmDelete, deleting: deletingMail, deleteConfirmed } = bulk

const canPoll = () => props.source === 'domain' && Boolean(mailbox.value) && !mailbox.value?.deleted_at
const beat = ref(0), arrivals = ref(0)
/** @param {AbortSignal} signal */
async function pollOnce(signal) {
  if (signal?.aborted || loading.value || searchPending.value || !listPrimed || unmounted || deletingMail.value || undo.value?.busy || markingRead.value) return
  beat.value++
  const box = selectedMailbox.value
  try {
    const latest = await api(`/api/v1/mailboxes/${box}/latest`, { signal })
    if (signal?.aborted || unmounted || box !== selectedMailbox.value || loading.value || searchPending.value || !listPrimed || deletingMail.value || undo.value?.busy || markingRead.value) return
    syncServerTime(latest.server_time)
    if (typeof latest.unread === 'number' && !actionBusy.unread && pendingReads.value === 0) setUnread(latest.unread, box)
    const baseline = lastLatest === undefined ? (mails.value[0]?.id ?? null) : lastLatest
    const stale = query.value
      ? latest.latest_id !== baseline
      : latest.latest_id !== (mails.value[0]?.id ?? null)
    if (stale) {
      const trulyNewTop = latest.latest_id !== (lastLatest === undefined ? baseline : lastLatest)
      // Avoid silently dropping multi-page selections when a background poll arrives.
      const preserveMultiPageSelection = selecting.value && picked.value.size > 0 && mails.value.length > 50
      if (preserveMultiPageSelection) {
        if (trulyNewTop && latest.latest_id !== null && !recentRestoredIds.has(latest.latest_id)) {
          arrivals.value++; window.dispatchEvent(new CustomEvent('vv-mail-arrived'))
          if (!matchMedia('(max-width: 767px)').matches) notice.info('收到新邮件，完成选择后可刷新查看')
        }
        lastLatest = latest.latest_id
      } else {
        const known = new Set(mails.value.map(m => m.id))
        const prevMaxTime = maxSeenSortTime
        const ok = await loadMails(false, { silent: true })
        if (!ok || signal?.aborted || unmounted || box !== selectedMailbox.value) return
        const fresh = mails.value.filter(m => !known.has(m.id) && !recentRestoredIds.has(m.id) && sortTimeOf(m) >= prevMaxTime).length
        if (trulyNewTop && fresh) { arrivals.value++; window.dispatchEvent(new CustomEvent('vv-mail-arrived')) }
        if (trulyNewTop && fresh && !matchMedia('(max-width: 767px)').matches) notice.info(`收到 ${fresh} 封新邮件`)
        lastLatest = latest.latest_id
      }
    } else {
      lastLatest = latest.latest_id
    }
    if (++sidebarTick % 6 === 0 && !unmounted) await refreshMailboxCounts()
  } catch { /* A transient failure just waits for the next tick. */ }
}
const { polling, startPolling, stopPolling } = useMailWatch({ canPoll, check: pollOnce, onStart: () => { lastLatest = undefined } })

const { now, syncServerTime, syncTimer } = useServerClock({
  isActive: () =>
    Boolean(selected.value?.extraction?.status === 'ok' && selected.value.expires_at > now.value) ||
    mails.value.some(mail => mail.has_valid_code && mail.expires_at > now.value) ||
    Boolean(mailbox.value?.retry_after > now.value) ||
    Boolean(mailbox.value?.expires_at > now.value && mailbox.value.expires_at - now.value < 3600_000),
  onHidden: () => { if (polling.value === 'on') stopPolling('off') },
  onVisible: () => { if (canPoll() && polling.value !== 'paused') startPolling({ resume: true }) }
})
syncTimerRef = syncTimer
syncServerTimeRef = syncServerTime

const health = computed(() => sourceHealth(mailbox.value))
const heading = computed(() => (['outlook_graph', 'imap'].includes(props.source) ? folderName(folder.value) : '收件箱'))
const remaining = computed(() =>
  selected.value?.expires_at ? Math.max(0, Math.ceil((selected.value.expires_at - now.value) / 1000)) : 0
)
const valid = computed(
  () =>
    mailbox.value?.enabled &&
    !mailbox.value?.deleted_at &&
    selected.value?.extraction?.status === 'ok' &&
    selected.value.received_at <= now.value &&
    remaining.value > 0
)

function chooseFolder(value) {
  folder.value = value
  bulk.endSelecting()
  closeReader()
  void loadMails()
}
function openPolicy(targets, view = 'policy') { policyView.value = view; policyTargets.value = targets; openFromSidebar('policy') }
function manageCurrent(view) { if (mailbox.value) openPolicy([mailbox.value], view) }
function policyUpdated(action) {
  if (action !== 'clear' && boxPicking.value) setBoxPicking(false)
  if (action !== 'policy') {
    closeReader()
    clearUndo()
  }
  window.dispatchEvent(new Event('vv-palette-invalidate'))
  void loadMailboxes()
}
function openRequested() {
  const id = takeRequestedMailbox(props.source)
  if (id && id !== selectedMailbox.value) void (mailboxes.value.some(b => b.id === id) ? chooseMailbox(id) : openNew([id]))
}
function handleSavedMailboxes(ids) {
  window.dispatchEvent(new Event('vv-palette-invalidate'))
  return openNew(ids)
}
async function chooseMailbox(id) {
  if (id === selectedMailbox.value && listPrimed) { drawer.value = false; return }
  listPrimed = false
  maxSeenSortTime = 0
  recentRestoredIds.clear()
  lastLatest = undefined
  if (undo.value && undo.value.boxId !== id) clearUndo()
  bulk.endSelecting()
  closeReader()
  mailList.cancelList()
  selectedMailbox.value = id
  mails.value = []
  error.value = ''
  drawer.value = false
  await loadMails()
}
function ruleFromMail() {
  stashRuleDraft(selected.value)
  window.dispatchEvent(new CustomEvent('vv-navigate', { detail: 'rules' }))
}
const refreshingBoxes = reactive(new Set())
const isRefreshing = computed(() => refreshingBoxes.has(selectedMailbox.value))
async function refresh() {
  const boxId = selectedMailbox.value
  const currentBox = mailbox.value
  if (!boxId || currentBox?.deleted_at || (!currentBox?.enabled && props.source !== 'domain')) return
  if (props.source === 'domain') { await loadMails(); return }
  if (refreshingBoxes.has(boxId)) return
  refreshingBoxes.add(boxId)
  error.value = ''
  beat.value++
  try {
    const result = await api(`/api/v1/mailboxes/${boxId}/refresh`, { method: 'POST' })
    if (unmounted) return
    await refreshMailboxCounts()
    if (unmounted) return
    if (selectedMailbox.value !== boxId) {
      notice.success(`连接正常，取件完成，处理 ${result.archived} 封邮件`)
      return
    }
    await loadMails(false, { silent: true })
    if (unmounted) return
    if (result.status === 'incomplete') error.value = '已保存本次取得的邮件；分页尚未完整覆盖，请继续取件。'
    else if (result.time_state && result.time_state !== 'known')
      notice.warning('邮件已保存，收件时间不可用于当前有效取码')
    else notice.success(`连接正常，取件完成，处理 ${result.archived} 封邮件`)
  } catch (e) {
    if (unmounted) return
    await refreshMailboxCounts()
    if (unmounted) return
    if (selectedMailbox.value === boxId) {
      // Avoid duplicating the same error in both the mailbox health line and an alert banner.
      if (health.value?.tone !== 'error') error.value = e.message
      else notice.error(e.message)
    } else {
      notice.error(e.message)
    }
  } finally {
    refreshingBoxes.delete(boxId)
  }
}
async function createMailbox() {
  if (creating.value) return
  const expiresAt = parseLocalDateTime(createExpiry.value)
  if (Number.isNaN(expiresAt)) { notice.error('地址过期时间格式无效'); return }
  creating.value = true
  /** @type {(value: string) => void} */
  let resolveAddress = () => {}
  /** @type {(reason?: unknown) => void} */
  let rejectAddress = () => {}
  const address = new Promise((resolve, reject) => { resolveAddress = resolve; rejectAddress = reject })
  address.catch(() => {})
  const copiedAddr = writeClipboard(address) // started synchronously within the submit
  try {
    const cleanPrefix = prefix.value.trim().toLowerCase()
    const box = await api('/api/v1/mailboxes', {
      method: 'POST',
      body: JSON.stringify({
        prefix: cleanPrefix,
        domain: domain.value,
        expires_at: expiresAt
      })
    })
    // Resolve the clipboard promise immediately while the user gesture is fresh.
    resolveAddress(box.address)
    showCreate.value = false
    prefix.value = ''
    createExpiry.value = ''
    window.dispatchEvent(new Event('vv-palette-invalidate'))
    await openNew([box.id])
    notice.success((await copiedAddr) ? `已创建并复制 ${box.address}` : `已创建 ${box.address}，可点“复制地址”`)
  } catch (e) {
    rejectAddress(e)
    notice.error(e.message)
  } finally {
    creating.value = false
  }
}
async function copyAddress() {
  const address = mailbox.value?.address
  if (!address) return
  if (await writeClipboard(address)) { flashCopied('address'); notice.success(`已复制 ${address}`) }
  else notice.error('复制失败，请手动选择地址')
}
async function copyRowCode(mail) {
  const value = mail.valid_code || mail.valid_link
  if (!value || !(mail.expires_at > now.value)) return
  if (await writeClipboard(value)) { flashCopied(mail.id); notice.success(mail.valid_code ? `已复制验证码 ${mail.valid_code}` : '已复制验证链接') }
  else notice.error('复制失败，请打开邮件手动复制')
}
async function copyCode() {
  if (!valid.value) return
  const code = selected.value?.extraction?.code
  const value = code || selected.value?.extraction?.link
  if (!value) return
  copying.value = true
  try {
    if (await writeClipboard(value)) {
      flashCopied('reader')
      notice.success(code ? `已复制验证码 ${value}` : '已复制验证链接')
    } else {
      notice.error('复制失败，请手动选择内容')
    }
  } finally {
    copying.value = false
  }
}

const sidebarProps = computed(() => ({
  source: props.source,
  mailboxes: mailboxes.value,
  selectedMailbox: selectedMailbox.value,
  now: now.value,
  loading: loading.value,
  includeHistory: includeHistory.value,
  picking: boxPicking.value,
  picked: boxPicked.value,
  highlighted: highlightedBoxes.value
}))
const sidebarEvents = {
  close: () => { drawer.value = false },
  create: () => openFromSidebar('create'),
  import: () => openFromSidebar('import'),
  url: () => openUrl(),
  export: openExport,
  history: value => { includeHistory.value = value; void loadMailboxes() },
  choose: chooseMailbox,
  policy: targets => openPolicy(targets),
  picking: setBoxPicking,
  pick: pickBox,
  'pick-set': setPickedBoxes,
  delete: targets => openPolicy(targets, 'delete')
}

const shownId = computed(() => (reading.value ? lastReadId.value : selected.value?.id))
const wallClock = useClock()
const satellites = computed(() => mailboxes.value.filter(b => !b.deleted_at && b.enabled).map(b => ({ id: b.id, vendor: vendorOfMailbox(b), seed: b.address || b.name, label: props.source === 'url' ? b.name : b.address, unread: b.unread })))
const unreadTotal = computed(() => satellites.value.reduce((sum, b) => sum + (b.unread || 0), 0))
const refreshDisabled = computed(
  () =>
    loading.value ||
    isRefreshing.value ||
    !selectedMailbox.value ||
    Boolean(mailbox.value?.deleted_at) ||
    (props.source !== 'domain' && !mailbox.value?.enabled) ||
    mailbox.value?.retry_after > now.value
)
const refreshLabel = computed(() => (loading.value || isRefreshing.value ? '刷新中…' : props.source === 'domain' ? '刷新' : '取件'))
const emptyState = computed(() =>
  selectedMailbox.value
    ? health.value?.tone === 'error'
      ? { title: health.value.text, hint: health.value.action === 'reauth' ? '取件不会成功，直到粘贴新的凭据。' : '请先解决上面的问题再取件。', action: health.value.action === 'reauth' ? '重新导入凭据' : health.value.action === 'edit_url' ? '编辑来源' : null, mode: health.value.action }
      : { title: '收件箱是空的', hint: '收到的邮件会显示在这里。' }
    : {
        title: '从第一个邮箱开始',
        hint:
          { domain: '创建一个地址，集中接收验证邮件。', url: '添加响应地址并预览邮件字段。' }[props.source] ||
          '导入账号后，点击取件验证授权并读取邮件。',
        action: { domain: '创建邮箱', url: '添加来源' }[props.source] || '导入账号'
      }
)
function startFirst() {
  if (props.source === 'domain') showCreate.value = true
  else if (props.source === 'url') openUrl()
  else showImport.value = true
}
const expiryNotice = computed(() => {
  const at = mailbox.value?.expires_at
  if (props.source !== 'domain' || !at || at <= now.value || mailbox.value.deleted_at) return null
  const left = at - now.value, soon = left <= 86400_000
  const text = left < 3570_000 ? `${Math.max(1, Math.round(left / 60000))} 分钟后过期` : soon ? `${Math.round(left / 3600_000)} 小时后过期` : `${Math.ceil(left / 86400_000)} 天后过期`
  return { soon, text: `地址 ${text} · ${new Date(at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` }
})
function listKey(event) {
  if (event.defaultPrevented || event.target.closest('input, textarea, select, [contenteditable], .select-menu')) return
  const rows = [...(list.value?.querySelectorAll('.mail-row') || [])].map(el => /** @type {HTMLElement} */ (el))
  const focused = rows.findIndex(el => el === document.activeElement)
  const current = focused !== -1 ? focused : rows.findIndex(el => el.dataset.mailId === selected.value?.id)
  const move = !event.ctrlKey && !event.metaKey && !event.altKey ? { ArrowDown: 1, ArrowUp: -1, j: 1, k: -1 }[event.key] : undefined
  if (move !== undefined) {
    if (!rows.length) return
    event.preventDefault()
    const next = rows[Math.min(rows.length - 1, Math.max(0, (current === -1 ? (move > 0 ? -1 : rows.length) : current) + move))]
    next?.focus(); next?.scrollIntoView({ block: 'nearest' })
  } else if (event.key === 'c' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const id = rows[current]?.dataset.mailId ?? selected.value?.id
    const mail = mails.value.find(m => m.id === id)
    if (mail && rowCode(mail, now.value)) { event.preventDefault(); void copyRowCode(mail) }
    else if (valid.value && selected.value?.id === id) { event.preventDefault(); void copyCode() }
  } else if (event.key === 'Escape' && selected.value && matchMedia('(max-width: 767px)').matches) { event.preventDefault(); void back() }
}
const wideSidebar = matchMedia('(min-width: 1101px)')
function handleWideSidebar(event) { if (event.matches && drawer.value) drawer.value = false }
function closeDrawerOnClear() { drawer.value = false }
onMounted(() => {
  window.addEventListener('vv-open-mailbox', openRequested)
  window.addEventListener('vv-clear-secrets', closeDrawerOnClear)
  wideSidebar.addEventListener('change', handleWideSidebar)
  void loadMailboxes()
})
onUnmounted(() => {
  unmounted = true
  clearTimeout(copiedTimer)
  window.removeEventListener('vv-open-mailbox', openRequested)
  window.removeEventListener('vv-clear-secrets', closeDrawerOnClear)
  wideSidebar.removeEventListener('change', handleWideSidebar)
})
watch(
  () => `${selectedMailbox.value}:${canPoll()}`,
  () => (canPoll() ? startPolling() : stopPolling())
)
</script>

<template>
  <main id="workspace-main" tabindex="-1" class="mail-workspace"
    :class="{ 'reading-mail': selected, 'sidebar-collapsed': collapsed }" :style="{ '--list-width': listWidth + 'px' }" @keydown="listKey">
    <MailSidebar v-if="!collapsed" v-bind="sidebarProps" collapsible v-on="sidebarEvents" @collapse="setCollapsed(true)" />
    <NDrawer v-model:show="drawer" @after-leave="afterDrawerLeave" placement="left" :width="280" class="mail-navigation-drawer"
      :trap-focus="true" :auto-focus="true" :close-on-esc="true">
      <MailSidebar v-bind="sidebarProps" v-on="sidebarEvents" />
    </NDrawer>
    <section class="mail-list-pane" aria-label="邮件列表">
      <div class="pane-heading">
        <button class="drawer-trigger tool" title="邮箱" @click="drawer = true"><Icon name="sidebar" /><span class="sr-only">邮箱</span></button>
        <button v-if="collapsed" class="sidebar-expand" aria-label="展开邮箱侧栏" title="展开侧栏" @click="setCollapsed(false)">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10"/></svg>
        </button>
        <!-- Graph/IMAP: the title is the folder switch (sidebar picks the mailbox, this picks the folder). -->
        <h2><SelectMenu v-if="['outlook_graph', 'imap'].includes(source) && mailbox" heading label="文件夹" :model-value="folder" :options="FOLDERS" @update:model-value="chooseFolder" /><template v-else>{{ heading }}</template></h2>
        <button v-if="mails.length" class="tool tool-quiet" :aria-pressed="selecting" @click="toggleSelecting"><Icon :name="selecting ? 'x' : 'select'" />{{ selecting ? '退出选择' : '选择' }}</button>
        <button v-if="mailbox" class="tool tool-quiet" :class="{ spinning: loading || isRefreshing }" :disabled="refreshDisabled" @click="refresh"><Icon name="refresh" />{{ refreshLabel }}</button>
      </div>
      <!-- Current mailbox: name, one status line, then its actions in one row, above the search. -->
      <div v-if="mailbox" class="mailbox-card">
        <VendorMark class="mailbox-emblem" :vendor="vendorOfMailbox(mailbox)" :seed="mailbox.address || mailbox.name" :size="44" />
        <div class="mailbox-address" :title="source === 'url' ? mailbox.name : mailbox.address">{{ source === 'url' ? mailbox.name : mailbox.address }}</div>
        <p v-if="health && !mailbox.deleted_at" class="mailbox-status source-health" :class="`tone-${health.tone}`" role="status">
          <span class="health-dot" aria-hidden="true" />{{ health.text }}
          <button v-if="health.action === 'reauth'" class="link-button" @click="openReauth">重新导入凭据</button>
          <button v-else-if="health.action === 'edit_url'" class="link-button" @click="openUrl(mailbox.id)">编辑来源</button>
        </p>
        <p v-else-if="polling !== 'off'" class="mailbox-status poll-state" :class="polling" role="status">
          <span class="poll-dot" aria-hidden="true" />
          <template v-if="polling === 'on'">新邮件自动显示</template>
          <template v-else>已暂停自动刷新 · <button class="link-button" @click="startPolling()">恢复</button></template>
        </p>
        <p v-if="mailbox.deleted_at" class="mailbox-status">连接已删除，保留的历史邮件仍按保留策略处理。</p>
        <p v-if="expiryNotice" class="mailbox-status expiry-notice" :class="{ soon: expiryNotice.soon }" role="status"><span class="health-dot" aria-hidden="true" />{{ expiryNotice.text }}<button class="link-button" @click="manageCurrent('policy')">修改</button></p>
        <p v-if="mailbox.retry_after > now" class="mailbox-status">上游限流，{{ Math.ceil((mailbox.retry_after - now) / 1000) }} 秒后可重试。</p>
        <div v-if="!mailbox.deleted_at" class="tool-row mailbox-actions" role="group" aria-label="当前邮箱">
          <button v-if="source !== 'url'" class="tool" :class="{ done: copied === 'address' }" @click="copyAddress"><Icon :name="copied === 'address' ? 'check' : 'copy'" />{{ copied === 'address' ? '已复制' : '复制地址' }}</button>
          <button v-if="source === 'url'" class="tool" @click="openUrl(mailbox.id)"><Icon name="pencil" />编辑来源</button>
          <button class="tool tool-danger" @click="manageCurrent('clear')"><Icon name="eraser" /><span class="sr-only">清空历史邮件…</span><span aria-hidden="true">清空历史</span></button>
          <button class="tool tool-danger" @click="manageCurrent('delete')"><Icon name="trash" /><span class="sr-only">删除此邮箱…</span><span aria-hidden="true">删除邮箱</span></button>
        </div>
      </div>
      <form v-if="mailbox" class="search-form" role="search" @submit.prevent="loadMails()">
        <label class="sr-only" for="subject-search">筛选主题</label>
        <Icon name="search" />
        <input id="subject-search" v-model="query" type="search" placeholder="筛选邮件主题" @input="searchSoon" />
      </form>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div v-if="selecting" class="bulk-bar" role="toolbar" aria-label="批量操作">
        <button :aria-pressed="allPicked" @click="pickAll">{{ allPicked ? '取消全选' : '全选本页' }}</button>
        <span aria-live="polite">已选 {{ picked.size }} 封</span>
        <button :disabled="!picked.size || markingRead" @click="markPickedRead">{{ markingRead ? '处理中…' : '标为已读' }}</button>
        <button class="danger-action" :disabled="!picked.size" @click="confirmDelete = 'picked'">删除所选</button>
      </div>
      <Transition name="slide"><div v-if="undo" class="undo-bar" role="status">
        <span>{{ undo.count === 1 ? '已删除 1 封邮件' : `已删除 ${undo.count} 封邮件` }}</span>
        <button class="tool" :disabled="undo.busy" @click="undoDelete"><Icon name="undo" />{{ undo.busy ? '恢复中…' : '撤销' }}</button>
        <button class="tool tool-quiet" aria-label="关闭撤销提示" @click="clearUndo"><Icon name="x" :size="14" /></button>
      </div></Transition>
      <div ref="list" class="mail-rows" tabindex="-1" :aria-busy="loading">
        <div class="glide-host"><GlideSlab v-if="!selecting" selector=".mail-row.selected" />
        <TransitionGroup tag="div" name="list" class="mail-row-list">
          <MailRow v-for="(mail, i) in mails" :style="{ '--i': Math.min(i, 9) }" :key="mail.id" :mail="mail" :now="now" :open="shownId === mail.id" :selecting="selecting" :picked="picked.has(mail.id)" :copied="copied === mail.id"
            @open="read(mail)" @pick="range => pick(mail, range)" @copy="copyRowCode(mail)" />
        </TransitionGroup></div>
        <div v-if="!mails.length && !loading" class="empty-list">
          <svg class="empty-glyph" aria-hidden="true" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 6 9 7 9-7"/></svg>
          <h3>{{ emptyState.title }}</h3>
          <p>{{ polling === 'on' ? '正在等待来信，新邮件会自动出现。' : emptyState.hint }}</p>
          <button v-if="selectedMailbox && source === 'domain' && mailbox && !mailbox.deleted_at" @click="copyAddress">复制地址</button>
          <button v-if="selectedMailbox && emptyState.mode === 'reauth'" class="primary" @click="openReauth">{{ emptyState.action }}</button>
          <button v-if="selectedMailbox && emptyState.mode === 'edit_url'" class="primary" @click="openUrl(mailbox.id)">{{ emptyState.action }}</button>
          <button v-if="!selectedMailbox" @click="startFirst">{{ emptyState.action }}</button>
        </div>
        <button v-if="nextCursor" class="load-more" :disabled="loading" @click="loadMails(true)">加载更多</button>
      </div>
      <div class="list-resizer" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整列表宽度"
        :aria-valuemin="LIST_MIN" :aria-valuemax="LIST_MAX" :aria-valuenow="listWidth" :aria-valuetext="`${listWidth} 像素`"
        @keydown="resizeKey" @pointerdown.prevent="resizeStart" />
    </section>
    <MailReader ref="reader" v-model:html-mode="htmlMode" :mail="selected" :mailbox="mailbox" :source="source" :now="now" :reading="reading" :valid="valid" :copied="copied === 'reader'" :copying="copying" :remote-allowed="remoteAllowed" :action-busy="actionBusy"
      @back="back" @unread="markUnread" @delete="confirmDelete = selected.id" @copy="copyCode" @rule="ruleFromMail" @reextract="reextract" @fetch-original="fetchOriginal" @raw-fetched="id => selected?.id === id && read(selected, true)" @ask-remote="showRemoteConfirm = true" @block-remote="remoteAllowed = false">
      <HatchScene :satellites="satellites" :unread="unreadTotal" :beat="beat" :arrivals="arrivals" :caption="unreadTotal ? `${unreadTotal} 封未读` : '全部已读'" controls @select="chooseMailbox" @standby="emit('standby')"><b class="hub-clock">{{ hhmm(wallClock) }}</b></HatchScene>
    </MailReader>
    <MailboxPolicy v-model:show="showPolicy" :mailboxes="policyTargets" :initial-view="policyView" @updated="policyUpdated" />
    <CredentialExport v-model:show="showExport" :source="source" :mailboxes="exportTargets" />
    <AppDialog :show="Boolean(confirmDelete)" :title="confirmDelete === 'picked' ? `删除所选的 ${picked.size} 封本地邮件？` : '删除这封本地邮件？'" size="s" :mask-closable="!deletingMail" :close-on-esc="!deletingMail" @update:show="value => !value && !deletingMail && (confirmDelete = null)"><p>会删除本地保存的正文、原文、附件和提取记录；外部邮箱中的上游邮件不受影响。</p><p class="muted">删除后列表上方会出现“撤销”，约一分钟内可以恢复；之后即使再次同步或重新投递，也不会恢复。</p><div class="form-actions"><button :disabled="deletingMail" @click="confirmDelete = null">取消</button><button class="primary" :disabled="deletingMail" @click="deleteConfirmed">{{ deletingMail ? '删除中…' : '确认删除' }}</button></div></AppDialog>
    <AppDialog v-model:show="showRemoteConfirm" title="加载本封邮件的外部资源？" size="s"><p>外部图片和 CSS 背景资源可能向发送者透露你的 IP、设备信息及阅读时间。授权仅限当前邮件，切换邮件后恢复阻止。</p><p class="muted">只允许 HTTPS 图片资源；外部字体与样式表始终禁止。验证链接仍需你显式点击。</p><div class="form-actions"><button @click="showRemoteConfirm = false">取消</button><button class="primary" @click="remoteAllowed = true; showRemoteConfirm = false">允许本封邮件加载</button></div></AppDialog>
    <AppDialog :show="showCreate" title="创建域名邮箱" size="s" :mask-closable="!creating" :close-on-esc="!creating" @update:show="value => !value && !creating && (showCreate = false)">
      <form @submit.prevent="createMailbox"><label>邮箱前缀<input v-model="prefix" placeholder="留空以随机生成" autocomplete="off" /></label><label>域名<select v-model="domain" required><option v-for="d in domains" :key="d">{{ d }}</option></select></label><label>地址过期时间<input v-model="createExpiry" type="datetime-local" /><small>可选，按本地时区输入；留空表示不过期。</small></label><ExpiryPresets @pick="value => (createExpiry = value)" /><p class="muted">仅接受已配置 Email Routing 的域名。</p><button class="primary" :disabled="creating">{{ creating ? '创建中…' : '创建邮箱' }}</button></form>
    </AppDialog>
    <AccountImport :source="source" :reauth="reauthFor" v-model:show="showImport" @update:show="value => !value && (reauthFor = '')" @imported="loadMailboxes" @done="handleSavedMailboxes" />
    <UrlSourceDialog v-model:show="showUrl" :mailbox-id="editingUrl" @saved="handleSavedMailboxes" />
  </main>
</template>
