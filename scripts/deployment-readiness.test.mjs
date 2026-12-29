import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDeployment, validateReadinessConfig } from './lib/deployment-readiness.mjs';
const input = { origin: 'https://verify.example.org', owner_password: 'synthetic-password-PRIVATE' };
function server({ failPath, badLogin, noStore = true, logoutFailure = false } = {}) {
  const calls = []; let loggedIn = false;
  return { calls, fetch: async (url, options) => {
    const path = new URL(url).pathname; calls.push({ path, ...options });
    assert.equal(new URL(url).origin, input.origin); assert.equal(options.redirect, 'error');
    if (path === failPath) throw new Error('network ' + input.owner_password);
    let status = 200, data = {}, cookie;
    if (path === '/health') data = { status: 'ok' };
    else if (path === '/auth/login') { loggedIn = true; data = { status: 'ok', csrf: 'PRIVATE-csrf' }; cookie = 'vv_session=PRIVATE-session; HttpOnly; Secure; SameSite=Strict'; }
    else if (path === '/auth/logout') {
      if (!options.headers['X-CSRF-Token']) status = 403;
      else if (logoutFailure) status = 500;
      else loggedIn = false;
    } else if (path === '/auth/session') { status = loggedIn ? 200 : 401; data = { csrf: 'PRIVATE-csrf', server_time: new Date().toISOString() }; }
    else if (!loggedIn) status = 401;
    else if (path.endsWith('readiness-route-does-not-exist')) status = 404;
    else if (path === '/api/v1/settings') data = { domains: ['PRIVATE.example.org'], mail_ttl_seconds: 300 };
    else if (path === '/api/v1/security') data = { totp_enabled: true };
    else if (path === '/api/v1/rules/test') data = { code: '654321', saved: false };
    else if (['/api/v1/mailboxes', '/api/v1/outlook/accounts', '/api/v1/imap/accounts', '/api/v1/url-sources', '/api/v1/otp/entries', '/api/v1/rules'].includes(path)) data = { items: [{ email: 'PRIVATE@example.org', secret: 'PRIVATE-secret' }] };
    else status = 404;
    return new Response(path === '/auth/login' && badLogin ? '<invalid PRIVATE-response>' : JSON.stringify(data), {
      status, headers: { ...(noStore ? { 'Cache-Control': 'no-store' } : {}), ...(cookie ? { 'Set-Cookie': cookie } : {}) }
    });
  } };
}
test('successful readiness covers management, CSRF and revocation without source fetch or secret reports', async () => {
  const fixture = server(), result = await checkDeployment({ ...input, totp: '123456' }, fixture.fetch);
  assert.equal(result.passed, true); assert.equal(result.session_revoked, true);
  assert.equal(result.configured_domain_count, 1);
  assert.equal(JSON.parse(fixture.calls.find(c => c.path === '/auth/login').body).totp, '123456');
  assert.equal(fixture.calls.some(c => /refresh|export|\/next$|\/code$/.test(c.path)), false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|123456|654321/);
});
test('management network failure still revokes session and never reports provider exception text', async () => {
  const fixture = server({ failPath: '/api/v1/imap/accounts' });
  const result = await checkDeployment(input, fixture.fetch);
  assert.equal(result.passed, false); assert.equal(result.session_revoked, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});
test('malformed login JSON with cookie recovers CSRF via session to clean up', async () => {
  const fixture = server({ badLogin: true }); const result = await checkDeployment(input, fixture.fetch);
  assert.equal(result.passed, false); assert.equal(result.session_revoked, true);
  assert.equal(fixture.calls.filter(c => c.path === '/auth/logout').length, 1);
});
test('missing no-store or failed logout cannot produce a green report', async () => {
  for (const options of [{ noStore: false }, { logoutFailure: true }]) {
    const fixture = server(options), result = await checkDeployment(input, fixture.fetch);
    assert.equal(result.passed, false);
    if (options.logoutFailure) assert.equal(result.session_revoked, false);
  }
});
test('invalid target/secret settings fail before network, localhost HTTP remains supported', async () => {
  for (const origin of ['http://verify.example.org', 'https://user:pass@verify.example.org', input.origin + '/path', input.origin + '/', input.origin + '?key=secret']) {
    let calls = 0; await assert.rejects(checkDeployment({ ...input, origin }, async () => { calls++; })); assert.equal(calls, 0);
  }
  assert.equal(validateReadinessConfig({ ...input, origin: 'http://127.0.0.1:3000' }).origin, 'http://127.0.0.1:3000');
  assert.throws(() => validateReadinessConfig({ ...input, totp: '123456', recovery_code: 'recovery' }));
});
test('one-use recovery code is forwarded only to login, never evidence', async () => {
  const fixture = server(), result = await checkDeployment({ ...input, recovery_code: 'PRIVATE-recovery' }, fixture.fetch);
  assert.equal(result.passed, true);
  assert.equal(JSON.parse(fixture.calls.find(c => c.path === '/auth/login').body).recovery_code, 'PRIVATE-recovery');
  assert.equal(fixture.calls.filter(c => c.body?.includes('PRIVATE-recovery')).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});
test('totp_secret generates a 6-digit code for login and never leaks into evidence', async () => {
  const fixture = server(), secret = 'JBSWY3DPEHPK3PXP';
  const result = await checkDeployment({ ...input, totp_secret: secret }, fixture.fetch);
  assert.equal(result.passed, true);
  assert.match(JSON.parse(fixture.calls.find(c => c.path === '/auth/login').body).totp, /^\d{6}$/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
});

test('real HTTP redirect on login never forwards the password or retries login', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  let targetCalls = 0, loginCalls = 0;
  const target = createServer((_req, res) => { targetCalls++; res.end('{}'); });
  target.listen(0, '127.0.0.1'); await once(target, 'listening');
  const originServer = createServer((req, res) => {
    req.resume();
    if (req.url === '/auth/login') {
      loginCalls++;
      res.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/collect` }); res.end();
    } else {
      res.writeHead(req.url === '/health' ? 200 : 401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'ok' }));
    }
  });
  originServer.listen(0, '127.0.0.1'); await once(originServer, 'listening');
  try {
    const result = await checkDeployment({ ...input, origin: `http://127.0.0.1:${originServer.address().port}` });
    assert.equal(result.passed, false); assert.equal(loginCalls, 1); assert.equal(targetCalls, 0);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|collect/);
  } finally {
    originServer.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise(r => originServer.close(r)), new Promise(r => target.close(r))]);
  }
});
test('known authentication failures are actionable; arbitrary provider strings never enter reports', async () => {
  for (const code of ['second_factor_required', 'PRIVATE-secret']) {
    const base = server();
    const result = await checkDeployment(input, (url, options) => new URL(url).pathname === '/auth/login'
      ? Promise.resolve(Response.json({ error: { code, message: 'PRIVATE-secret' } }, {status:401,headers:{'Cache-Control':'no-store'}}))
      : base.fetch(url, options));
    assert.equal(result.passed, false);
    const login = result.checks.find(c=>c.operation==='/auth/login');
    assert.equal(login.error_code,code==='second_factor_required'?code:undefined);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  }
});

test('multi Set-Cookie headers with __cf_bm before vv_session authenticate and revoke cleanly', async () => {
  const base = server();
  const result = await checkDeployment(input, async (url, options) => {
    const res = await base.fetch(url, options);
    if (new URL(url).pathname === '/auth/login') {
      const headers = new Headers(res.headers);
      headers.delete('set-cookie');
      headers.append('Set-Cookie', '__cf_bm=edge-bot; Path=/; Secure; SameSite=None');
      headers.append('Set-Cookie', 'vv_session=PRIVATE-multi-sess; HttpOnly; Secure; SameSite=Strict');
      return new Response(await res.text(), { status: res.status, headers });
    }
    return res;
  });
  assert.equal(result.passed, true);
  assert.equal(result.session_revoked, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|__cf_bm/);
});
