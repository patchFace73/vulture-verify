// Recheck already registered real sources through the deployed application.
// Never import/overwrite credentials or log email addresses/content/secrets.
import { readFile, writeFile } from 'node:fs/promises';
import { extractSessionCookie, nextTotpCode } from './lib/totp.mjs';
const config = JSON.parse(await readFile('artifacts/private/cloudflare-bootstrap.json', 'utf8'));
const { origin, owner_password: password } = config;
const evidence = { at: new Date().toISOString(), origin, checks: [], sources: {} };
let cookie = '', csrf = '';
async function request(path, { method = 'GET', body, raw = false } = {}) {
  const response = await fetch(origin + path, { method, headers: { Origin: origin, ...(cookie ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  const data = raw && response.ok ? new Uint8Array(await response.arrayBuffer()) : await response.json();
  evidence.checks.push({ operation: path.replace(/mb_[\w-]+|msg_[\w-]+/g, ':id'), http: response.status, ...(data?.error?.code ? { error: data.error.code } : {}) });
  if (path === '/auth/login' && response.ok) {
    cookie = extractSessionCookie(response.headers)?.cookie || '';
    if (!cookie) throw new Error('missing_session_cookie');
    csrf = data.csrf;
  }
  return { response, data };
}
try {
  let lastStep = null;
  const loginFactor = async () => config.totp_secret
    ? await nextTotpCode(config.totp_secret, lastStep).then(r => { lastStep = r.step; return { totp: r.code }; })
    : config.totp ? { totp: config.totp } : config.recovery_code ? { recovery_code: config.recovery_code } : {};
  let login = await request('/auth/login', { method: 'POST', body: { password, ...(await loginFactor()) } });
  if (login.response.status === 401 && config.totp_secret) {
    login = await request('/auth/login', { method: 'POST', body: { password, ...(await loginFactor()) } });
  }
  if (!login.response.ok) throw new Error('login_failed');
  for (const source of ['outlook', 'imap']) {
    const accounts = await request(`/api/v1/${source}/accounts`);
    if (!accounts.response.ok) throw new Error('list_failed');
    const result = { accounts: accounts.data.items.length, examined: 0, refreshed: 0, messages: 0, valid_time: 0, full_body: 0, raw_mime: 0, errors: [] };
    evidence.sources[source] = result;
    for (const account of accounts.data.items.filter(row => row.enabled)) {
      result.examined++;
      const refreshed = await request(`/api/v1/mailboxes/${account.id}/refresh`, { method: 'POST', body: {} });
      if (!refreshed.response.ok || refreshed.data.status === 'incomplete') { result.errors.push(refreshed.data.error?.code || 'incomplete'); continue; }
      result.refreshed++;
      const messages = await request(`/api/v1/mailboxes/${account.id}/messages`);
      if (!messages.response.ok) continue;
      result.messages += messages.data.items.length;
      for (const row of messages.data.items.slice(0, 3)) {
        const detail = await request(`/api/v1/messages/${row.id}`);
        if (!detail.response.ok) continue;
        if (Number.isSafeInteger(detail.data.received_at) && detail.data.received_at > 0) result.valid_time++;
        if (typeof detail.data.text === 'string' && detail.data.text.length || typeof detail.data.html === 'string' && detail.data.html.length) result.full_body++;
        if (detail.data.has_raw || detail.data.can_fetch_raw) {
          const raw = await request(`/api/v1/messages/${row.id}/raw`, { raw: true });
          if (raw.response.ok && raw.data.byteLength > 0) result.raw_mime++;
        }
      }
    }
    result.passed = result.examined > 0 && result.refreshed === result.examined && result.valid_time > 0 && result.full_body > 0 && result.raw_mime > 0;
  }
} catch (error) { evidence.error = /^[a-z_]+$/.test(error.message) ? error.message : 'source_validation_failed'; }
finally {
  if (cookie) {
    try {
      evidence.logout = (await request('/auth/logout', { method: 'POST', body: {} })).response.status === 200;
      evidence.session_revoked = (await request('/auth/session')).response.status === 401;
    } catch { evidence.logout = false; }
  }
  evidence.passed = !evidence.error && evidence.logout && evidence.session_revoked && ['outlook', 'imap'].every(source => evidence.sources[source]?.passed);
  await writeFile('artifacts/tests/source-content-recheck.json', JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence)); if (!evidence.passed) process.exitCode = 1;
}
