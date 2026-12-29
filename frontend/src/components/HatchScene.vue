<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { createHatch, HUB, SATELLITE_RADIUS } from '../scene/hatch'
import { isDark } from '../theme'
import { motionPaused, reducedMotion, setMotionPaused } from '../motion'
import VendorMark from './VendorMark.vue'
import Icon from './Icon.vue'
// The standing image (scene/hatch.js) as a component; the default slot sits in
// the hub. It shows state rather than decoration: `unread` knocks that many
// rings out of line, so an unbroken stripe means everything is read. `beat` and
// `arrivals` are counters: a change fires the latches (a real mail check) or
// throws every ring once round (new mail). `locked` scrambles it for the login.
const props = defineProps({ variant: { type: String, default: 'pane' }, satellites: { type: Array, default: () => [] }, unread: { type: Number, default: 0 }, beat: { type: Number, default: 0 }, arrivals: { type: Number, default: 0 }, caption: { type: String, default: '' }, locked: Boolean, controls: Boolean })
const emit = defineEmits(['select', 'standby', 'tap', 'opened'])
const SCRAMBLED = [1.9, -0.9, 0.7, -2.2, 0.42], NUDGED = [-0.52, 0.79, -0.6, 0.7, -0.44]
const COMPACT = 900, MAX_SATELLITES = 12, TAP_DISTANCE = 6, ALIGN_MS = 430, UNLATCH_MS = 120, HOLE_MS = 460
const LAYOUTS = {
  pane: (w, h) => ({ x: w * 0.47, y: h * 0.52, r: Math.min(w * 0.4, h * 0.42), field: w * 0.9 }),
  standby: (w, h) => (w > h ? { x: w * 0.31, y: h * 0.5, r: Math.min(w * 0.27, h * 0.44), field: w * 0.62 } : { x: w * 0.5, y: h * 0.36, r: Math.min(w * 0.42, h * 0.3) }),
  // On a phone the form covers the lower part of the screen.
  login: (w, h) => (w >= COMPACT ? { x: w * 0.315, y: h * 0.5, r: Math.min(w * 0.285, h * 0.465), field: w * 0.62 } : { x: w * 0.5, y: h * 0.2, r: Math.min(w * 0.4, h * 0.175), field: w * 0.86 }),
  masthead: (w, h) => ({ x: w * 0.56, y: h * 0.6, r: Math.min(h * 0.86, w * 0.42), field: w * 0.3 })
}
/** @type {import('vue').Ref<HTMLCanvasElement | null>} */
const canvas = ref(null)
/** @type {import('vue').Ref<HTMLElement | null>} */
const root = ref(null)
const place = ref({ x: 0, y: 0, scale: 0, satelliteTurn: 0 }), cursor = ref('default')
let hatch, observer, visible = true, press = null, timers = [], hole = 0
const shown = computed(() => props.satellites.slice(0, MAX_SATELLITES))
const still = () => motionPaused.value || reducedMotion.value
// The stylesheet owns the colours; the canvas reads them from there.
function palette() {
  const css = getComputedStyle(document.documentElement), c = name => css.getPropertyValue(`--${name}`).trim(), hull = c('surface'), ink = c('text')
  return { hull, ink, seam: c('seam'), shadow: c('hatch-shadow'), bands: [1, 2, 3, 4].map(i => c(`s${i}`)), rings: [hull, c('ring'), ink, hull, c('ring-soft')] }
}
const offsets = () => (props.locked ? SCRAMBLED : NUDGED.map((a, i) => (NUDGED.length - i <= props.unread ? a : 0)))
/** @type {import('vue').ComputedRef<Array<Record<string, any>>>} */
const orbit = computed(() => shown.value.map((s, i) => {
  const item = /** @type {Record<string, any>} */ (s)
  const a = (i / shown.value.length) * Math.PI * 2 - Math.PI / 2 + place.value.satelliteTurn, r = SATELLITE_RADIUS * place.value.scale
  return { ...item, x: place.value.x + Math.cos(a) * r, y: place.value.y + Math.sin(a) * r }
}))
const hub = computed(() => { const d = 2 * HUB * place.value.scale; return { left: `${place.value.x - d / 2}px`, top: `${place.value.y - d / 2}px`, width: `${d}px`, height: `${d}px`, '--hub': `${d}px` } })
function sync() {
  document.documentElement.dataset.motion = motionPaused.value ? 'paused' : 'normal'
  if (!hatch) return
  if (visible && document.visibilityState === 'visible' && !still()) hatch.start()
  else hatch.stop()
}
const local = event => { const box = /** @type {HTMLCanvasElement} */ (canvas.value).getBoundingClientRect(), x = event.clientX - box.left, y = event.clientY - box.top; return { x, y, angle: Math.atan2(y - place.value.y, x - place.value.x), time: event.timeStamp } }
function down(event) {
  if (event.button || !hatch) return
  const p = local(event)
  const ring = hatch.ringAt(p.x, p.y)
  // Record light tap coordinates even outside the rings so clicking anywhere on
  // the standby screen (clock, hub, blank hull) still wakes on pointerup.
  press = { ...p, startX: p.x, startY: p.y, ring }
  if (ring < 0) return
  canvas.value?.setPointerCapture(event.pointerId); hatch.grab(press.ring); cursor.value = 'grabbing'
}
function move(event) {
  if (!hatch) return
  const p = local(event)
  if (!press) { cursor.value = hatch.ringAt(p.x, p.y) < 0 ? 'default' : 'grab'; return }
  if (press.ring < 0) return
  let turned = p.angle - press.angle; turned -= Math.round(turned / (Math.PI * 2)) * Math.PI * 2
  hatch.drag(turned, (p.time - press.time) / 1000); press.angle = p.angle; press.time = p.time
}
function up(event) {
  if (!press) return
  const p = local(event), tap = Math.hypot(p.x - press.startX, p.y - press.startY) < TAP_DISTANCE
  const wasRing = press.ring >= 0
  press = null
  if (wasRing) { hatch?.release(); cursor.value = 'grab' }
  if (tap) { hatch?.pulse(); emit('tap') }
}
// Login accepted: the stripe lines up, the latches fire, and a hole opens from
// the hub onto the page that is already in place behind. Input never waits.
const later = (run, ms) => timers.push(setTimeout(run, ms))
function open() {
  if (still() || !hatch) { emit('opened'); return }
  hatch.set([0, 0, 0, 0, 0]); later(() => hatch?.unlatch(true), ALIGN_MS)
  later(() => {
    const started = performance.now(), reach = Math.hypot(innerWidth, innerHeight), from = HUB * place.value.scale
    const widen = now => {
      const t = Math.min(1, (now - started) / HOLE_MS), r = from + (reach - from) * t * t * t, at = `${place.value.x}px ${place.value.y}px`
      if (root.value) root.value.style.maskImage = `radial-gradient(circle at ${at}, transparent ${r}px, #000 ${r + 1}px)`
      if (t < 1) hole = requestAnimationFrame(widen); else emit('opened')
    }
    hole = requestAnimationFrame(widen)
  }, ALIGN_MS + UNLATCH_MS)
}
defineExpose({ open, notch: () => hatch?.notch(), knock: () => hatch?.knock() })
watch(isDark, async () => { await nextTick(); hatch?.setPalette(palette()) })
watch([() => props.unread, () => props.locked], () => hatch?.set(offsets()))
watch(() => props.beat, () => hatch?.pulse())
watch(() => props.arrivals, () => { hatch?.set(offsets(), { spin: 1 }); hatch?.pulse() })
watch([motionPaused, reducedMotion], sync)
onMounted(() => {
  if (!canvas.value || !root.value) return
  hatch = createHatch(canvas.value, { palette: palette(), layout: LAYOUTS[props.variant], onFrame: state => { place.value = { x: state.x, y: state.y, scale: state.scale, satelliteTurn: state.satelliteTurn } } })
  hatch.resize()
  // Arrives scrambled and turns into its real state.
  if (still()) hatch.set(offsets()); else hatch.set(offsets(), { at: props.locked ? [0, 0, 0, 0, 0] : SCRAMBLED })
  const sizes = new ResizeObserver(() => hatch?.resize()); sizes.observe(root.value)
  const views = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync() }); views.observe(root.value)
  observer = { disconnect: () => { sizes.disconnect(); views.disconnect() } }
  document.addEventListener('visibilitychange', sync); sync()
  document.fonts?.ready.then(() => hatch?.setPalette(palette())) // the scale's numerals use the site font
})
onUnmounted(() => { timers.forEach(clearTimeout); cancelAnimationFrame(hole); hatch?.stop(); hatch = undefined; observer?.disconnect(); document.removeEventListener('visibilitychange', sync) })
</script>
<template>
  <div ref="root" class="hatch" :class="`hatch-${variant}`">
    <canvas ref="canvas" aria-hidden="true" :style="{ cursor }" @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up" @lostpointercapture="up" />
    <div class="hatch-hub" aria-hidden="true" :style="hub"><slot /></div>
    <!-- Pointer shortcut only: the same mailboxes are real buttons in the sidebar. -->
    <div v-if="shown.length" class="hatch-satellites" aria-hidden="true"><div v-for="s in orbit" :key="s.id" class="satellite" :class="{ unread: s.unread }" :style="{ transform: `translate(${s.x}px, ${s.y}px)` }" @click.stop="emit('select', s.id)">
      <VendorMark :vendor="s.vendor" :seed="s.seed" :size="26" /><span class="satellite-label">{{ s.label }}<b v-if="s.unread">{{ s.unread }}</b></span>
    </div></div>
    <p v-if="caption" class="plate hatch-caption">{{ caption }}</p>
    <div v-if="controls" class="hatch-controls">
      <button v-if="!reducedMotion" class="tool" :aria-label="motionPaused ? '播放画面动画' : '暂停画面动画'" :title="motionPaused ? '播放' : '暂停'" @click="setMotionPaused(!motionPaused)"><Icon :name="motionPaused ? 'play' : 'pause'" /></button>
      <button class="tool" aria-label="进入待机画面" title="待机画面" @click="emit('standby')"><Icon name="expand" /></button>
    </div>
  </div>
</template>
