<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { api } from '../api'
import { hhmm, useClock } from '../composables/useClock'
import { autoStandby, setAutoStandby } from '../composables/useIdle'
import BrandMark from './BrandMark.vue'
import HatchScene from './HatchScene.vue'
import MessengerMark from './MessengerMark.vue'
import { vendorOfMailbox } from '../utils/vendors'
// Full-screen resting state: clock, unread total and the mailboxes on the hatch.
// Shows no subject, sender or code. It covers the page, it does not lock it.
// The rings can be turned by hand; a click or any key returns.
const emit = defineEmits(['wake', 'open', 'ready'])
const REFRESH_MS = 60_000, REFRESH_FOR_MS = 15 * 60_000 // same limit as the inbox watcher
const clock = useClock()
/** @type {import('vue').Ref<any[]>} */
const boxes = ref([])
const arrivals = ref(0)
/** @type {import('vue').Ref<HTMLElement | null>} */
const root = ref(null)
const opened = Date.now()
const live = computed(() => boxes.value.filter(b => !b.deleted_at && b.enabled))
const unread = computed(() => live.value.reduce((sum, b) => sum + (b.unread || 0), 0))
const satellites = computed(() => [...live.value].sort((a, b) => (b.unread || 0) - (a.unread || 0) || (b.last_received_at ?? 0) - (a.last_received_at ?? 0)).map(b => ({ id: b.id, vendor: vendorOfMailbox(b), seed: b.address || b.name, label: b.source === 'url' ? b.name : b.address, unread: b.unread })))
const today = computed(() => clock.value.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }))
let timer
async function load() {
  if (document.visibilityState === 'hidden') return
  try {
    const before = unread.value, first = !boxes.value.length
    boxes.value = (await api('/api/v1/mailboxes')).items
    if (!first && unread.value > before) { arrivals.value++; emit('wake') }
  } catch { /* Ambient information only; the page itself reports errors. */ }
}
// The waking key must not also act on the page underneath. Tab does not wake:
// it is how the keyboard reaches the two buttons.
function key(event) {
  if (event.key === 'Tab') {
    const focusables = [...(root.value?.querySelectorAll('button:not(:disabled), [tabindex]:not([tabindex="-1"])') || [])].map(el => /** @type {HTMLElement} */ (el))
    if (!focusables.length) return
    const first = focusables[0], last = focusables[focusables.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === root.value)) {
      event.preventDefault(); last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus()
    }
    return
  }
  if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return
  if (event.target.closest?.('.standby-bar') && ['Enter', ' '].includes(event.key)) return
  event.preventDefault(); event.stopPropagation(); emit('wake')
}
function onBarClick(event) {
  if (event.target.closest?.('button, .standby-actions')) return
  emit('wake')
}
onMounted(async () => {
  document.addEventListener('keydown', key, true)
  emit('ready')
  void load(); timer = setInterval(() => { if (Date.now() - opened < REFRESH_FOR_MS) void load(); else clearInterval(timer) }, REFRESH_MS)
  await nextTick(); root.value?.focus({ preventScroll: true })
})
onUnmounted(() => { clearInterval(timer); document.removeEventListener('keydown', key, true) })
const open = id => { const box = boxes.value.find(b => b.id === id); if (box) emit('open', box) }
</script>
<template>
  <section ref="root" class="standby" role="dialog" aria-modal="true" aria-label="待机画面" tabindex="-1">
    <HatchScene variant="standby" :satellites="satellites" :unread="unread" :arrivals="arrivals" @tap="emit('wake')" @select="open"><BrandMark class="hub-mark" /></HatchScene>
    <time class="standby-clock" aria-hidden="true">{{ hhmm(clock) }}</time>
    <div class="standby-bar" @click="onBarClick">
      <MessengerMark :size="52" /><strong>{{ today }}</strong>
      <span>{{ unread ? `${unread} 封未读` : '没有未读邮件' }}</span>
      <span>{{ live.length }} 个邮箱</span>
      <span class="standby-actions"><button class="tool" @click="setAutoStandby(!autoStandby)">{{ autoStandby ? '不再自动进入' : '闲置 5 分钟后自动进入' }}</button><button class="tool primary" @click="emit('wake')">返回</button></span>
    </div>
  </section>
</template>
