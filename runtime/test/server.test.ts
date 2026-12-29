import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { SqliteDatabase } from '../src/sqlite';
import { FileBucket } from '../src/objects';
import { stage, deliver as bridgeDeliver, type BridgeEnv } from '../../bridge/src/worker';
async function freePort() { const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening'); const port = (socket.address() as { port: number }).port; await new Promise<void>(resolve => socket.close(() => resolve())); return port; }
async function stop(child: ChildProcess) { if (child.exitCode !== null) return; child.kill('SIGTERM'); await once(child, 'exit'); }
async function command(file: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [file, ...args], { env, stdio: ['ignore','pipe','pipe'] }); let output = ''; child.stdout!.on('data', bytes => output += bytes); child.stderr!.on('data', bytes => output += bytes);
  const [code] = await once(child, 'exit'); assert.equal(code, 0, output);
}
test('Built Node HTTP runtime: offline owner, same-origin assets, auth/CSRF, trusted mail ingestion, expiry, HOTP, graceful restart and persistence', { timeout: 25000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vv-http-')), port = await freePort(), origin = `http://127.0.0.1:${port}`;
  await writeFile(join(root, 'master'), '1'.repeat(64), { mode: 0o600 }); await writeFile(join(root, 'password'), 'synthetic-local-password', { mode: 0o600 }); await writeFile(join(root, 'ingest'), '2'.repeat(64), { mode: 0o600 });
  const env = { ...process.env, DATA_DIR: join(root, 'data'), MASTER_KEY_FILE: join(root, 'master'), OWNER_PASSWORD_FILE: join(root, 'password'), INGEST_TOKEN_FILE: join(root, 'ingest'), APP_ORIGIN: origin, DOMAINS: '["example.com"]', CATCH_ALL: 'create', MIN_ADDRESS_LEN: '3', MAX_ADDRESS_LEN: '20', ADDRESS_CHARSET: 'abcdefghijklmnopqrstuvwxyz0123456789-', MIGRATIONS_DIR: resolve('../db/migrations'), ASSETS_DIR: resolve('../frontend/dist'), PORT: String(port), HOST: '127.0.0.1' };
  let child: ChildProcess | undefined, errors = '';
  async function start() {
    child = spawn(process.execPath, ['dist/server.mjs'], { env, stdio: ['ignore','pipe','pipe'] }); child.stderr!.on('data', bytes => errors += bytes);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server readiness timeout: ' + errors)), 5000);
      child!.stdout!.on('data', bytes => { if (String(bytes).includes('listening')) { clearTimeout(timer); resolve(); } });
      child!.once('exit', code => { clearTimeout(timer); reject(new Error('Server exited ' + code + ': ' + errors)); });
    });
  }
  try {
    await command('dist/cli.mjs', ['init'], env); await start();
    assert.equal((await (await fetch(origin + '/health')).json() as any).runtime, 'node');
    assert.equal((await fetch(origin + '/health', { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(origin + '/health', { method: 'POST' })).status, 405);
    const domainPage = await fetch(origin + '/domain');
    assert.ok(Number(domainPage.headers.get('content-length')) > 0);
    assert.match(await domainPage.text(), /<html/);
    // Oversize chunked request returns HTTP 413 JSON instead of resetting the socket.
    const chunkStream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 7; i++) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      }
    });
    const oversize = await fetch(origin + '/api/v1/mailboxes', { method: 'POST', headers: { Origin: origin }, body: chunkStream, duplex: 'half' } as RequestInit);
    assert.equal(oversize.status, 413);
    assert.equal((await oversize.json() as any).error?.code, 'body_too_large');
    assert.equal((await fetch(origin + '/api/v1/mailboxes')).status, 401);
    const login = await fetch(origin + '/auth/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': 'fake-client' }, body: JSON.stringify({ password: 'synthetic-local-password' }) });
    assert.equal(login.status, 200, await login.clone().text()); const csrf = (await login.json() as any).csrf, cookie = login.headers.get('set-cookie')!.split(';')[0];
    const headers = { Cookie: cookie, Origin: origin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
    const denied = await fetch(origin + '/api/v1/mailboxes', { method: 'POST', headers: { ...headers, Origin: 'http://attacker.invalid' }, body: '{}' }); assert.equal(denied.status, 403);
    const custom = await fetch(origin + '/api/v1/mailboxes', { method: 'POST', headers, body: JSON.stringify({ prefix: 'custom-name' }) }); assert.equal(custom.status, 201);
    for (const prefix of ['ab', 'a'.repeat(21), 'with.dot']) { const rejected = await fetch(origin + '/api/v1/mailboxes', { method: 'POST', headers, body: JSON.stringify({ prefix }) }); assert.equal(rejected.status, 400); }
    const received = Date.now() - 1000, raw = 'From: sender@example.com\r\nSubject: Node runtime\r\n\r\nYour code is 654321';
    const deliver = (date: number, token = '2'.repeat(64)) => fetch(origin + '/internal/ingest', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'node@example.com', 'X-Delivery-Id': 'node-http-delivery-01', 'X-Received-At': String(date) }, body: raw });
    assert.equal((await deliver(received, 'wrong')).status, 401);
    const delivery = await deliver(received); assert.equal(delivery.status, 200, await delivery.clone().text()); const message = await delivery.json() as any;
    const retry = await (await deliver(Date.now())).json() as any; assert.equal(retry.received_at, message.received_at);
    const boxes = await (await fetch(origin + '/api/v1/mailboxes', { headers })).json() as any; const box = boxes.items.find((item: any) => item.address === 'node@example.com');
    const code = await (await fetch(origin + `/api/v1/mailboxes/${box.id}/code`, { headers })).json() as any; assert.equal(code.code, '654321');
    const expired = await fetch(origin + '/internal/ingest', { method: 'POST', headers: { Authorization: 'Bearer ' + '2'.repeat(64), 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'expired@example.com', 'X-Delivery-Id': 'expired-delivery-0001', 'X-Received-At': String(Date.now() - 400000) }, body: raw });
    assert.equal(expired.status, 200);
    const historical = await (await fetch(origin + '/api/v1/code?address=expired@example.com', { headers })).json() as any; assert.equal(historical.code, null);
    const original = await (await fetch(origin + `/api/v1/messages/${message.message_id}/raw`, { headers })).text(); assert.equal(original, raw);
    // Disable mailbox: ack-lost duplicate delivery stays idempotent (200 ok), while
    // a fresh delivery with a large unread stream cleanly receives 422 JSON via lingerClose.
    assert.equal((await fetch(origin + `/api/v1/mailboxes/${box.id}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) })).status, 200);
    const dupDisabled = await deliver(Date.now());
    assert.equal(dupDisabled.status, 200);
    assert.equal((await dupDisabled.json() as any).message_id, message.message_id);
    const largeStream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 4; i++) controller.enqueue(new Uint8Array(64 * 1024).fill(65));
        controller.close();
      }
    });
    const rejectedLarge = await fetch(origin + '/internal/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + '2'.repeat(64), 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'node@example.com', 'X-Delivery-Id': 'disabled-large-01', 'X-Received-At': String(Date.now()) },
      body: largeStream, duplex: 'half'
    } as RequestInit);
    assert.equal(rejectedLarge.status, 422);
    const rejBody = await rejectedLarge.json() as any;
    assert.equal(rejBody.status, 'rejected');
    assert.equal(rejBody.permanent, true);
    assert.equal(rejBody.code, 'recipient_rejected');
    assert.equal((await fetch(origin + `/api/v1/mailboxes/${box.id}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: true }) })).status, 200);
    // Drive the bridge through an actual HTTP Node ingest, including a lost ACK
    // after Node commits. Only the configured HTTPS transport is translated to
    // localhost; all receiver authentication/storage/API code runs unchanged.
    const bridgeDb = new SqliteDatabase(join(root, 'bridge.sqlite')); bridgeDb.migrate(resolve('../bridge/migrations'));
    const bridgeBucket = new FileBucket(join(root, 'bridge-objects')); await bridgeBucket.init();
    const bridgeEnv = { DB: bridgeDb, BUCKET: bridgeBucket, DOMAINS: ['example.com'], INGEST_URL: 'https://synthetic-node.tld/internal/ingest', INGEST_TOKEN: '2'.repeat(64) } as unknown as BridgeEnv;
    const nativeFetch = globalThis.fetch; let lostAck = true, attempts = 0;
    try {
      const bridgedAt = Date.now() - 400000, { id } = await stage(bridgeEnv, 'bridge@example.com', new TextEncoder().encode(raw), bridgedAt);
      globalThis.fetch = async (url, options) => {
        assert.equal(url, bridgeEnv.INGEST_URL); attempts++;
        const reply = await nativeFetch(origin + '/internal/ingest', options);
        assert.equal(reply.status, 200, await reply.clone().text());
        if (lostAck) { lostAck = false; await reply.body?.cancel(); throw new Error('synthetic lost acknowledgement'); }
        return reply;
      };
      await bridgeDeliver(bridgeEnv, id);
      assert.equal((await bridgeDb.prepare('SELECT state FROM bridge_deliveries WHERE id=?').bind(id).first<any>())!.state, 'ready');
      await stage(bridgeEnv, 'bridge@example.com', new TextEncoder().encode(raw), Date.now());
      await bridgeDeliver(bridgeEnv, id, Date.now() + 6000);
      assert.equal(attempts, 2);
      assert.equal((await bridgeDb.prepare('SELECT state FROM bridge_deliveries WHERE id=?').bind(id).first<any>())!.state, 'delivered');
      const bridged = await (await nativeFetch(origin + '/api/v1/code?address=bridge@example.com', { headers })).json() as any;
      assert.equal(bridged.code, null, 'Retry must never make historical mail current');
      assert.equal(await bridgeBucket.get(`deliveries/${id}.eml`), null);
      const list = await (await nativeFetch(origin + '/api/v1/mailboxes', { headers })).json() as any;
      const bridgeBox = list.items.find((item: any) => item.address === 'bridge@example.com');
      const messages = await (await nativeFetch(origin + `/api/v1/mailboxes/${bridgeBox.id}/messages`, { headers })).json() as any;
      assert.equal(messages.items.length, 1); assert.equal(messages.items[0].received_at, bridgedAt);
    } finally { globalThis.fetch = nativeFetch; bridgeDb.close(); }
    const created = await fetch(origin + '/api/v1/otp/entries', { method: 'POST', headers, body: JSON.stringify({ name: 'Node HOTP', kind: 'hotp', secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' }) }); assert.equal(created.status, 201, await created.clone().text()); const entry = await created.json() as any;
    const issued = await (await fetch(origin + `/api/v1/otp/${entry.id}/next`, { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'node-request-0001' } })).json() as any; assert.equal(issued.code, '755224');
    await stop(child!); await start();
    const persisted = await (await fetch(origin + `/api/v1/otp/${entry.id}/next`, { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'node-request-0001' } })).json() as any; assert.equal(persisted.code, issued.code); assert.equal(persisted.replayed, true);
    const next = await (await fetch(origin + `/api/v1/otp/${entry.id}/next`, { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'node-request-0002' } })).json() as any; assert.equal(next.code, '287082');
    await stop(child!);
    await command('dist/cli.mjs', ['backup', join(root, 'snapshot')], env);
    const manifest = JSON.parse(await readFile(join(root, 'snapshot/manifest.json'), 'utf8'));
    assert.deepEqual(manifest.configuration.address_policy, { min: 3, max: 20, alphabet: env.ADDRESS_CHARSET });
  } finally { if (child) await stop(child); await rm(root, { recursive: true, force: true }); }
});

