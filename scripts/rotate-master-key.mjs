// Rewrap every stored ciphertext with the current MASTER_KEY after rotation.
// Run only once the deployment has the NEW key as MASTER_KEY and the old key as
// MASTER_KEY_PREVIOUS. Reads origin/owner_password (optional totp_secret, or
// separate login/reauth totp or recovery_code) from a private JSON file; prints
// counts only, never secrets.
import { lstat, readFile } from 'node:fs/promises';
import { nextTotpCode, extractSessionCookie } from './lib/totp.mjs';
const args = process.argv.slice(2);
if (args[0] !== '--config' || !args[1] || args.length !== 2) {
  console.log('Usage: node scripts/rotate-master-key.mjs --config PRIVATE.json\nConfig: origin, owner_password, optional totp_secret (recommended when 2FA is enabled), or separate totp + reauth_totp / recovery_code + reauth_recovery_code.');
  process.exit(args.includes('--help') ? 0 : 1);
}
const stat = await lstat(args[1]);
if (!stat.isFile() || stat.size > 16384) throw new Error('Invalid config file');
const config = JSON.parse(await readFile(args[1], 'utf8')), originUrl = new URL(config.origin), origin = originUrl.origin;
const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(originUrl.hostname);
if (originUrl.protocol !== 'https:' && !isLoopback) {
  console.error('Refusing to start: non-loopback origin must use https://');
  process.exit(1);
}
const hasSeparateReauth = Boolean(config.reauth_totp || config.reauth_recovery_code);
if (!config.totp_secret && (config.totp || config.recovery_code) && !hasSeparateReauth) {
  console.error('Refusing to start: login and /auth/reauth cannot reuse the same TOTP step or recovery code. Provide totp_secret, or separate reauth_totp / reauth_recovery_code.');
  process.exit(1);
}
let lastTotpStep = null;
async function factorForLogin() {
  if (config.totp_secret) {
    const { code, step } = await nextTotpCode(config.totp_secret, lastTotpStep);
    lastTotpStep = step;
    return { totp: code };
  }
  if (config.totp) return { totp: config.totp };
  if (config.recovery_code) return { recovery_code: config.recovery_code };
  return {};
}
async function factorForReauth() {
  if (config.totp_secret) {
    const { code, step } = await nextTotpCode(config.totp_secret, lastTotpStep);
    lastTotpStep = step;
    return { totp: code };
  }
  if (config.reauth_totp) return { totp: config.reauth_totp };
  if (config.reauth_recovery_code) return { recovery_code: config.reauth_recovery_code };
  return { password: config.owner_password };
}
const firstFactor = await factorForLogin();
let login = await fetch(`${origin}/auth/login`, {
  method: 'POST',
  redirect: 'error',
  signal: AbortSignal.timeout(30_000),
  headers: { Origin: origin, 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: config.owner_password, ...firstFactor })
});
// If another script consumed the same 30s TOTP step moments ago, wait for the next step and retry once.
if (login.status === 401 && config.totp_secret && lastTotpStep !== null) {
  const retryFactor = await factorForLogin();
  login = await fetch(`${origin}/auth/login`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: config.owner_password, ...retryFactor })
  });
}
if (!login.ok) { console.error(`Login failed: HTTP ${login.status}`); process.exit(1); }
const { cookie } = extractSessionCookie(login.headers);
if (!cookie) { console.error('Login response missing session cookie'); process.exit(1); }
const { csrf } = await login.json();
const headers = { Cookie: cookie, Origin: origin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
const call = async (path, method = 'GET', body) => {
  const r = await fetch(origin + path, { method, headers, redirect: 'error', signal: AbortSignal.timeout(30_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
async function reauth() {
  // Login no longer counts as sensitive-action verification; explicitly call /auth/reauth.
  const r = await call('/auth/reauth', 'POST', await factorForReauth());
  if (r.status !== 200) throw new Error(`Reauth failed: HTTP ${r.status} ${r.data.error?.code || ''}`);
}
try {
  const before = await call('/api/v1/security/keys');
  if (before.status !== 200 || typeof before.data?.total_not_current !== 'number') {
    console.error(`Failed to read initial key status: HTTP ${before.status}`);
    process.exitCode = 1;
    throw new Error('key_status_failed');
  }
  console.log(JSON.stringify({ before: before.data }));
  if (!before.data.previous_key_configured && before.data.total_not_current) {
    console.warn('MASTER_KEY_PREVIOUS is not set: only values already under the current key (e.g. v1 written with it) can be rewrapped; values under another key will be reported as failed.');
  }
  await reauth();
  let lastReauth = Date.now();
  const canRefreshReauth = Boolean(config.totp_secret || (!config.totp && !config.recovery_code && !hasSeparateReauth));
  let cursors;
  let leaseWaits = 0, cycleFailed = 0, cycleRewrapped = 0, exhaustedStreak = 0;
  for (let pass = 1, last = Infinity; pass <= 10_000; pass++) {
    // Refresh the 5-minute reauth window proactively during long rotations.
    if (canRefreshReauth && Date.now() - lastReauth > 240_000) {
      await reauth();
      lastReauth = Date.now();
    }
    const step = await call('/api/v1/security/keys/rewrap', 'POST', cursors ? { cursors } : {});
    if (step.status !== 200) { console.error(`Rewrap failed: HTTP ${step.status} ${step.data.error?.code || ''}`); process.exitCode = 1; break; }
    console.log(JSON.stringify({ pass, ...step.data }));
    cursors = step.data.cursors;
    const failedTotal = Number(step.data.failed_total ?? 0);
    const rewrappedTotal = typeof step.data.rewrapped_total === 'number'
      ? step.data.rewrapped_total
      : ['login_totp', 'credentials', 'otp_entries', 'otp_issuances'].reduce((sum, k) => sum + Number(step.data[k]?.rewrapped ?? 0), 0);
    cycleFailed += failedTotal;
    cycleRewrapped += rewrappedTotal;
    if (step.data.remaining === 0) break;
    // When MAX_SCAN stopped mid-table to page past bad rows, keep paging immediately
    // up to a bounded streak without resetting leaseWaits.
    if (step.data.scan_exhausted === true) {
      if (++exhaustedStreak > 200) { process.exitCode = 1; break; }
      continue;
    }
    exhaustedStreak = 0;
    if (step.data.remaining >= last || cycleRewrapped === 0) {
      // Wait out active 30-second credential refresh leases rather than failing immediately.
      if (step.data.remaining > cycleFailed && leaseWaits < 12) {
        leaseWaits++;
        cycleFailed = 0;
        cycleRewrapped = 0;
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }
      process.exitCode = 1;
      break;
    }
    leaseWaits = 0;
    last = step.data.remaining;
    cycleFailed = 0;
    cycleRewrapped = 0;
  }
  const after = await call('/api/v1/security/keys');
  console.log(JSON.stringify({ after: after.data }));
  if (process.exitCode || after.status !== 200 || typeof after.data?.total_not_current !== 'number' || after.data.total_not_current !== 0) {
    console.error('Rotation did not confirm zero old-key values. Do NOT remove MASTER_KEY_PREVIOUS yet.');
    process.exitCode = 1;
  } else {
    console.log('All values use the current key. MASTER_KEY_PREVIOUS can now be removed.');
  }
} finally {
  await fetch(`${origin}/auth/logout`, { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => {});
}
