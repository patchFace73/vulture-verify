import { onMounted, onUnmounted, ref } from 'vue'
// Domain mail is pushed by Email Routing, so watching it costs no upstream call:
// every 5 s while visible, ask /latest (index seeks only) and reload the list
// only when the newest message changed. Pause after 15 min without activity.
// Graph/IMAP/URL stay manual: each check there would call the upstream.
const POLL_MS = 5000, IDLE_MS = 15 * 60 * 1000, ACTIVITY = ['pointerdown', 'keydown', 'wheel', 'touchstart']
/**
 * @param {{ canPoll: () => boolean; check: (signal: AbortSignal) => Promise<void> | void; onStart?: () => void; onResume?: () => void }} options
 */
export function useMailWatch({ canPoll, check, onStart, onResume }) {
  const polling = ref('off')
  let timer, running = false, watchEpoch = 0, lastActivity = Date.now()
  /** @type {AbortController | null} */
  let controller = null
  function stopPolling(state = 'off') {
    watchEpoch++
    clearInterval(timer); timer = undefined
    controller?.abort(); controller = null
    running = false
    polling.value = state
  }
  async function tick() {
    if (running || !canPoll() || document.visibilityState === 'hidden') return
    if (Date.now() - lastActivity > IDLE_MS) return stopPolling('paused')
    const epoch = watchEpoch
    const ac = new AbortController()
    controller = ac
    running = true
    try { await check(ac.signal) } finally {
      if (epoch === watchEpoch) { running = false; if (controller === ac) controller = null }
    }
  }
  function startPolling({ resume = false } = {}) {
    stopPolling()
    if (!canPoll() || document.visibilityState === 'hidden') return
    lastActivity = Date.now(); polling.value = 'on'
    if (resume) {
      onResume?.()
      void tick()
    } else {
      onStart?.()
    }
    // First scheduled check one interval later, after the list for this mailbox has loaded.
    timer = setInterval(tick, POLL_MS)
  }
  function noteActivity() { lastActivity = Date.now(); if (polling.value === 'paused') startPolling({ resume: true }) }
  onMounted(() => { for (const type of ACTIVITY) window.addEventListener(type, noteActivity, { passive: true }) })
  onUnmounted(() => { stopPolling(); for (const type of ACTIVITY) window.removeEventListener(type, noteActivity) })
  return { polling, startPolling, stopPolling }
}
