import { api } from './api'
// One cached /api/v1/settings for the whole app. Concurrent callers share the
// in-flight request; saving settings or logging out bumps settingsEpoch so
// stale responses never overwrite cache, and callers receive a clone so unsaved
// v-model edits never mutate the shared default policy.
let cache, pending, settingsEpoch = 0
function clone(value) {
  if (value == null) return value
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}
export function loadSettings({ force = false } = {}) {
  if (force) {
    settingsEpoch++
    cache = undefined
    pending = undefined
  }
  if (cache !== undefined) return Promise.resolve(clone(cache))
  const epoch = settingsEpoch
  if (!pending) {
    const req = api('/api/v1/settings').then(value => {
      if (epoch === settingsEpoch) cache = value
      return value
    }).finally(() => {
      if (pending === req) pending = undefined
    })
    pending = req
  }
  return pending.then(clone)
}
export function invalidateSettings() {
  settingsEpoch++
  cache = undefined
  pending = undefined
}
