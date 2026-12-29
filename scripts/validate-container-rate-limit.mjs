// Isolated restored VM only. Uses the production image and HTTP routes.
// SQLite observers are restricted to a newly created API key and login counters.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const origin = 'http://127.0.0.1:18797';
const output = 'artifacts/tests/container-d1-write.json';
const evidence = { at: new Date().toISOString(), environment: 'isolated QEMU Alpine / actual Docker Compose', checks: [] };
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const ssh = command => execFileSync('sh', [process.env.CONTAINER_SSH_SCRIPT || 'artifacts/private/container-vm/ssh.sh', command], {
  encoding: 'utf8', timeout: 180000, maxBuffer: 2e6, stdio: ['ignore', 'pipe', 'pipe']
});
const project = command => ssh('cd /mnt/verify/project && ' + command);
const inside = script => JSON.parse(project('docker exec project-verify-1 node --input-type=module -e ' + quote(script)));
function sql(statements) {
  return inside(`import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/data/store/verify.sqlite'); db.exec('PRAGMA busy_timeout=5000');
    try { console.log(JSON.stringify(${JSON.stringify(statements)}.map(([query, params]) => db.prepare(query).all(...params)))); }
    finally { db.close(); }`);
}
let cookie = '', csrf = '', apiKey, observer = false, loginChanged = false, oldGlobal;
async function request(path, { method = 'GET', body, expected = 200, headers = {}, owner = true } = {}) {
  const response = await fetch(origin + path, { method, headers: {
    Origin: origin, Connection: 'close', ...(owner ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}),
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers
  }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  assert.equal(response.status, expected, path);
  const cacheControl = response.headers.get('cache-control');
  assert.ok(cacheControl && cacheControl.split(',').every(value => value.trim() === 'no-store'));
  const data = await response.json();
  if (path === '/auth/login' && response.ok) { cookie = response.headers.get('set-cookie').split(';')[0]; csrf = data.csrf; }
  return data;
}
async function record(name, action) {
  try { await action(); evidence.checks.push({ name, passed: true }); }
  catch (error) { evidence.checks.push({ name, passed: false, error: error.code || error.name,
    cause_code: error.cause?.code, location: error.stack?.split('\n').slice(1).filter(line => line.trim().startsWith('at ')) }); throw new Error(name); }
  finally { await writeFile(output, JSON.stringify(evidence, null, 2) + '\n'); }
}
async function serverTimeAwayFromBoundary(seconds, remaining) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const now = Date.parse((await request('/auth/session')).server_time);
    if (seconds * 1000 - now % (seconds * 1000) >= remaining * 1000) return now;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Unable to obtain a safe rate limit window');
}
function restoreLogin() {
  if (!loginChanged) return;
  sql(oldGlobal ? [['UPDATE vv_rate_limits SET window=?,count=? WHERE key=?', [oldGlobal.window, oldGlobal.count, 'login:global']]]
    : [['DELETE FROM vv_rate_limits WHERE key=?', ['login:global']]]);
  loginChanged = false;
}
try {
  await record('Current production bundle, Compose security and persistent volume', async () => {
    const [container] = JSON.parse(project('docker inspect project-verify-1'));
    assert.equal(container.Config.User, '10001:10001'); assert.equal(container.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(container.HostConfig.CapDrop, ['ALL']); assert.ok(container.HostConfig.SecurityOpt.includes('no-new-privileges:true'));
    assert.equal(container.HostConfig.Init, true); assert.equal(container.HostConfig.PortBindings['3000/tcp'][0].HostIp, '127.0.0.1');
    assert.equal(container.Mounts.find(m => m.Destination === '/data').Name, 'project_restored');
    const secrets = container.Mounts.filter(m => m.Destination.startsWith('/run/secrets/'));
    assert.equal(secrets.length, 3); assert.ok(secrets.every(m => !m.RW));
    evidence.image = container.Image;
    evidence.bundle_sha256 = inside(`import { readFileSync } from 'node:fs'; import { createHash } from 'node:crypto';
      console.log(JSON.stringify(createHash('sha256').update(readFileSync('/app/runtime/dist/server.mjs')).digest('hex')));`);
    assert.equal(evidence.bundle_sha256, createHash('sha256').update(await readFile('runtime/dist/server.mjs')).digest('hex'));
    assert.match(project('docker exec project-verify-1 sh -c \'test "$(id -u)" = 10001 && ! touch /app/write-probe 2>/dev/null && touch /data/write-probe && rm /data/write-probe && echo permissions-pass\''), /permissions-pass/);
  });
  await record('Health, owner login, CSRF and retained MIME', async () => {
    for (let attempt = 0; attempt < 60; attempt++) {
      try { assert.equal((await request('/health', { owner: false })).runtime, 'node'); break; }
      catch (error) { if (attempt === 59) throw error; await new Promise(resolve => setTimeout(resolve, 1000)); }
    }
    await request('/api/v1/mailboxes', { owner: false, expected: 401 });
    const ownerPassword = project('cat .secrets/owner_password').trim();
    await request('/auth/login', { method: 'POST', owner: false, body: { password: ownerPassword } });
    await request('/auth/reauth', { method: 'POST', body: { password: ownerPassword } });
    await request('/api/v1/mailboxes', { method: 'POST', body: {}, expected: 403, headers: { Origin: 'http://attacker.invalid' } });
    const [message] = sql([["SELECT id FROM vv_messages WHERE subject='Container recovery' AND deleted_at IS NULL LIMIT 1", []]])[0];
    assert.ok(message);
    const detail = await request('/api/v1/messages/' + message.id);
    assert.ok(detail.text.includes('Full retained body '.repeat(5000))); assert.equal(detail.attachments.length, 1);
  });
  await record('Concurrent HTTP API key admissions cap at five; rejected attempts perform no counter writes', async () => {
    // Require enough room to finish the batch without a natural minute rollover.
    await serverTimeAwayFromBoundary(60, 45);
    apiKey = await request('/api/v1/api-keys', { method: 'POST', expected: 201,
      body: { name: 'Synthetic container quota verification', scopes: ['mail:read'], rate_limit: 5 } });
    assert.match(apiKey.id, /^key_[a-f0-9-]+$/);
    const key = 'key:' + apiKey.id;
    sql([["CREATE TABLE test_container_rate_changes(key TEXT)", []],
      [`CREATE TRIGGER test_container_rate_insert AFTER INSERT ON vv_rate_limits WHEN NEW.key='${key}' OR NEW.key LIKE 'login:%' BEGIN INSERT INTO test_container_rate_changes VALUES(NEW.key); END`, []],
      [`CREATE TRIGGER test_container_rate_update AFTER UPDATE ON vv_rate_limits WHEN NEW.key='${key}' OR NEW.key LIKE 'login:%' BEGIN INSERT INTO test_container_rate_changes VALUES(NEW.key); END`, []]]);
    observer = true;
    const statuses = await Promise.all(Array.from({ length: 20 }, async () => {
      const r = await fetch(origin + '/api/v1/mailboxes', { headers: { Authorization: 'Bearer ' + apiKey.key, Connection: 'close' }, signal: AbortSignal.timeout(60000) });
      await r.arrayBuffer(); return r.status;
    }));
    assert.equal(statuses.filter(s => s === 200).length, 5); assert.equal(statuses.filter(s => s === 429).length, 15);
    const before = sql([['SELECT * FROM vv_rate_limits WHERE key=?', [key]], ['SELECT count(*) n FROM test_container_rate_changes', []]]);
    assert.equal(before[0][0].count, 5); assert.equal(before[1][0].n, 5);
    await Promise.all(Array.from({ length: 30 }, () => request('/api/v1/mailboxes', { owner: false, expected: 429, headers: { Authorization: 'Bearer ' + apiKey.key } })));
    assert.deepEqual(sql([['SELECT * FROM vv_rate_limits WHERE key=?', [key]], ['SELECT count(*) n FROM test_container_rate_changes', []]]), before);
    evidence.concurrent_admitted = 5; evidence.concurrent_rejected = 15; evidence.additional_rejected = 30; evidence.rejected_counter_mutations = 0;
    sql([['UPDATE vv_rate_limits SET window=window-60000 WHERE key=?', [key]]]);
    await request('/api/v1/mailboxes', { owner: false, headers: { Authorization: 'Bearer ' + apiKey.key } });
    assert.equal(sql([['SELECT count FROM vv_rate_limits WHERE key=?', [key]]])[0][0].count, 1);
  });
  await record('Global login cap rejects before IP allocation and preserves every login counter', async () => {
    const now = await serverTimeAwayFromBoundary(300, 30);
    oldGlobal = sql([["SELECT * FROM vv_rate_limits WHERE key='login:global'", []]])[0][0];
    sql([["INSERT INTO vv_rate_limits VALUES('login:global',?,30) ON CONFLICT(key) DO UPDATE SET window=excluded.window,count=30", [Math.floor(now / 300000) * 300000]]]);
    loginChanged = true;
    const snapshot = () => sql([["SELECT * FROM vv_rate_limits WHERE key LIKE 'login:%' ORDER BY key", []], ['SELECT count(*) n FROM test_container_rate_changes', []]]);
    const before = snapshot();
    for (let i = 0; i < 15; i++) await request('/auth/login', { method: 'POST', owner: false, expected: 429,
      headers: { 'CF-Connecting-IP': '198.51.100.' + i, 'X-Forwarded-For': '198.51.100.' + i }, body: { password: 'synthetic-invalid-password' } });
    assert.deepEqual(snapshot(), before); evidence.login_rejected = 15; evidence.login_counter_mutations = 0;
    // Node ignores spoofed IP headers; Worker rotating-IP behavior is covered by workerd tests.
    evidence.node_ignores_untrusted_forwarded_ips = true;
    restoreLogin();
  });
  await record('Revoke temporary API key, logout and healthy Docker status', async () => {
    await request('/api/v1/api-keys/' + apiKey.id, { method: 'DELETE' });
    await request('/api/v1/mailboxes', { owner: false, expected: 401, headers: { Authorization: 'Bearer ' + apiKey.key } });
    apiKey = undefined;
    await request('/auth/logout', { method: 'POST', body: {} });
    await request('/auth/session', { expected: 401 }); cookie = '';
    assert.equal(project('docker inspect --format "{{.State.Health.Status}}" project-verify-1').trim(), 'healthy');
  });
  evidence.passed = true;
} catch (error) { evidence.passed = false; evidence.failedStep = error.message; process.exitCode = 1; }
finally {
  try {
    restoreLogin();
    if (observer) sql([['DROP TRIGGER IF EXISTS test_container_rate_insert', []], ['DROP TRIGGER IF EXISTS test_container_rate_update', []], ['DROP TABLE test_container_rate_changes', []]]);
    if (apiKey && cookie) await request('/api/v1/api-keys/' + apiKey.id, { method: 'DELETE' });
    if (cookie) await request('/auth/logout', { method: 'POST', body: {} });
  } catch { evidence.cleanup_failed = true; evidence.passed = false; process.exitCode = 1; }
  await writeFile(output, JSON.stringify(evidence, null, 2) + '\n'); console.log(JSON.stringify(evidence));
}
