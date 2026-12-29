import { Hono } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import ipaddr from 'ipaddr.js';
import type { App } from '../types';
import { assert, readJsonObject, readOptionalJsonObject } from '../errors';
import { randomToken, sha256, verifyPassword } from './crypto';
import { authenticate, checkRateLimit, rateLimit, requireOwner, audit } from './access';
import { verifySecondFactor } from './second-factor';
import { verifyOwnerFactor } from './owner-factor';

// Collapse IPv6 addresses to their /64 prefix so a single /64 allocation cannot
// rotate interface identifiers to evade the per-IP limit and exhaust login:global.
function normalizeClientRateKey(ip: string): string {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  try {
    const parsed = ipaddr.process(cleaned);
    if (parsed.kind() === 'ipv4') return parsed.toString();
    const parts = (parsed as ipaddr.IPv6).parts;
    return `${parts.slice(0, 4).map(p => p.toString(16)).join(':')}::/64`;
  } catch {
    return cleaned.toLowerCase();
  }
}

export const authRoutes = new Hono<App>();
authRoutes.post('/login', async c => {
  assert(c.req.header('Origin') === c.env.APP_ORIGIN, 'csrf', '请求来源无效', 403);
  const ip = normalizeClientRateKey(c.req.header('CF-Connecting-IP') || 'local');
  // 1) Read-only check on login:global prevents rotating IPs from adding new
  //    rows once the global cap is full (0 writes).
  // 2) Per-IP cap runs before incrementing login:global so one abusive IP
  //    cannot consume the global budget and lock out the owner elsewhere.
  await checkRateLimit(c.env, 'login:global', 30, 300);
  await rateLimit(c.env, `login:${await sha256(ip)}`, 10, 300);
  await rateLimit(c.env, 'login:global', 30, 300);
  const body = await readJsonObject<{ password: string; totp?: string; recovery_code?: string }>(c.req);
  assert(typeof body.password === 'string' && body.password.length <= 1024, 'invalid_input', '请输入密码');
  assert(body.totp === undefined || (typeof body.totp === 'string' && body.totp.length <= 32), 'invalid_input', '动态码格式无效');
  assert(body.recovery_code === undefined || (typeof body.recovery_code === 'string' && body.recovery_code.length <= 256), 'invalid_input', '恢复码格式无效');
  const owner = await c.env.DB.prepare('SELECT password_hash,login_totp FROM vv_owner WHERE id=1').first<{ password_hash: string; login_totp: string | null }>();
  assert(owner, 'setup_required', '请通过部署工具初始化所有者', 503);
  const passwordOk = await verifyPassword(body.password, owner.password_hash);
  if (!passwordOk) {
    await audit(c.env, 'owner', 'login', null, 'denied');
    assert(false, 'invalid_credentials', '登录凭据无效', 401);
  }
  try { await verifySecondFactor(c.env, owner.login_totp, body.totp, body.recovery_code); }
  catch (e) { await audit(c.env, 'owner', 'login', '2fa', 'denied'); throw e; }
  const token = randomToken(), csrf = randomToken(), now = Date.now();
  // Login does not count as sensitive-action verification; reauth_at starts at 0.
  await c.env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)')
    .bind(await sha256(token), csrf, now + 86400_000, 0, now).run();
  setCookie(c, 'vv_session', token, { httpOnly: true, secure: new URL(c.env.APP_ORIGIN).protocol === 'https:', sameSite: 'Strict', path: '/', maxAge: 86400 });
  await audit(c.env, 'owner', 'login', null);
  return c.json({ status: 'ok', csrf, server_time: new Date().toISOString() });
});
authRoutes.use('*', authenticate);
authRoutes.get('/session', c => {
  requireOwner(c.get('principal'));
  return c.json({ csrf: c.get('principal').csrf, server_time: new Date().toISOString() });
});
authRoutes.post('/logout', async c => {
  requireOwner(c.get('principal'));
  await c.env.DB.prepare('DELETE FROM vv_sessions WHERE hash=?').bind(c.get('principal').id).run();
  deleteCookie(c, 'vv_session', { path: '/' });
  return c.json({ status: 'ok' });
});
authRoutes.post('/reauth', async c => {
  const p = c.get('principal'); requireOwner(p);
  await rateLimit(c.env, `reauth:${p.id}`, 10, 300);
  await rateLimit(c.env, 'owner_factor:global', 20, 300);
  const body = await readOptionalJsonObject<{ password?: string; totp?: string; recovery_code?: string }>(c.req);
  let method: 'totp' | 'password';
  try { method = await verifyOwnerFactor(c.env, body); }
  catch (e) { await audit(c.env, 'owner', 'reauthenticate', null, 'denied'); throw e; }
  await c.env.DB.prepare('UPDATE vv_sessions SET reauth_at=? WHERE hash=?').bind(Date.now(), p.id).run();
  await audit(c.env, 'owner', 'reauthenticate', method);
  return c.json({ status: 'ok', method });
});
