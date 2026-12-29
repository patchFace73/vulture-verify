// Incremental validation of the production image; does not accelerate hourly cleanup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
const origin = 'http://127.0.0.1:18797';
const output = 'artifacts/tests/container-retention.json';
const evidence = { at: new Date().toISOString(), environment: 'QEMU Alpine / actual Docker Compose', scope: 'incremental image, isolation, existing mail and restart; hourly cleanup not observed', checks: [] };
const ssh = command => execFileSync('sh', ['artifacts/private/container-vm/ssh.sh', command], { encoding: 'utf8', timeout: 180000, maxBuffer: 2e6, stdio: ['ignore', 'pipe', 'pipe'] });
const project = command => ssh('cd /mnt/verify/project && ' + command);
const compose = 'docker compose -f compose.yaml -f compose.restore.yaml';
let cookie = '', csrf = '', message, receipt;
async function request(path, { method = 'GET', body, expected = 200, auth = true, headers = {}, bytes = false } = {}) {
  const response = await fetch(origin + path, { method, headers: { Origin: origin, ...(auth ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  assert.equal(response.status, expected, path.split('?')[0]);
  const cacheDirectives = response.headers.get('cache-control')?.split(',').map(value => value.trim());
  assert.ok(cacheDirectives?.length && cacheDirectives.every(value => value === 'no-store'));
  if (bytes) return Buffer.from(await response.arrayBuffer());
  const data = await response.json();
  if (path === '/auth/login') { cookie = response.headers.get('set-cookie').split(';')[0]; csrf = data.csrf; }
  return data;
}
async function ready() {
  for (let i = 0; i < 40; i++) {
    try { if ((await request('/health', { auth: false })).runtime === 'node') return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('readiness');
}
async function record(name, action) {
  try { await action(); evidence.checks.push({ name, passed: true }); }
  catch (error) { evidence.checks.push({ name, passed: false, error: error.code || error.name || 'failed' }); throw new Error(name); }
  finally { await writeFile(output, JSON.stringify(evidence, null, 2) + '\n'); }
}
async function content() {
  const detail = await request('/api/v1/messages/' + message);
  assert.equal(detail.received_at, receipt);
  assert.ok(detail.text.includes('Full retained body '.repeat(5000)));
  assert.equal(detail.attachments.length, 1);
  const raw = await request('/api/v1/messages/' + message + '/raw', { bytes: true });
  assert.ok(raw.toString().includes('Subject: Container recovery'));
  assert.deepEqual(await request('/api/v1/messages/' + message + '/attachments/' + encodeURIComponent(detail.attachments[0].id), { bytes: true }), Buffer.from([1, 2, 3, 4]));
}
try {
  await record('Compose isolation and new image', async () => {
    const [container] = JSON.parse(project('docker inspect project-verify-1'));
    assert.equal(container.Config.User, '10001:10001');
    assert.equal(container.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(container.HostConfig.CapDrop, ['ALL']);
    assert.ok(container.HostConfig.SecurityOpt.includes('no-new-privileges:true'));
    assert.equal(container.HostConfig.Init, true);
    assert.equal(container.HostConfig.PortBindings['3000/tcp'][0].HostIp, '127.0.0.1');
    assert.equal(container.Mounts.find(m => m.Destination === '/data').Name, 'project_restored');
    const secrets = container.Mounts.filter(m => m.Destination.startsWith('/run/secrets/'));
    assert.equal(secrets.length, 3); assert.ok(secrets.every(m => !m.RW));
    assert.notEqual(container.Image, 'sha256:9f3b64284294292a6e566c45f082424d58169c3d750c1fc253688304a2c00657');
    evidence.image = container.Image;
  });
  await record('Actual UID and filesystem permissions', async () => {
    assert.match(project('docker exec project-verify-1 sh -c \'test "$(id -u)" = 10001 && ! touch /app/write-probe 2>/dev/null && touch /data/write-probe && rm /data/write-probe && echo permissions-pass\''), /permissions-pass/);
  });
  await record('Node health and unauthenticated rejection', async () => {
    await ready(); await request('/api/v1/mailboxes', { auth: false, expected: 401 });
  });
  await record('Login and CSRF enforcement', async () => {
    const password = project('cat .secrets/owner_password').trim();
    await request('/auth/login', { method: 'POST', auth: false, body: { password } });
    await request('/api/v1/mailboxes', { method: 'POST', body: {}, headers: { Origin: 'http://attacker.invalid' }, expected: 403 });
  });
  await record('Existing retained body, raw MIME and attachment', async () => {
    const boxes = await request('/api/v1/mailboxes');
    for (const box of boxes.items.filter(b => b.source === 'domain')) {
      const list = await request('/api/v1/mailboxes/' + box.id + '/messages');
      const item = list.items.find(m => m.subject === 'Container recovery');
      if (item) { message = item.id; receipt = item.received_at; break; }
    }
    assert.ok(message); await content();
  });
  await record('Restart preserves existing mail and receipt', async () => {
    project(compose + ' restart verify'); await ready(); await content();
  });
  await record('Docker healthcheck healthy', async () => {
    for (let i = 0; i < 40; i++) {
      if (project('docker inspect --format "{{.State.Health.Status}}" project-verify-1').trim() === 'healthy') return;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('healthcheck');
  });
  await record('Logout revokes session', async () => {
    await request('/auth/logout', { method: 'POST', body: {} }); await request('/auth/session', { expected: 401 });
  });
  evidence.passed = true;
} catch (error) { evidence.passed = false; evidence.failedStep = error.message; process.exitCode = 1; }
finally { await writeFile(output, JSON.stringify(evidence, null, 2) + '\n'); console.log(JSON.stringify(evidence)); }
