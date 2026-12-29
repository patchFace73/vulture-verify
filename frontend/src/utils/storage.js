// Safe localStorage / sessionStorage wrappers: privacy or sandboxed browsers
// can throw SecurityError or QuotaExceededError, which must never crash the UI.
const sessionFallback = new Map()

export function readStorage(key, fallback = null) {
  try {
    const value = localStorage.getItem(key)
    return value === null ? fallback : value
  } catch {
    return fallback
  }
}

export function writeStorage(key, value) {
  try {
    localStorage.setItem(key, String(value))
    return true
  } catch {
    return false
  }
}

export function readSessionStorage(key, fallback = null) {
  try {
    const value = sessionStorage.getItem(key)
    return value === null ? (sessionFallback.has(key) ? sessionFallback.get(key) : fallback) : value
  } catch {
    return sessionFallback.has(key) ? sessionFallback.get(key) : fallback
  }
}

export function writeSessionStorage(key, value) {
  const str = String(value)
  try {
    sessionStorage.setItem(key, str)
    sessionFallback.delete(key)
    return true
  } catch {
    sessionFallback.set(key, str)
    return false
  }
}

export function removeSessionStorage(key) {
  sessionFallback.delete(key)
  try { sessionStorage.removeItem(key) } catch { /* ignore */ }
}
