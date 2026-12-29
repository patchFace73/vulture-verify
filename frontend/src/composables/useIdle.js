import { onMounted, onUnmounted, ref } from 'vue'
import { prefersReducedMotion } from '../motion'
import { readStorage, writeStorage } from '../utils/storage'
// Standby appears after five quiet minutes: long enough not to cut into
// reading, and it takes open mail off the screen when the owner walks away.
// Never on its own for people who asked for reduced motion.
const IDLE_MS = 5 * 60_000, CHECK_MS = 10_000, EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll']
export const autoStandby = ref(readStorage('vv-standby') !== 'off')
export function setAutoStandby(on) { autoStandby.value = on; writeStorage('vv-standby', on ? 'on' : 'off') }
export function useIdle(onIdle) {
  let last = Date.now(), timer
  const note = () => { last = Date.now() }
  onMounted(() => {
    for (const type of EVENTS) window.addEventListener(type, note, { passive: true, capture: true })
    timer = setInterval(() => { if (autoStandby.value && !prefersReducedMotion() && document.visibilityState === 'visible' && Date.now() - last > IDLE_MS) { note(); onIdle() } }, CHECK_MS)
  })
  onUnmounted(() => { clearInterval(timer); for (const type of EVENTS) window.removeEventListener(type, note, { capture: true }) })
}
