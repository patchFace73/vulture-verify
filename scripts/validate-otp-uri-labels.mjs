// End-to-end URI export/import with synthetic labels; deletes created entries.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { extractSessionCookie, nextTotpCode } from './lib/totp.mjs';
const container = process.argv.includes('--container');
const config = container ? { origin: 'http://127.0.0.1:18797', owner_password: execFileSync('sh', ['artifacts/private/container-vm/ssh.sh', 'cat /mnt/verify/project/.secrets/owner_password'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() } : JSON.parse(await readFile('artifacts/private/cloudflare-bootstrap.json', 'utf8'));
const evidence = { at: new Date().toISOString(), environment: container ? 'actual-docker' : 'remote-worker', checks: [] };
const ids = []; let cookie = '', csrf = '';
async function req(path, body, method = body === undefined ? 'GET' : 'POST', expected = 200) {
  const reply = await fetch(config.origin + path, { method, headers: { Origin: config.origin, Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  if (expected !== null) assert.equal(reply.status, expected);
  const data = await reply.json();
  if (path === '/auth/login' && reply.ok) {
    cookie = extractSessionCookie(reply.headers)?.cookie || '';
    assert.ok(cookie, 'missing_session_cookie');
    csrf = data.csrf;
  }
  return expected === null ? { status: reply.status, data } : data;
}
async function check(name, action) { try { await action(); evidence.checks.push({ name, passed: true }); } catch { evidence.checks.push({ name, passed: false }); throw new Error(name); } }
try {
  await check('login and reauthentication', async () => {
    let lastStep = null;
    const nextFactor = async () => config.totp_secret
      ? await nextTotpCode(config.totp_secret, lastStep).then(r => { lastStep = r.step; return { totp: r.code }; })
      : config.totp ? { totp: config.totp } : config.recovery_code ? { recovery_code: config.recovery_code } : {};
    let login = await req('/auth/login', { password: config.owner_password, ...(await nextFactor()) }, 'POST', null);
    if (login.status === 401 && config.totp_secret) {
      login = await req('/auth/login', { password: config.owner_password, ...(await nextFactor()) }, 'POST', null);
    }
    assert.equal(login.status, 200);
    const reauthFactor = config.totp_secret ? await nextTotpCode(config.totp_secret, lastStep).then(r => { lastStep = r.step; return { totp: r.code }; }) : config.reauth_totp ? { totp: config.reauth_totp } : config.reauth_recovery_code ? { recovery_code: config.reauth_recovery_code } : { password: config.owner_password };
    await req('/auth/reauth', reauthFactor);
  });
  for (const [index, label] of [{ name: 'account', issuer: 'team:service' }, { name: 'team:account', issuer: '' }, { name: ':account:', issuer: ':issuer:' }, { name: '用户:%2F &', issuer: '服务:%3A' }].entries()) {
    await check('URI label roundtrip ' + index, async () => {
      const original = await req('/api/v1/otp/entries', { ...label, secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', kind: 'hotp', counter: 42, digits: 8, algorithm: 'SHA256', allow_duplicate: true }, 'POST', 201); ids.push(original.id);
      const exported = await req('/api/v1/otp/export', { ids: [original.id], format: 'uris' });
      const preview = await req('/api/v1/otp/import', { text: exported.text });
      assert.deepEqual(preview.errors, []); assert.equal(preview.items[0].name, label.name); assert.equal(preview.items[0].issuer, label.issuer);
      assert.equal(preview.items[0].counter, 42); assert.equal(preview.items[0].digits, 8); assert.equal(preview.items[0].algorithm, 'SHA256'); assert.equal(preview.items[0].secret, '••••••••');
      const imported = await req('/api/v1/otp/import', { text: exported.text, confirm: true, include_duplicates: true });
      assert.equal(imported.items[0].status, 'imported'); ids.push(imported.items[0].id);
      const again = await req('/api/v1/otp/export', { ids: [imported.items[0].id], format: 'uris' }); assert.equal(again.text, exported.text);
    });
  }
  await check('external conflicting issuer rejected', async () => {
    const preview = await req('/api/v1/otp/import', { text: 'otpauth://totp/Other:account?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Different' });
    assert.equal(preview.items.length, 0); assert.equal(preview.errors[0].code, 'invalid_uri');
  });
} catch (error) { evidence.error = error.message; process.exitCode = 1; }
finally {
  if (cookie) {
    try {
      await check('synthetic entries deleted', async () => { for (const id of ids) await req('/api/v1/otp/entries/' + id + '?confirm=delete', undefined, 'DELETE'); });
      await check('logout and session revoked', async () => { await req('/auth/logout', {}); await req('/auth/session', undefined, 'GET', 401); });
    } catch { process.exitCode = 1; }
  }
  evidence.passed = !evidence.error && evidence.checks.length === 8 && evidence.checks.every(c => c.passed);
  await writeFile('artifacts/tests/otp-uri-' + (container ? 'container' : 'remote') + '.json', JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence)); if (!evidence.passed) process.exitCode = 1;
}