test('Node server does not leak inFlight slots or permanently lock 503 after 70 aborted requests', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vv-abort-')), port = await freePort(), origin = `http://127.0.0.1:${port}`;
  await writeFile(join(root, 'master'), '1'.repeat(64), { mode: 0o600 });
  await writeFile(join(root, 'password'), 'synthetic-local-password', { mode: 0o600 });
    const env = {
      ...process.env, DATA_DIR: join(root, 'data'), MASTER_KEY_FILE: join(root, 'master'), OWNER_PASSWORD_FILE: join(root, 'password'),
      APP_ORIGIN: origin, DOMAINS: '["example.com"]', CATCH_ALL: 'reject', MIGRATIONS_DIR: resolve('../db/migrations'),
      ASSETS_DIR: resolve('../frontend/dist'), PORT: String(port), HOST: '127.0.0.1', MAX_CONCURRENT_REQUESTS: '64',
      TRUSTED_PROXIES: '127.0.0.1'
    };
  let child: ChildProcess | undefined, errors = '';
  try {
    await command('dist/cli.mjs', ['init'], env);
    child = spawn(process.execPath, ['dist/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr!.on('data', bytes => errors += bytes);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server readiness timeout: ' + errors)), 5000);
      child!.stdout!.on('data', bytes => { if (String(bytes).includes('listening')) { clearTimeout(timer); resolve(); } });
    });
    const http = await import('node:http');
    for (let i = 0; i < 70; i++) {
      await new Promise<void>(resolve => {
        const req = http.request({ host: '127.0.0.1', port, path: '/domain', method: 'GET' });
        req.on('error', () => resolve());
        req.end();
        setImmediate(() => { req.destroy(); resolve(); });
      });
    }
    const health = await fetch(origin + '/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json() as any).status, 'ok');
    // GET with chunked body forces Connection: close to prevent request smuggling.
    const getConn = await new Promise<string | undefined>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', headers: { 'Transfer-Encoding': 'chunked' } }, res => {
        res.resume();
        res.on('end', () => resolve(res.headers.connection));
      });
      req.on('error', reject);
      req.write('x');
      req.end();
    });
    assert.equal(getConn, 'close');
    // clientIp walks right-to-left: dirty leftmost token does not poison edge client IP rate limit.
    for (let i = 0; i < 10; i++) {
      const r = await fetch(origin + '/auth/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Forwarded-For': `garbage-${i}, 203.0.113.99, 127.0.0.1` },
        body: JSON.stringify({ password: 'wrong-password' })
      });
      assert.equal(r.status, 401);
    }
    const limited = await fetch(origin + '/auth/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Forwarded-For': 'other-garbage, 203.0.113.99, 127.0.0.1' },
      body: JSON.stringify({ password: 'wrong-password' })
    });
    assert.equal(limited.status, 429);
    const otherClient = await fetch(origin + '/auth/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Forwarded-For': 'garbage, 203.0.113.100, 127.0.0.1' },
      body: JSON.stringify({ password: 'wrong-password' })
    });
    assert.equal(otherClient.status, 401);
  } finally { if (child) await stop(child); await rm(root, { recursive: true, force: true }); }
});
