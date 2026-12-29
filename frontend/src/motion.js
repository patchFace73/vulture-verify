import { ref } from 'vue'
import { readStorage, writeStorage } from './utils/storage'
// Shared motion state: the system preference, and the owner's own pause for the
// ambient scene (WCAG 2.2.2: moving content needs a way to stop it).
const query = matchMedia('(prefers-reduced-motion: reduce)')
export const reducedMotion = ref(query.matches)
// `reducedMotion` follows by an event, one frame late; decisions made in a timer ask the browser.
export const prefersReducedMotion = () => query.matches
query.addEventListener('change', event => { reducedMotion.value = event.matches })
export const motionPaused = ref(readStorage('vv-motion') === 'paused')
export function setMotionPaused(paused) {
  motionPaused.value = paused
  writeStorage('vv-motion', paused ? 'paused' : 'on')
}
