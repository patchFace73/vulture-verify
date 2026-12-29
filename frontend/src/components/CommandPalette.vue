<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue'
import { NModal, useMessage } from 'naive-ui'
import { api } from '../api'
import { PAGES, pageOfSource, requestMailbox } from '../navigation'
import { motionPaused, setMotionPaused } from '../motion'
import { writeClipboard } from '../utils/clipboard'
import VendorMark from './VendorMark.vue'
import { vendorOfMailbox, vendorOfName } from '../utils/vendors'
import GlideSlab from './GlideSlab.vue'
import Icon from './Icon.vue'
// Ctrl / ⌘ + K. Every page, mailbox and 2FA entry in one list: type a few
// letters, Enter opens the mailbox or copies the TOTP code.
const props = defineProps({ show: Boolean })
const emit = defineEmits(['update:show', 'navigate', 'theme', 'standby', 'logout'])
const LIMIT = 40, CACHE_TTL_MS = 30_000, notice = useMessage(), id = useId()
const query = ref(''), active = ref(0)
/** @type {import('vue').Ref<any[]>} */
const boxes = ref([])
/** @type {import('vue').Ref<any[]>} */
const entries = ref([])
const error = ref(''), busy = ref(false), loading = ref(false)
/** @type {import('vue').Ref<HTMLElement | null>} */
const list = ref(null)
let fetchedAt = 0, suppressHoverUntil = 0, cacheEpoch = 0
const close = () => emit('update:show', false)
const go = key => { emit('navigate', key); close() }
function openMailbox(box) { emit('navigate', pageOfSource(box.source).key); requestMailbox(box); close() }
async function copyOtp(entry) {
  if (entry.kind === 'hotp') { go('otp'); notice.info('HOTP 需要在 2FA 页手动生成下一码'); return }
  const epoch = cacheEpoch
  busy.value = true; error.value = ''
  try {
    const code = api(`/api/v1/otp/${entry.id}`).then(result => {
      if (epoch !== cacheEpoch) throw new Error('cancelled')
      return result.code
    })
    const copied = await writeClipboard(code)
    await code // a failed request must surface as itself, not as a clipboard error
    if (epoch !== cacheEpoch) return
    if (!copied) { error.value = '复制失败，请到 2FA 页手动复制'; return }
    notice.success(`已复制 ${entry.issuer || entry.name} 的动态码`); close()
  } catch (e) { if (epoch === cacheEpoch && props.show) error.value = e.message } finally { busy.value = false }
}
const label = b => (b.source === 'url' ? b.name : b.address)
/** @type {import('vue').ComputedRef<Array<Record<string, any>>>} */
const rawItems = computed(() => [
  ...entries.value.map(e => ({
    key: `otp-${e.id}`, group: '2FA', label: e.issuer || e.name, hint: e.issuer ? e.name : '',
    search: `${e.issuer} ${e.name} ${e.notes} 2fa otp`.toLowerCase(),
    seed: e.issuer || e.name, vendorOf: () => vendorOfName(e.issuer || e.name),
    action: e.kind === 'totp' ? '复制动态码' : '打开', run: () => copyOtp(e)
  })),
  ...boxes.value.map(b => {
    const sourceName = pageOfSource(b.source).name
    return {
      key: `box-${b.id}`, group: '邮箱', label: label(b), hint: b.unread ? `${b.unread} 封未读` : '',
      search: `${b.address} ${b.name} ${sourceName} ${b.source}`.toLowerCase(),
      seed: b.address || b.name, vendorOf: () => vendorOfMailbox(b),
      action: sourceName, run: () => openMailbox(b)
    }
  }),
  ...PAGES.map(p => ({ key: `page-${p.key}`, group: '页面', label: p.name, hint: '', search: `${p.name} ${p.key} ${p.number}`.toLowerCase(), number: p.number, action: '前往', run: () => go(p.key) })),
  { key: 'theme', group: '操作', label: '切换浅色 / 深色', search: '主题 theme dark light 切换浅色深色', icon: 'sliders', run: () => { emit('theme'); close() } },
  { key: 'standby', group: '操作', label: '进入待机画面', search: '待机 屏保 standby 进入待机画面', icon: 'expand', run: () => { close(); emit('standby') } },
  { key: 'motion', group: '操作', label: motionPaused.value ? '播放画面动画' : '暂停画面动画', search: '动画 motion 暂停播放画面动画', icon: motionPaused.value ? 'play' : 'pause', run: () => { setMotionPaused(!motionPaused.value); close() } },
  { key: 'logout', group: '操作', label: '退出登录', search: 'logout 退出登录', icon: 'x', run: () => { close(); emit('logout') } }
])
// Empty query: pages and actions first (a menu); typing: things first (a search).
// Filter and slice to LIMIT before resolving vendor icons for O(LIMIT) render cost.
const matched = computed(() => {
  const words = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) {
    const order = ['页面', '操作', '邮箱', '2FA']
    return [...rawItems.value].sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group))
  }
  return rawItems.value.filter(item => words.every(word => item.search.includes(word)))
})
const results = computed(() => matched.value.slice(0, LIMIT).map(item => (item.vendorOf ? { ...item, vendor: item.vendorOf() } : item)))
const truncated = computed(() => matched.value.length > LIMIT)
watch(query, () => { active.value = 0; error.value = '' })
async function refreshData() {
  if (Date.now() - fetchedAt < CACHE_TTL_MS && (boxes.value.length || entries.value.length)) return
  const epoch = cacheEpoch
  loading.value = true
  try {
    const [mail, otp] = await Promise.allSettled([api('/api/v1/mailboxes'), api('/api/v1/otp/entries')])
    if (epoch !== cacheEpoch) return
    if (mail.status === 'fulfilled') boxes.value = mail.value.items
    if (otp.status === 'fulfilled') entries.value = otp.value.items
    if (mail.status === 'fulfilled' && otp.status === 'fulfilled') fetchedAt = Date.now()
    if (active.value >= results.value.length) active.value = Math.max(0, results.value.length - 1)
    const failed = [mail, otp].find(r => r.status === 'rejected')
    if (failed) error.value = failed.reason.message
  } finally {
    if (epoch === cacheEpoch) loading.value = false
  }
}
function clearCache() { cacheEpoch++; boxes.value = []; entries.value = []; fetchedAt = 0 }
watch(() => props.show, open => {
  if (!open) return
  query.value = ''; active.value = 0; error.value = ''
  void refreshData()
}, { immediate: true })
function hover(i) { if (Date.now() >= suppressHoverUntil) active.value = i }
function key(event) {
  if (event.isComposing || event.keyCode === 229) return
  const n = results.value.length, move = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (move && n) {
    event.preventDefault()
    suppressHoverUntil = Date.now() + 180
    active.value = (active.value + move + n) % n
    nextTick(() => list.value?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }))
  } else if (event.key === 'Enter') { event.preventDefault(); if (!busy.value) results.value[active.value]?.run() }
}
onMounted(() => { window.addEventListener('vv-clear-secrets', clearCache); window.addEventListener('vv-palette-invalidate', clearCache) })
onUnmounted(() => { window.removeEventListener('vv-clear-secrets', clearCache); window.removeEventListener('vv-palette-invalidate', clearCache) })
</script>
<template>
  <NModal :show="show" :trap-focus="true" :auto-focus="true" :close-on-esc="true" @update:show="emit('update:show', $event)">
    <div class="palette cut" role="dialog" aria-modal="true" aria-label="快速操作" tabindex="-1" @keydown="key">
      <label class="palette-input"><Icon name="search" :size="22" /><span class="sr-only">搜索邮箱、2FA、页面和操作</span>
        <input v-model="query" type="text" role="combobox" aria-expanded="true" :aria-controls="`${id}-list`" :aria-activedescendant="results[active] ? `${id}-${results[active].key}` : undefined" autocomplete="off" spellcheck="false" placeholder="搜邮箱、2FA、页面…" /><kbd>Esc</kbd></label>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="loading && !boxes.length && !entries.length" class="palette-empty" role="status">正在加载…</p>
      <div class="palette-scroll" :tabindex="results.length ? 0 : undefined" role="region" aria-label="快速操作结果"><GlideSlab selector="[aria-selected=true]" /><ul :id="`${id}-list`" ref="list" class="palette-list" role="listbox" aria-label="结果">
        <li v-for="(item, i) in results" :id="`${id}-${item.key}`" :key="item.key" :style="{ '--i': Math.min(i, 10) }" role="option" :aria-selected="i === active" @mousemove="hover(i)" @click="!busy && item.run()">
          <VendorMark v-if="item.seed" :vendor="item.vendor" :seed="item.seed" :size="26" /><b v-else-if="item.number" class="palette-number">{{ item.number }}</b><span v-else class="palette-icon"><Icon :name="item.icon" /></span>
          <span class="palette-label">{{ item.label }}<small v-if="item.hint">{{ item.hint }}</small></span><span class="palette-action">{{ item.action || item.group }}</span>
        </li>
      </ul></div>
      <p v-if="truncated" class="palette-keys">仅显示前 {{ LIMIT }} 条（共 {{ matched.length }} 条），继续输入以筛选范围</p>
      <p v-if="!results.length && !loading" class="palette-empty">没有匹配“{{ query }}”的邮箱、2FA 或页面。</p>
      <p class="palette-keys" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>Enter</kbd> 执行；2FA 条目会直接复制动态码</p>
    </div>
  </NModal>
</template>
