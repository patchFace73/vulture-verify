import { readFile, writeFile } from 'node:fs/promises';
import { extractSessionCookie, nextTotpCode } from './lib/totp.mjs';
const config = JSON.parse(await readFile('artifacts/private/cloudflare-bootstrap.json', 'utf8'));
const extra = config.totp_secret
  ? { totp: (await nextTotpCode(config.totp_secret)).code }
  : config.totp ? { totp: config.totp } : config.recovery_code ? { recovery_code: config.recovery_code } : {};
const response = await fetch(config.origin + '/auth/login', { method: 'POST', headers: { Origin: config.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: config.owner_password, ...extra }), signal: AbortSignal.timeout(30000) });
const data = await response.json();
const retry = Number(response.headers.get('Retry-After'));
const serverTime = Date.parse(data.server_time);
const expectedRetry = Math.ceil((86_400_000 - serverTime % 86_400_000) / 1000);
const evidence = { at: new Date().toISOString(), origin: config.origin, http: response.status, error: data.error?.code ?? null, retry_after_seconds: retry, expected_retry_seconds: Number.isFinite(expectedRetry) ? expectedRetry : null, application_available: response.status === 200, quota_handling_passed: response.status === 503 && data.error?.code === 'storage_quota_exceeded' && retry === expectedRetry };
if (response.status === 200) {
  const cookie = extractSessionCookie(response.headers)?.cookie || '';
  if (!cookie) throw new Error('missing_session_cookie');
  const logout = await fetch(config.origin + '/auth/logout', { method: 'POST', headers: { Origin: config.origin, Cookie: cookie, 'X-CSRF-Token': data.csrf, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(30000) });
  evidence.logout_http = logout.status; await logout.body?.cancel();
}
await writeFile('artifacts/tests/d1-quota-deployed.json', JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify(evidence, null, 2));
if (!evidence.quota_handling_passed) process.exitCode = 1;
