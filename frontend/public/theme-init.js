// Applied before rendering to avoid a theme flash; contains no credentials.
try {
  const stored = localStorage.getItem('vv-theme')
  const preference = stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system'
  document.documentElement.dataset.theme = preference === 'dark' || (preference === 'system' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light'
} catch { document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' }
// Same for the title style (src/preferences.js): the login card must not jump.
try { const titles = localStorage.getItem('vv-titles'); if (titles && ['text', 'upright'].includes(titles)) document.documentElement.dataset.titles = titles } catch { /* default */ }
// Recover at most once per minute when a fresh deployment replaces hashed entry
// or async chunks under an open tab (aligned with upstream #1352).
;(() => {
  let edited = false
  window.addEventListener('input', () => { edited = true }, { once: true })
  const retry = () => {
    if (edited || navigator.onLine === false) return false
    try {
      const key = 'vv-preload-reload-at'
      const last = Number(sessionStorage.getItem(key) || 0)
      if (Date.now() - last <= 60_000) return false
      sessionStorage.setItem(key, String(Date.now()))
      location.reload()
      return true
    } catch { return false }
  }
  window.addEventListener('error', event => {
    const target = event.target
    if (target instanceof HTMLScriptElement && target.type === 'module' && target.src) {
      try { if (new URL(target.src).origin === location.origin) retry() } catch { /* ignore */ }
    }
  }, true)
  window.addEventListener('vite:preloadError', event => {
    if (retry()) event.preventDefault()
  })
})()
