// Isolated restored VM only. Exercises the unmodified production HTTP bundle;
// SQLite failure triggers are scoped to newly created synthetic mailboxes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

const origin = 'http://127.0.0.1:18797';
const output = 'artifacts/tests/container-delete.json';
const evidence = { at: new Date().toISOString(), environment: 'QEMU Alpine / actual Docker Compose', checks: [], hourly_cleanup_observed: false };
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const ssh = command => execFileSync('sh', ['artifacts/private/container-vm/ssh.sh', command], { encoding: 'utf8', timeout: 180000, maxBuffer: 2e6, stdio: ['ignore', 'pipe', 'pipe'] });
const project = command => ssh('cd /mnt/verify/project && ' + command);
const compose = 'docker compose -f compose.yaml -f compose.restore.yaml';
const inContainer = script => JSON.parse(project('docker exec project-verify-1 node --input-type=module -e ' + quote(script)));
function sql(statements) {
  return inContainer(`import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/data/store/verify.sqlite');
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    try {
      const results = ${JSON.stringify(statements)}.map(([query, params]) => db.prepare(query).all(...params));
      console.log(JSON.stringify(results));
    } finally { db.close(); }`);
}
let cookie = '', csrf = '', triggerInstalled = false, target, retained, messages, before, keys, historical;
async function request(path, { method = 'GET', body, expected = 200, auth = true, headers = {}, bytes = false } = {}) {
  // Synchronous SSH probes pause this client's event loop beyond the server's
  // keep-alive timeout. Use a fresh connection; do not retry a mutation blindly.
  const response = await fetch(origin + path, { method, headers: { Origin: origin, Connection: 'close', ...(auth ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  assert.equal(response.status, expected, path.split('?')[0]);
  assert.ok(response.headers.get('cache-control')?.split(',').every(value => value.trim() === 'no-store'));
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
  catch (error) { evidence.checks.push({ name, passed: false, error: error.code || error.name || 'failed',
    cause_code: error.cause?.code, phase: evidence.phase,
    location: error.stack?.split('\n').slice(1).filter(line => line.trim().startsWith('at ')) }); throw new Error(name); }
  finally { await writeFile(output, JSON.stringify(evidence, null, 2) + '\n'); }
}
function snapshot() {
  const ids = [target.id, retained.id];
  return sql([
    ['SELECT * FROM vv_mailboxes WHERE id IN (?,?) ORDER BY id', ids],
    ['SELECT * FROM vv_messages WHERE mailbox_id IN (?,?) ORDER BY id', ids],
    ['SELECT * FROM vv_extractions WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id IN (?,?)) ORDER BY message_id', ids],
    ['SELECT * FROM vv_objects WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id IN (?,?)) ORDER BY key', ids],
    ['SELECT * FROM vv_cleanup_jobs WHERE key IN (SELECT key FROM vv_objects WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id IN (?,?))) ORDER BY key', ids]
  ]);
}
function objectFiles(objectKeys) {
  return inContainer(`import { existsSync, readFileSync } from 'node:fs'; import { createHash } from 'node:crypto';
    console.log(JSON.stringify(${JSON.stringify(objectKeys)}.map(key => {
      const path = '/data/store/objects/' + createHash('sha256').update(key).digest('hex') + '.vvo';
      return { key, exists: existsSync(path), ...(existsSync(path) ? { sha256: createHash('sha256').update(readFileSync(path)).digest('hex') } : {}) };
    })));`);
}
function dropTrigger() {
  if (triggerInstalled) {
    sql([['DROP TRIGGER test_container_delete_fail', []]]);
    triggerInstalled = false;
  }
}
async function content(message) {
  const detail = await request('/api/v1/messages/' + message.message_id);
  assert.equal(detail.received_at, Date.parse(message.received_at));
  assert.ok(detail.text.includes('Full transaction body '.repeat(5000)));
  assert.equal(detail.attachments.length, 1);
  assert.deepEqual(await request('/api/v1/messages/' + message.message_id + '/attachments/' + encodeURIComponent(detail.attachments[0].id), { bytes: true }), Buffer.from([1, 2, 3, 4]));
  const raw = await request('/api/v1/messages/' + message.message_id + '/raw', { bytes: true });
  assert.ok(raw.toString().includes('Subject: Container transaction'));
}
try {
  await record('Current production image and original Compose isolation', async () => {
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
    assert.notEqual(container.Image, 'sha256:7f09f40a5c795e7d790a0cbccbf9f9fb6fd118fbd3837d6552c58fdebc8e4ff0');
    evidence.image = container.Image;
    evidence.bundle_sha256 = inContainer(`import { readFileSync } from 'node:fs'; import { createHash } from 'node:crypto';
      console.log(JSON.stringify(createHash('sha256').update(readFileSync('/app/runtime/dist/server.mjs')).digest('hex')));`);
    assert.match(project('docker exec project-verify-1 sh -c \'test "$(id -u)" = 10001 && ! touch /app/write-probe 2>/dev/null && touch /data/write-probe && rm /data/write-probe && echo permissions-pass\''), /permissions-pass/);
  });
  await record('Health, login, CSRF and persisted historical MIME', async () => {
    await ready(); await request('/api/v1/mailboxes', { auth: false, expected: 401 });
    await request('/auth/login', { method: 'POST', auth: false, body: { password: project('cat .secrets/owner_password').trim() } });
    await request('/api/v1/mailboxes', { method: 'POST', body: {}, headers: { Origin: 'http://attacker.invalid' }, expected: 403 });
    const boxes = await request('/api/v1/mailboxes');
    for (const b of boxes.items.filter(b => b.source === 'domain')) {
      const list = await request('/api/v1/mailboxes/' + b.id + '/messages');
      const m = list.items.find(m => m.subject === 'Container recovery');
      if (m) { historical = { id: m.id, receivedAt: m.received_at }; break; }
    }
    assert.ok(historical);
    const detail = await request('/api/v1/messages/' + historical.id);
    assert.ok(detail.text.includes('Full retained body '.repeat(5000)));
    assert.equal(detail.attachments.length, 1);
  });
  await record('Synthetic HTTP ingestion archives body, MIME and attachments', async () => {
    const runId = Date.now();
    target = await request('/api/v1/mailboxes', { method: 'POST', body: { prefix: 'txn' + runId }, expected: 201 });
    retained = await request('/api/v1/mailboxes', { method: 'POST', body: { prefix: 'keep' + runId }, expected: 201 });
    const token = project('cat .secrets/ingest_token').trim();
    const raw = 'From: sender@example.test\r\nSubject: Container transaction\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=vv\r\n\r\n--vv\r\nContent-Type: text/plain\r\n\r\nYour code is 654321\r\n' + 'Full transaction body '.repeat(5000) + '\r\n--vv\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="test.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAQIDBA==\r\n--vv--';
    messages = [];
    for (const [i, b] of [target, target, retained].entries()) {
      const uniqueRaw = 'Message-ID: <container-transaction-' + runId + '-' + i + '@example.test>\r\n' + raw;
      messages.push(await request('/internal/ingest', { method: 'POST', auth: false, body: uniqueRaw, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'message/rfc822',
        'X-Envelope-To': b.address, 'X-Delivery-Id': 'container-transaction-' + runId + '-' + i, 'X-Received-At': String(Date.now() - 1000) } }));
    }
    for (const m of messages) await content(m);
    before = snapshot(); assert.equal(before[1].length, 3); assert.equal(before[2].length, 3); assert.equal(before[3].length, 9); assert.equal(before[4].length, 0);
    keys = before[3].filter(o => messages.slice(0, 2).some(m => m.message_id === o.message_id)).map(o => o.key);
    assert.equal(keys.length, 6);
    evidence.synthetic_messages = 3; evidence.target_objects = keys.length;
  });
  for (const fault of ['message', 'cleanup_job']) await record('HTTP delete rolls back entire transaction on ' + fault + ' failure', async () => {
    const ids = messages.slice(0, 2).map(m => m.message_id);
    // Values are generated IDs validated before embedding in trigger DDL.
    assert.ok(ids.every(id => /^[a-zA-Z0-9_-]+$/.test(id)));
    const literalIds = ids.map(id => "'" + id + "'").join(',');
    const trigger = fault === 'message'
      ? `CREATE TRIGGER test_container_delete_fail BEFORE UPDATE OF deleted_at ON vv_messages WHEN OLD.id IN (${literalIds}) BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END`
      : `CREATE TRIGGER test_container_delete_fail BEFORE INSERT ON vv_cleanup_jobs WHEN NEW.key IN (SELECT key FROM vv_objects WHERE message_id IN (${literalIds})) BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END`;
    evidence.phase = 'hash objects before fault';
    const objectsBefore = objectFiles(keys); assert.ok(objectsBefore.every(o => o.exists));
    evidence.phase = 'install trigger';
    sql([[trigger, []]]); triggerInstalled = true;
    try {
      evidence.phase = 'HTTP DELETE with injected failure';
      const failure = await request('/api/v1/mailboxes/' + target.id + '?history=delete', { method: 'DELETE', expected: 500 });
      evidence.phase = 'compare rollback';
      assert.equal(failure.error.code, 'internal_error');
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(objectFiles(keys), objectsBefore);
      for (const m of messages) await content(m);
    } finally { dropTrigger(); }
  });
  await record('Same HTTP delete retries successfully and schedules every object', async () => {
    await request('/api/v1/mailboxes/' + target.id + '?history=delete', { method: 'DELETE' });
    const after = snapshot();
    const b = after[0].find(b => b.id === target.id); assert.equal(b.enabled, 0); assert.ok(b.deleted_at);
    assert.deepEqual(after[0].find(b => b.id === retained.id), before[0].find(b => b.id === retained.id));
    assert.deepEqual(after[1].filter(m => m.mailbox_id === retained.id), before[1].filter(m => m.mailbox_id === retained.id));
    for (const original of before[1].filter(m => m.mailbox_id === target.id)) {
      const current = after[1].find(m => m.id === original.id); assert.equal(current.deleted_at, b.deleted_at);
      for (const field of ['received_at', 'created_at', 'ttl_seconds', 'expires_at']) assert.equal(current[field], original[field]);
      assert.ok(!after[2].some(e => e.message_id === original.id));
      const attachment = before[3].find(o => o.message_id === original.id && o.kind === 'attachment');
      assert.ok(attachment);
      for (const path of ['/api/v1/messages/' + original.id, '/api/v1/messages/' + original.id + '/raw', '/api/v1/messages/' + original.id + '/attachments/' + encodeURIComponent(attachment.key)]) await request(path, { expected: 404 });
    }
    assert.deepEqual(after[4].map(j => j.key).sort(), [...keys].sort());
    assert.equal((await request('/api/v1/mailboxes/' + target.id + '/messages')).items.length, 0);
    await request('/api/v1/mailboxes/' + target.id + '/code', { expected: 404 });
    await content(messages[2]);
    evidence.queued_objects = after[4].length;
  });
  await record('Keep history and restart preserve deletion state and pending jobs', async () => {
    await request('/api/v1/mailboxes/' + retained.id + '?history=keep', { method: 'DELETE' });
    await content(messages[2]);
    const beforeRestart = snapshot();
    project(compose + ' restart verify'); await ready();
    assert.deepEqual(snapshot(), beforeRestart);
    await request('/api/v1/mailboxes/' + target.id + '/code', { expected: 404 });
    await request('/api/v1/mailboxes/' + retained.id + '/code', { expected: 404 });
    assert.equal((await request('/api/v1/mailboxes/' + retained.id + '/messages')).items.length, 1);
    await content(messages[2]);
    const previous = await request('/api/v1/messages/' + historical.id);
    assert.equal(previous.received_at, historical.receivedAt); assert.ok(previous.text.includes('Full retained body '.repeat(5000)));
    assert.equal(sql([["SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name='test_container_delete_fail'", []]])[0][0].n, 0);
  });
  await record('Docker health and logout revoke session', async () => {
    for (let i = 0; i < 40; i++) {
      if (project('docker inspect --format "{{.State.Health.Status}}" project-verify-1').trim() === 'healthy') break;
      if (i === 39) throw new Error('healthcheck');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    await request('/auth/logout', { method: 'POST', body: {} });
    await request('/auth/session', { expected: 401 }); cookie = '';
  });
  delete evidence.phase;
  evidence.passed = true;
} catch (error) { evidence.passed = false; evidence.failedStep = error.message; process.exitCode = 1; }
finally {
  try { dropTrigger(); } catch { evidence.trigger_cleanup_failed = true; evidence.passed = false; process.exitCode = 1; }
  if (cookie) {
    try { await request('/auth/logout', { method: 'POST', body: {} }); }
    catch { evidence.logout_cleanup_failed = true; evidence.passed = false; process.exitCode = 1; }
  }
  await writeFile(output, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence));
}
