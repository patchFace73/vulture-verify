import { onMounted, onUnmounted, ref } from 'vue'
// Wall clock for the scene headline; ticks on the minute, not every second.
export function useClock() {
  const now = ref(new Date())
  let timer
  const tick = () => { now.value = new Date(); timer = setTimeout(tick, 60_050 - (Date.now() % 60_000)) }
  onMounted(tick)
  onUnmounted(() => clearTimeout(timer))
  return now
}
export const hhmm = date => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
