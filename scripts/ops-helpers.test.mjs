import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { totpAt, nextTotpCode, extractSessionCookie } from './lib/totp.mjs';
import { secretToken } from './cloudflare-backup-common.mjs';

test('totpAt matches RFC 6238 SHA-1 test vectors and nextTotpCode advances step', async () => {
  // RFC 6238 test secret: ASCII "12345678901234567890" -> Base32
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totpAt(secret, 59_000, { digits: 8 }).code, '94287082');
  assert.equal(totpAt(secret, 1_111_111_109_000, { digits: 8 }).code, '07081804');
  assert.equal(totpAt(secret, 59_000).code, '287082');
  let now = 60_000;
  const slept = [];
  const next = await nextTotpCode(secret, Math.floor(60_000 / 30_000), {
    clock: () => now,
    sleep: async ms => { slept.push(ms); now += ms; }
  });
  assert.equal(slept.length, 1);
  assert.ok(next.step > 2);
});

test('secretToken preserves uppercase and non-hex tokens while enforcing 0600 permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vv-token-'));
  try {
    const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_Token';
    const file = join(dir, 'token');
    await writeFile(file, token + '\n', { mode: 0o600 });
    assert.equal(await secretToken(file), token);

    const weak = join(dir, 'weak');
    await writeFile(weak, 'short', { mode: 0o600 });
    await assert.rejects(() => secretToken(weak), /32–512/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rotate-master-key refuses single-shot totp or recovery_code without separate reauth factor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vv-rotate-'));
  try {
    const cfg = join(dir, 'cfg.json');
    await writeFile(cfg, JSON.stringify({ origin: 'https://example.invalid', owner_password: 'synthetic-password', recovery_code: 'once-only-code' }), { mode: 0o600 });
    const res = spawnSync(process.execPath, ['scripts/rotate-master-key.mjs', '--config', cfg], { encoding: 'utf8' });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /cannot reuse the same TOTP step or recovery code/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractSessionCookie selects vv_session past __cf_bm; rotate-master-key stops promptly when >5000 rows fail across cycles', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { spawn } = await import('node:child_process');
  const headers = new Headers();
  headers.append('Set-Cookie', '__cf_bm=edge; Path=/; Secure; SameSite=None');
  headers.append('Set-Cookie', 'vv_session=real-sess; HttpOnly; Secure; SameSite=Strict');
  assert.deepEqual(extractSessionCookie(headers), {
    cookie: 'vv_session=real-sess',
    header: 'vv_session=real-sess; HttpOnly; Secure; SameSite=Strict'
  });

  let rewrapCalls = 0;
  const srv = createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/auth/login') {
      res.appendHeader('Set-Cookie', '__cf_bm=edge; Path=/; SameSite=None');
      res.appendHeader('Set-Cookie', 'vv_session=sess-tok; HttpOnly; SameSite=Strict');
      res.end(JSON.stringify({ status: 'ok', csrf: 'csrf-tok' }));
    } else if (req.url === '/auth/reauth' || req.url === '/auth/logout') {
      res.end(JSON.stringify({ status: 'ok' }));
    } else if (req.url === '/api/v1/security/keys') {
      res.end(JSON.stringify({ previous_key_configured: false, total_not_current: 5001 }));
    } else if (req.url === '/api/v1/security/keys/rewrap') {
      rewrapCalls++;
      if (rewrapCalls % 2 === 1) {
        res.end(JSON.stringify({ scan_exhausted: true, failed_total: 5000, rewrapped_total: 0, remaining: 5001, cursors: { credentials: ['2026', 'id1'] } }));
      } else {
        res.end(JSON.stringify({ scan_exhausted: false, failed_total: 1, rewrapped_total: 0, remaining: 5001, cursors: { credentials: ['', ''] } }));
      }
    } else {
      res.statusCode = 404; res.end('{}');
    }
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'vv-rot-loop-'));
  try {
    const port = srv.address().port;
    const cfg = join(dir, 'cfg.json');
    await writeFile(cfg, JSON.stringify({ origin: `http://127.0.0.1:${port}`, owner_password: 'synthetic-owner-password' }), { mode: 0o600 });
    const child = spawn(process.execPath, ['scripts/rotate-master-key.mjs', '--config', cfg], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', d => stderr += d);
    const [code] = await once(child, 'exit');
    assert.equal(code, 1);
    assert.equal(rewrapCalls, 2);
    assert.match(stderr, /Do NOT remove MASTER_KEY_PREVIOUS/);
  } finally {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('validation CLIs select only vv_session from multiple cookies and forward CSRF', async t => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { spawn } = await import('node:child_process');
  const { mkdir } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const cwd = await mkdtemp(join(tmpdir(), 'vv-validation-'));
  const calls = [];
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/auth/login') {
      res.setHeader('Set-Cookie', ['__cf_bm=edge; Path=/', 'vv_session=synthetic; HttpOnly; Path=/']);
      return res.end(JSON.stringify({ csrf: 'synthetic-csrf' }));
    }
    calls.push([req.url, req.headers.cookie, req.headers['x-csrf-token']]);
    // Stop at the first authenticated operation. No cloud resources are configured.
    res.statusCode = req.url === '/auth/logout' ? 200 : 403;
    res.end('{}');
  });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await mkdir(join(cwd, 'artifacts/private'), { recursive: true });
  await mkdir(join(cwd, 'artifacts/tests'), { recursive: true });
  await writeFile(join(cwd, 'artifacts/private/cloudflare-bootstrap.json'), JSON.stringify({
    origin: 'http://127.0.0.1:' + server.address().port, owner_password: 'synthetic-local'
  }));
  for (const [name, operation] of [['source-content', '/api/v1/outlook/accounts'], ['otp-uri-labels', '/auth/reauth'], ['storage-quota', '/auth/logout']]) {
    calls.length = 0;
    const child = spawn(process.execPath, [resolve('scripts/validate-' + name + '.mjs')], {
      cwd, stdio: 'ignore', timeout: 10000, env: { PATH: process.env.PATH }
    });
    // An empty source / denied reauth / available quota cannot pass the probe.
    assert.deepEqual(await once(child, 'exit'), [1, null]);
    assert.deepEqual(calls[0], [operation, 'vv_session=synthetic', 'synthetic-csrf'], name);
    assert.ok(calls.some(([url]) => url === '/auth/logout'), name);
  }
});
