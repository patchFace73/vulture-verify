import { onMounted, onUnmounted } from 'vue'

// Unified client-side secret lifecycle: tracks a monotonic epoch that bumps on
// `vv-clear-secrets` (logout / 401 expiry / idle standby) and component unmount,
// and revokes downloaded / inline Blob URLs after TTL or immediately on clear.
export function useSecretScope(onClear) {
  let epoch = 0
  const blobTimers = new Map()

  function revokeUrl(url) {
    const timer = blobTimers.get(url)
    if (timer !== undefined) {
      clearTimeout(timer)
      blobTimers.delete(url)
    }
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }

  function revokeAll() {
    for (const url of [...blobTimers.keys()]) revokeUrl(url)
  }

  function clear() {
    epoch++
    revokeAll()
    onClear?.()
  }

  function trackObjectUrl(url, ttlMs = 0) {
    const old = blobTimers.get(url)
    if (old !== undefined) clearTimeout(old)
    const timer = ttlMs > 0 ? setTimeout(() => revokeUrl(url), ttlMs) : null
    blobTimers.set(url, timer)
    return url
  }

  function downloadBlob(blob, filename, ttlMs = 60_000) {
    const url = trackObjectUrl(URL.createObjectURL(blob), ttlMs)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    return url
  }

  onMounted(() => window.addEventListener('vv-clear-secrets', clear))
  onUnmounted(() => {
    window.removeEventListener('vv-clear-secrets', clear)
    clear()
  })

  return {
    epoch: () => epoch,
    isCurrent: captured => captured === epoch,
    trackObjectUrl,
    revokeUrl,
    revokeAll,
    downloadBlob,
    clear
  }
}
