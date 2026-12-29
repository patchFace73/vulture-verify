// Actual Docker/Compose acceptance in the isolated VM. No credentials in output.
// Requires an initialized VM, local SSH tunnel :18797 and a fresh business DB.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
const origin = 'http://127.0.0.1:18797';
const runId = Date.now().toString();
const evidence = { at: new Date().toISOString(), environment: 'QEMU Alpine / actual Docker Compose', checks: [] };
const ssh = command => execFileSync('sh', ['artifacts/private/container-vm/ssh.sh', command], { encoding: 'utf8', timeout: 180000, maxBuffer: 2e6, stdio: ['ignore', 'pipe', 'pipe'] });
const project = command => ssh('cd /mnt/verify/project && ' + command);
const record = async (name, action) => {
  try { await action(); evidence.checks.push({ name, passed: true }); }
  catch (error) { evidence.checks.push({ name, passed: false, error: error.code || error.name || 'failed', location: error.stack?.split('\n').filter(line => line.includes('validate-container.mjs')) }); throw new Error(name); }
  finally { await writeFile('artifacts/tests/container-acceptance.json', JSON.stringify(evidence, null, 2) + '\n'); }
};
let cookie = '', csrf = '', password, token, message, hotp, totp, url;
const accounts = {};
const raw = 'From: sender@example.test\r\nSubject: Container recovery\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=vv\r\n\r\n--vv\r\nContent-Type: text/plain\r\n\r\nYour code is 654321\r\n' + 'Full retained body '.repeat(5000) + '\r\n--vv\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="test.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAQIDBA==\r\n--vv--';
async function request(path, { method = 'GET', body, headers = {}, expected = 200, auth = true, bytes = false } = {}) {
  const reply = await fetch(origin + path, { method, headers: { Origin: origin, ...(auth ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  if (reply.status !== expected) {
    const failure = await reply.json().catch(() => ({}));
    evidence.httpFailure = { path: path.split('?')[0], status: reply.status, expected, error: failure.error?.code };
    assert.equal(reply.status, expected);
  }
  if (bytes) return Buffer.from(await reply.arrayBuffer());
  const data = await reply.json();
  if (path === '/auth/login') { cookie = reply.headers.get('set-cookie').split(';')[0]; csrf = data.csrf; }
  return data;
}
async function ready() {
  for (let i = 0; i < 40; i++) {
    try { if ((await request('/health', { auth: false })).runtime === 'node') return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('readiness');
}
async function inspect() {
  const [container] = JSON.parse(project('docker inspect project-verify-1'));
  assert.equal(container.Config.User, '10001:10001');
  assert.equal(container.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(container.HostConfig.CapDrop, ['ALL']);
  assert.ok(container.HostConfig.SecurityOpt.includes('no-new-privileges:true'));
  assert.equal(container.HostConfig.Init, true);
  assert.equal(container.HostConfig.PortBindings['3000/tcp'][0].HostIp, '127.0.0.1');
  assert.equal(container.Mounts.find(m => m.Destination === '/data').Type, 'volume');
  assert.ok(container.Mounts.filter(m => m.Destination.startsWith('/run/secrets/')).every(m => !m.RW));
  evidence.container = { image: container.Image, user: container.Config.User, readOnly: true, capDrop: container.HostConfig.CapDrop, security: container.HostConfig.SecurityOpt, dataVolume: container.Mounts.find(m => m.Destination === '/data').Name };
  assert.match(project('docker exec project-verify-1 sh -c \'test "$(id -u)" = 10001 && ! touch /app/write-probe 2>/dev/null && touch /data/write-probe && rm /data/write-probe && test -r /run/secrets/master_key && test -r /run/secrets/ingest_token && test -r /run/secrets/owner_password && echo permissions-pass\''), /permissions-pass/);
}
async function verifyContent(stage) {
  await record(stage + ': mail body/raw/attachment and dedup', async () => {
    const detail = await request('/api/v1/messages/' + message.message_id);
    assert.ok(detail.text.includes('Full retained body '.repeat(5000)));
    assert.equal(detail.received_at, Date.parse(message.received_at));
    assert.equal((await request('/api/v1/messages/' + message.message_id + '/raw', { bytes: true })).toString(), raw);
    assert.equal(detail.attachments.length, 1);
    assert.deepEqual(await request('/api/v1/messages/' + message.message_id + '/attachments/' + encodeURIComponent(detail.attachments[0].id), { bytes: true }), Buffer.from([1, 2, 3, 4]));
    const list = await request('/api/v1/mailboxes/' + detail.mailbox_id + '/messages'); assert.equal(list.items.length, 1);
  });
  await record(stage + ': decrypted Graph/IMAP four-field exports', async () => {
    await request('/auth/reauth', { method: 'POST', body: { password } });
    for (const route of ['outlook', 'imap']) {
      const exported = await request('/api/v1/' + route + '/export', { method: 'POST', body: { ids: [accounts[route].id] } });
      assert.equal(exported.text, accounts[route].text);
    }
  });
  await record(stage + ': saved URL config and unknown-time sample extraction', async () => {
    assert.equal((await request('/api/v1/url-sources/' + url.id)).config.origin, 'https://example.org');
    const preview = await request('/api/v1/url-sources/' + url.id + '/preview', { method: 'POST', body: { sample: 'Your code is 654321', content_type: 'text/plain' } });
    assert.equal(preview.time_state, 'unknown'); assert.equal(preview.extraction.code, '654321');
  });
  await record(stage + ': TOTP against independent HMAC and HOTP replay', async () => {
    const result = await request('/api/v1/otp/' + totp.id);
    const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(Date.parse(result.server_time) / 30000)));
    const digest = createHmac('sha1', '12345678901234567890').update(counter).digest();
    const offset = digest[19] & 15;
    assert.equal(result.code, String((digest.readUInt32BE(offset) & 0x7fffffff) % 100000000).padStart(8, '0'));
    const replay = await request('/api/v1/otp/' + hotp.id + '/next', { method: 'POST', headers: { 'Idempotency-Key': 'container-request-0001' } });
    assert.equal(replay.code, '755224'); assert.equal(replay.replayed, true); assert.equal(replay.counter, 0);
  });
}
try {
  password = project('cat .secrets/owner_password').trim(); token = project('cat .secrets/ingest_token').trim();
  await record('Compose isolation and actual UID/filesystem access', inspect);
  await record('healthy, unauthenticated rejection, login and CSRF', async () => {
    await ready(); await request('/api/v1/mailboxes', { auth: false, expected: 401 });
    await request('/auth/login', { method: 'POST', auth: false, body: { password } });
    await request('/api/v1/mailboxes', { method: 'POST', body: {}, headers: { Origin: 'http://attacker.invalid' }, expected: 403 });
  });
  await record('trusted ingest, first receipt retained and conflict rejection', async () => {
    const received = Number(project('date +%s').trim()) * 1000 - 5000;
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'message/rfc822', 'X-Envelope-To': `restore${runId}@example.test`, 'X-Delivery-Id': 'container-restore-' + runId, 'X-Received-At': String(received) };
    await request('/internal/ingest', { method: 'POST', auth: false, body: raw, headers: { ...headers, Authorization: 'Bearer wrong' }, expected: 401 });
    message = await request('/internal/ingest', { method: 'POST', auth: false, body: raw, headers });
    const retry = await request('/internal/ingest', { method: 'POST', auth: false, body: raw, headers: { ...headers, 'X-Received-At': String(received + 1000) } });
    assert.equal(retry.received_at, message.received_at); assert.equal(retry.message_id, message.message_id);
    await request('/internal/ingest', { method: 'POST', auth: false, body: raw + 'changed', headers, expected: 409 });
    assert.equal((await request(`/api/v1/code?address=restore${runId}@example.test`)).code, '654321');
  });
  await record('encrypted synthetic credentials, URL and OTP creation', async () => {
    for (const route of ['outlook', 'imap']) {
      const text = `${route}-${runId}@example.test----synthetic-password----synthetic-client-0001----synthetic-refresh-token`;
      const result = await request('/api/v1/' + route + '/import', { method: 'POST', body: { text, confirm: true } });
      assert.equal(result.items[0].status, 'imported'); accounts[route] = { id: result.items[0].mailbox_id, text };
    }
    url = await request('/api/v1/url-sources', { method: 'POST', expected: 201, body: { name: 'Container URL config', url: 'https://example.org/mail?token=synthetic-token', headers: { Authorization: 'Bearer synthetic-secret' } } });
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    hotp = await request('/api/v1/otp/entries', { method: 'POST', expected: 201, body: { name: 'Container HOTP', kind: 'hotp', secret } });
    totp = await request('/api/v1/otp/entries', { method: 'POST', expected: 201, body: { name: 'Container TOTP', kind: 'totp', secret, digits: 8, allow_duplicate: true } });
    const first = await request('/api/v1/otp/' + hotp.id + '/next', { method: 'POST', headers: { 'Idempotency-Key': 'container-request-0001' } });
    assert.equal(first.code, '755224'); assert.equal(first.counter, 0);
  });
  await verifyContent('initial');
  await record('running data lock rejects second process and backup', async () => {
    for (const command of ['init', 'backup /backup/must-not-exist']) {
      let rejected = false;
      try { project('docker compose run --rm --no-deps verify node runtime/dist/cli.mjs ' + command); } catch { rejected = true; }
      assert.ok(rejected);
    }
    project('test ! -e backups/must-not-exist');
  });
  await record('Compose restart and health', async () => { project('docker compose restart verify'); await ready(); });
  await verifyContent('restart');
  await record('graceful stop, released lock and offline snapshot', async () => {
    project('docker compose stop verify');
    const [stopped] = JSON.parse(project('docker inspect project-verify-1'));
    assert.equal(stopped.State.ExitCode, 0); assert.equal(stopped.State.OOMKilled, false);
    project('docker compose run --rm --no-deps verify node runtime/dist/cli.mjs backup /backup/container-snapshot');
    const manifest = JSON.parse(project('cat backups/container-snapshot/manifest.json'));
    assert.deepEqual(manifest.configuration, { domains: ['example.test'], catch_all: 'create', address_policy: { min: 1, max: 30, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' } });
    assert.ok(manifest.files.some(f => f.path.startsWith('objects/')));
    evidence.backup = { files: manifest.files.length, bytes: manifest.files.reduce((n, f) => n + f.size, 0) };
  });
  await record('restore to distinct empty named volume and refuse overwrite', async () => {
    project("printf 'volumes:\n  data:\n    name: project_restored\n' > compose.restore.yaml");
    const compose = 'docker compose -f compose.yaml -f compose.restore.yaml';
    project(compose + ' run --rm --no-deps verify node runtime/dist/cli.mjs restore /backup/container-snapshot');
    let refused = false;
    try { project(compose + ' run --rm --no-deps verify node runtime/dist/cli.mjs restore /backup/container-snapshot'); } catch { refused = true; }
    assert.ok(refused);
    project(compose + ' up -d'); await ready(); await inspect();
    assert.equal(evidence.container.dataVolume, 'project_restored');
    await request('/auth/login', { method: 'POST', auth: false, body: { password } });
  });
  await verifyContent('restored');
  await record('restored HOTP advances from preserved counter', async () => {
    const next = await request('/api/v1/otp/' + hotp.id + '/next', { method: 'POST', headers: { 'Idempotency-Key': 'container-request-0002' } });
    assert.equal(next.code, '287082'); assert.equal(next.counter, 1); assert.equal(next.replayed, false);
  });
  await record('logout invalidates restored session', async () => { await request('/auth/logout', { method: 'POST', body: {} }); await request('/auth/session', { expected: 401 }); });
  evidence.passed = true;
} catch (error) {
  evidence.passed = false; evidence.failedStep = error.message; process.exitCode = 1;
} finally {
  await writeFile('artifacts/tests/container-acceptance.json', JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence));
}
