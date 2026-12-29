// Isolated VM only. Requires the updated image, existing synthetic restored
// volume, SSH tunnel, and .env policy min=3/max=24/alphabet incl dot and hyphen.
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const origin = 'http://127.0.0.1:18797';
const report = { at: new Date().toISOString(), checks: [] };
const ssh = command => execFileSync('sh', ['artifacts/private/container-vm/ssh.sh', 'cd /mnt/verify/project && ' + command], { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
let cookie, csrf;
async function req(path, body, expected = 200) {
  const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers: { Origin: origin, Cookie: cookie || '', 'X-CSRF-Token': csrf || '', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  assert.equal(response.status, expected);
  const data = await response.json();
  if (path === '/auth/login') { cookie = response.headers.get('set-cookie').split(';')[0]; csrf = data.csrf; }
  return data;
}
async function check(name, action) {
  try { await action(); report.checks.push({ name, passed: true }); }
  catch { report.checks.push({ name, passed: false }); throw new Error(name); }
}
const compose = 'docker compose -f compose.yaml -f compose.restore.yaml';
try {
  await check('new image retains non-root and Compose isolation', async () => {
    const [c] = JSON.parse(ssh('docker inspect project-verify-1'));
    report.image = c.Image;
    assert.equal(c.Config.User, '10001:10001'); assert.equal(c.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(c.HostConfig.CapDrop, ['ALL']); assert.ok(c.HostConfig.SecurityOpt.includes('no-new-privileges:true'));
    assert.ok(c.Config.Env.includes('MIN_ADDRESS_LEN=3')); assert.ok(c.Config.Env.includes('MAX_ADDRESS_LEN=24'));
  });
  await check('health and login with persisted original owner', async () => {
    assert.equal((await req('/health')).runtime, 'node');
    await req('/auth/login', { password: ssh('cat .secrets/owner_password').trim() });
  });
  await check('explicit custom alphabet and length accepted', async () => {
    const result = await req('/api/v1/mailboxes', { prefix: 'a-b.' + Date.now() }, 201);
    assert.ok(result.address.startsWith('a-b.'));
  });
  await check('short/long/unlisted/double/edge-dot prefixes rejected', async () => {
    for (const prefix of ['ab', 'a'.repeat(25), 'with+plus', 'with..dots', '.abc', 'abc.']) await req('/api/v1/mailboxes', { prefix }, 400);
  });
  await check('random names satisfy configured policy', async () => {
    for (let i = 0; i < 4; i++) {
      const result = await req('/api/v1/mailboxes', {}, 201), prefix = result.address.split('@')[0];
      assert.equal(prefix.length, 12); assert.match(prefix, /^[a-z0-9.-]+$/); assert.ok(!prefix.startsWith('.') && !prefix.endsWith('.') && !prefix.includes('..'));
    }
  });
  await check('previously restored MIME remains available after new image', async () => {
    const boxes = (await req('/api/v1/mailboxes')).items;
    const box = boxes.find(row => row.source === 'domain' && row.address.startsWith('restore'));
    const message = (await req('/api/v1/mailboxes/' + box.id + '/messages')).items[0];
    const detail = await req('/api/v1/messages/' + message.id);
    assert.ok(detail.text.includes('Full retained body '.repeat(5000))); assert.equal(detail.attachments.length, 1);
  });
  await check('logout revokes session', async () => { await req('/auth/logout', {}); await req('/auth/session', undefined, 401); });
  await check('offline backup records exact deployment address policy', async () => {
    ssh(compose + ' stop verify');
    ssh(compose + ' run --rm --no-deps verify node runtime/dist/cli.mjs backup /backup/address-policy-snapshot');
    const manifest = JSON.parse(ssh('cat backups/address-policy-snapshot/manifest.json'));
    assert.deepEqual(manifest.configuration.address_policy, { min: 3, max: 24, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789.-' });
    report.backup_files = manifest.files.length;
  });
  report.passed = true;
} catch (error) { report.passed = false; report.failedStep = error.message; process.exitCode = 1; }
await writeFile('artifacts/tests/container-address-policy.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
