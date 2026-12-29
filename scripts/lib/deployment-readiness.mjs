// Only fixed management paths. Never refresh a source or export stored secrets.
import { nextTotpCode, extractSessionCookie } from './totp.mjs';
export function validateReadinessConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_config');
  const { origin, owner_password: password, totp, totp_secret: totpSecret, recovery_code: recoveryCode } = value;
  let url;
  try { url = new URL(origin); } catch { throw new Error('invalid_origin'); }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.origin !== origin || url.username || url.password || !(url.protocol === 'https:' || local && url.protocol === 'http:')) throw new Error('invalid_origin');
  if (typeof password !== 'string' || password.length < 12 || password.length > 1024) throw new Error('invalid_password');
  if (totp !== undefined && (typeof totp !== 'string' || !/^\d{6}$/.test(totp))) throw new Error('invalid_totp');
  if (totpSecret !== undefined && (typeof totpSecret !== 'string' || !totpSecret.trim())) throw new Error('invalid_totp_secret');
  if (recoveryCode !== undefined && (typeof recoveryCode !== 'string' || !recoveryCode.length || recoveryCode.length > 256)) throw new Error('invalid_recovery_code');
  if ([Boolean(totp), Boolean(totpSecret), Boolean(recoveryCode)].filter(Boolean).length > 1) throw new Error('choose_one_second_factor');
  return { origin, password, totp, totpSecret, recoveryCode };
}
export async function checkDeployment(input, fetcher = fetch) {
  const config = validateReadinessConfig(input);
  const evidence = { at: new Date().toISOString(), origin: config.origin, scope: 'management readiness; no real source fetch, no data export', checks: [] };
  let cookie = '', csrf = '', failed = false;
  function record(operation, passed, details = {}) {
    evidence.checks.push({ operation, passed, ...details });
    if (!passed) failed = true;
  }
  async function request(path, { method = 'GET', body, auth = true, useCsrf = true, expected = 200, check = () => true } = {}) {
    const response = await fetcher(config.origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: {
        Origin: config.origin, ...(auth && cookie ? { Cookie: cookie } : {}),
        ...(useCsrf && csrf ? { 'X-CSRF-Token': csrf } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      }, body: body === undefined ? undefined : JSON.stringify(body)
    });
    // Capture login cookie before parsing. Cleanup still runs if JSON/CSRF is bad.
    if (path === '/auth/login' && response.ok) {
      const extracted = extractSessionCookie(response.headers);
      if (extracted.cookie) cookie = extracted.cookie;
    }
    let data;
    const reader = response.body?.getReader();
    try {
      let size = 0; const chunks = [];
      if (reader) for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        size += value.byteLength; if (size > 1024 * 1024) throw new Error('response_too_large');
        chunks.push(value);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      data = JSON.parse(new TextDecoder().decode(bytes));
    } finally { await reader?.cancel().catch(() => {}); }
    if (path === '/auth/login' && response.ok && typeof data.csrf === 'string') csrf = data.csrf;
    const noStore = response.headers.get('cache-control')?.split(',').some(d => d.trim().toLowerCase() === 'no-store');
    const safeErrors = ['invalid_credentials', 'second_factor_required', 'setup_required', 'csrf', 'rate_limited', 'storage_quota_exceeded', 'maintenance', 'unauthorized', 'internal_error'];
    record(path, response.status === expected && Boolean(noStore) && check(data), {
      http: response.status, no_store: Boolean(noStore),
      ...(safeErrors.includes(data?.error?.code) ? { error_code: data.error.code } : {}),
      ...(Array.isArray(data?.items) ? { count: data.items.length } : {})
    });
    return { response, data };
  }
  try {
    await request('/health', { auth: false, check: d => d.status === 'ok' });
    await request('/api/v1/mailboxes', { auth: false, expected: 401 });
    const loginStep = config.totpSecret ? await nextTotpCode(config.totpSecret, null) : null;
    const generatedTotp = loginStep ? loginStep.code : config.totp;
    let login = await request('/auth/login', { method: 'POST', auth: false, body: {
      password: config.password, ...(generatedTotp ? { totp: generatedTotp } : {}),
      ...(config.recoveryCode ? { recovery_code: config.recoveryCode } : {})
    }, check: d => d.status === 'ok' && typeof d.csrf === 'string' });
    if (login.response.status === 401 && config.totpSecret && loginStep !== null) {
      evidence.checks.pop();
      failed = evidence.checks.some(c => !c.passed);
      const retryStep = await nextTotpCode(config.totpSecret, loginStep.step);
      login = await request('/auth/login', { method: 'POST', auth: false, body: {
        password: config.password, totp: retryStep.code
      }, check: d => d.status === 'ok' && typeof d.csrf === 'string' });
    }
    if (!login.response.ok || !cookie || !csrf) throw new Error('login_failed');
    const { header } = extractSessionCookie(login.response.headers);
    record('session_cookie', /;\s*HttpOnly/i.test(header) && /;\s*SameSite=Strict/i.test(header) &&
      (!config.origin.startsWith('https:') || /;\s*Secure/i.test(header)));
    await request('/auth/session', { check: d => Number.isFinite(Date.parse(d.server_time)) });
    for (const path of ['/api/v1/mailboxes', '/api/v1/outlook/accounts', '/api/v1/imap/accounts', '/api/v1/url-sources', '/api/v1/otp/entries', '/api/v1/rules']) {
      await request(path, { check: d => Array.isArray(d.items) });
    }
    const settings = await request('/api/v1/settings', { check: d => Array.isArray(d.domains) && d.mail_ttl_seconds >= 180 && d.mail_ttl_seconds <= 300 });
    evidence.configured_domain_count = Array.isArray(settings.data.domains) ? settings.data.domains.length : null;
    await request('/api/v1/security', { check: d => typeof d.totp_enabled === 'boolean' });
    await request('/api/v1/rules/test', { method: 'POST', body: { subject: 'Synthetic readiness check', text: 'Your verification code is 654321' }, check: d => d.code === '654321' && d.saved === false });
    await request('/auth/logout', { method: 'POST', body: {}, useCsrf: false, expected: 403 });
    await request('/api/v1/readiness-route-does-not-exist', { expected: 404 });
  } catch {
    // Unexpected exceptions may embed URLs, payloads or credentials.
    record('request_failed', false);
  } finally {
    if (cookie) {
      try {
        if (!csrf) {
          const session = await request('/auth/session');
          if (session.response.ok && typeof session.data.csrf === 'string') csrf = session.data.csrf;
        }
        if (!csrf) throw new Error('missing_csrf');
        const logout = await request('/auth/logout', { method: 'POST', body: {} });
        evidence.session_revoked = logout.response.ok && (await request('/auth/session', { expected: 401 })).response.status === 401;
        if (!evidence.session_revoked) record('session_cleanup', false);
      } catch { evidence.session_revoked = false; record('session_cleanup', false); }
    } else evidence.session_revoked = null;
    evidence.passed = !failed;
  }
  return evidence;
}
