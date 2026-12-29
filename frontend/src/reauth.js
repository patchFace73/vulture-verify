import { reactive } from 'vue'
import { api } from './api'

// Sensitive actions run first; only when the server answers reauth_required
// (not verified in the last 5 minutes; login does not count) does the shared
// dialog ask, then the action is retried once. One dialog for the whole app.
export const reauthState = reactive({ show: false, totp: false, busy: false, error: '' })
const waiters = []
let openingPromise = null, sessionEpoch = 0, lastVerifiedAt = 0

function openReauthDialog() {
  if (reauthState.show) return Promise.resolve()
  if (openingPromise) return openingPromise
  const epoch = sessionEpoch
  openingPromise = (async () => {
    try {
      const data = await api('/api/v1/security')
      if (epoch !== sessionEpoch) {
        /** @type {Error & { code?: string }} */
        const err = new Error('已取消验证'); err.code = 'reauth_cancelled'; throw err
      }
      reauthState.totp = Boolean(data.totp_enabled)
    } catch (e) {
      // Session expiry or logout cancellation must bubble up instead of popping
      // a reauth dialog over the login screen.
      if (epoch !== sessionEpoch || e.code === 'reauth_cancelled' || (e.status === 401 && e.code === 'unauthorized')) throw e
      reauthState.totp = false
    }
    if (epoch !== sessionEpoch) {
      /** @type {Error & { code?: string }} */
      const err = new Error('已取消验证'); err.code = 'reauth_cancelled'; throw err
    }
    reauthState.error = ''
    reauthState.show = true
  })().finally(() => { openingPromise = null })
  return openingPromise
}

export async function withReauth(action) {
  const startedAt = Date.now()
  try { return await action() } catch (e) {
    if (e.code !== 'reauth_required') throw e
    if (lastVerifiedAt >= startedAt) {
      try { return await action() }
      catch (retryErr) { if (retryErr.code !== 'reauth_required') throw retryErr }
    }
  }
  const epoch = sessionEpoch
  while (true) {
    await openReauthDialog()
    if (epoch !== sessionEpoch) {
      /** @type {Error & { code?: string }} */
      const err = new Error('已取消验证'); err.code = 'reauth_cancelled'; throw err
    }
    if (reauthState.show) {
      await new Promise((resolve, reject) => { waiters.push({ resolve, reject }) })
      break
    }
  }
  return action()
}
export async function submitReauth(body) {
  if (reauthState.busy) return
  const epoch = sessionEpoch
  reauthState.busy = true; reauthState.error = ''
  try {
    await api('/auth/reauth', { method: 'POST', body: JSON.stringify(body) })
    if (epoch !== sessionEpoch) return
    lastVerifiedAt = Date.now()
    reauthState.show = false
    for (const w of waiters.splice(0)) w.resolve()
  } catch (e) {
    if (epoch !== sessionEpoch) return
    if (e.status === 401 && e.code === 'unauthorized') { cancelReauth(); return }
    // The server is the authority: a second factor it asks for is shown even if the cached state said off.
    if (e.code === 'second_factor_required') reauthState.totp = true
    reauthState.error = e.message
  } finally { if (epoch === sessionEpoch) reauthState.busy = false }
}
export function cancelReauth() {
  sessionEpoch++
  lastVerifiedAt = 0
  reauthState.show = false
  reauthState.busy = false
  reauthState.error = ''
  /** @type {Error & { code?: string }} */
  const error = new Error('已取消验证'); error.code = 'reauth_cancelled'
  for (const w of waiters.splice(0)) w.reject(error)
}
