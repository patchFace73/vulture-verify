// Each test owns a loopback server, an empty store and disposable synthetic secrets.
// Exercise the built CLI and HTTP API without opening the database or importing app code.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export async function localRuntime(t) {
  const root = await mkdtemp(join(tmpdir(), 'vv-e2e-'));
  let child;
  async function stop() {
    if (!child) return;
    const server = child;
    child = undefined;
    assert.equal(server.exitCode, null, 'runtime exited unexpectedly');
    const closed = once(server, 'exit');
    server.kill('SIGTERM');
    const [code] = await closed;
    assert.equal(code, 0);
  }
  t.after(async () => {
    try { await stop(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });

  const host = '127.0.0.1';
  const socket = createServer().listen(0, host);
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = `http://${host}:${port}`;
  const env = {
    PATH: process.env.PATH, HOST: host, PORT: String(port), APP_ORIGIN: origin,
    DOMAINS: '["example.test"]', CATCH_ALL: 'create', DATA_DIR: join(root, 'data'),
    ASSETS_DIR: resolve('frontend/dist'), MIGRATIONS_DIR: resolve('db/migrations'),
    MASTER_KEY_FILE: join(root, 'master'), OWNER_PASSWORD_FILE: join(root, 'password'),
    INGEST_TOKEN_FILE: join(root, 'ingest')
  };
  const password = randomUUID(), token = randomBytes(32).toString('hex');
  await writeFile(env.MASTER_KEY_FILE, randomBytes(32).toString('hex'), { mode: 0o600 });
  await writeFile(env.OWNER_PASSWORD_FILE, password, { mode: 0o600 });
  await writeFile(env.INGEST_TOKEN_FILE, token, { mode: 0o600 });
  function cli(...args) {
    return execFileSync(process.execPath, ['runtime/dist/cli.mjs', ...args], {
      env, encoding: 'utf8', stdio: 'pipe', timeout: 15000
    });
  }
  async function start(options = {}) {
    assert.equal(child, undefined);
    child = spawn(process.execPath, ['runtime/dist/server.mjs'], {
      env: { ...env, ...options }, stdio: ['ignore', 'pipe', 'inherit']
    });
    const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(10000) });
    for await (const line of lines) {
      if (line.includes('listening')) return;
    }
    assert.fail('runtime failed to start within 10s');
  }
  async function request(path, init, expected = 200) {
    const res = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(10000), ...init });
    assert.equal(res.status, expected, `${init.method || 'GET'} ${path} returned ${res.status}, expected ${expected}`);
    return res;
  }
  function client(auth) {
    return async (path, { method, body, status, headers, raw = false } = {}) => {
      const res = await request(path.startsWith('/auth/') ? path : '/api/v1' + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: { ...auth, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
      }, status);
      assert.match(res.headers.get('cache-control') || '', /no-store/);
      return raw ? res.text() : res.json();
    };
  }
  async function login() {
    const res = await request('/auth/login', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    const { csrf } = await res.json();
    return client({ Origin: origin, Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': csrf });
  }
  async function deliver(prefix, raw, { received = Date.now(), id = randomUUID(), status } = {}) {
    const res = await request('/internal/ingest', { method: 'POST', body: raw, headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'message/rfc822',
      'X-Envelope-To': prefix + '@example.test', 'X-Delivery-Id': id, 'X-Received-At': String(received)
    } }, status);
    return res.json();
  }
  cli('init');
  return { root, env, start, stop, cli, login, deliver, request, client, password };
}

export async function workspace(t) {
  const runtime = await localRuntime(t);
  await runtime.start();
  const api = await runtime.login();
  return { ...runtime, api };
}
