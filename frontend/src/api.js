let csrf = ''
export function setCsrf(value) { csrf = value || '' }
/** @typedef {Error & { code?: string; status?: number }} ApiError */
export async function api(path, options = {}) {
  const response = await fetch(path, { ...options, credentials: 'same-origin', headers: {
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...options.headers
  } })
  const text = await response.text()
  let data = null
  if (text) {
    try { data = JSON.parse(text) } catch {
      /** @type {ApiError} */
      const error = new Error(response.ok ? '响应格式无效' : `服务响应失败（HTTP ${response.status}）`)
      error.code = 'invalid_response'
      error.status = response.status
      throw error
    }
  }
  if (!response.ok) {
    /** @type {ApiError} */
    const error = new Error(data?.error?.message || `请求失败（HTTP ${response.status}）`)
    error.code = data?.error?.code
    error.status = response.status
    // Any cookie-session 401 (`unauthorized`) on /api/*, /auth/reauth or
    // /auth/logout returns the UI to the login panel and preserves the path.
    const sessionPath = path.startsWith('/api/') || path === '/auth/reauth' || path === '/auth/logout'
    if (response.status === 401 && error.code === 'unauthorized' && sessionPath && !options.headers?.Authorization) {
      window.dispatchEvent(new CustomEvent('vv-session-expired', { detail: error }))
    }
    throw error
  }
  return data
}
