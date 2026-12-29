import { onMounted, onUnmounted, ref } from 'vue'

// Server-offset 1-second clock that only ticks while the tab is visible and
// `isActive()` returns true. Shared by MailWorkspace and OtpView.
/**
 * @param {{ isActive: () => boolean; onTick?: () => void; onVisible?: () => void; onHidden?: () => void }} options
 */
export function useServerClock({ isActive, onTick, onVisible, onHidden }) {
  const now = ref(Date.now())
  let offset = 0, timer

  function updateNow() {
    now.value = Date.now() + offset
  }
  function syncServerTime(iso) {
    if (!iso) return
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) {
      offset = parsed - Date.now()
      updateNow()
    }
  }
  function stopTimer() {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }
  function startTimer() {
    if (timer || document.visibilityState === 'hidden' || !isActive()) return
    timer = setInterval(() => {
      updateNow()
      onTick?.()
      syncTimer()
    }, 1000)
  }
  function syncTimer() {
    if (document.visibilityState === 'hidden' || !isActive()) stopTimer()
    else startTimer()
  }
  function handleVisibility() {
    if (document.visibilityState === 'hidden') {
      stopTimer()
      onHidden?.()
    } else {
      updateNow()
      onVisible?.()
      syncTimer()
    }
  }
  onMounted(() => document.addEventListener('visibilitychange', handleVisibility))
  onUnmounted(() => {
    stopTimer()
    document.removeEventListener('visibilitychange', handleVisibility)
  })
  return { now, updateNow, syncServerTime, syncTimer, stopTimer }
}
