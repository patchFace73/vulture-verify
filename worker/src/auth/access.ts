import { createMiddleware } from 'hono/factory';
import { getCookie } from 'hono/cookie';
import type { App, Env, Principal } from '../types';
import { assert } from '../errors';
import { sha256 } from './crypto';

export const SCOPES = ['mail:read', 'mail:manage', 'otp:read', 'otp:manage', 'otp:advance', 'credentials:export'];
export async function checkRateLimit(env: Env, key: string, limit: number, seconds = 60): Promise<void> {
  const now = Date.now(), window = Math.floor(now / (seconds * 1000)) * seconds * 1000;
  const row = await env.DB.prepare('SELECT count FROM vv_rate_limits WHERE key=? AND window=?').bind(key, window).first<{ count: number }>();
  if (row && row.count >= limit) {
    const retryAfter = Math.max(1, Math.ceil((window + seconds * 1000 - now) / 1000));
    assert(false, 'rate_limited', '请求过于频繁，请稍后重试', 429, retryAfter);
  }
}
export async function rateLimit(env: Env, key: string, limit: number, seconds = 60): Promise<void> {
  const now = Date.now(), window = Math.floor(now / (seconds * 1000)) * seconds * 1000;
  const row = await env.DB.prepare(`INSERT INTO vv_rate_limits(key,window,count) VALUES(?,?,1)
    ON CONFLICT(key) DO UPDATE SET window=excluded.window,
    count=CASE WHEN window=excluded.window THEN count+1 ELSE 1 END
    WHERE window<>excluded.window OR count<? RETURNING count`).bind(key, window, limit).first<{ count: number }>();
  const retryAfter = Math.max(1, Math.ceil((window + seconds * 1000 - now) / 1000));
  assert(row && row.count <= limit, 'rate_limited', '请求过于频繁，请稍后重试', 429, retryAfter);
}
export const LAST_USED_THROTTLE_MS = 300_000;
export const authenticate = createMiddleware<App>(async (c, next) => {
  const now = Date.now();
  const auth = c.req.header('Authorization');
  let principal: Principal;
  if (auth !== undefined) {
    assert(auth.startsWith('Bearer ') && auth.length < 256, 'unauthorized', 'API Key 无效', 401);
    const row = await c.env.DB.prepare(`SELECT id,scopes,mailbox_ids,rate_limit,last_used_at FROM vv_api_keys WHERE hash=? AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at>?)`).bind(await sha256(auth.slice(7)), now).first<{
        id: string; scopes: string; mailbox_ids: string | null; rate_limit: number; last_used_at: number | null;
      }>();
    assert(row, 'unauthorized', 'API Key 已失效或无效', 401);
    await rateLimit(c.env, `key:${row.id}`, row.rate_limit);
    // Throttle last_used_at writes to at most once every 5 minutes per key so
    // polling scripts do not multiply D1 daily rows_written.
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_THROTTLE_MS) {
      await c.env.DB.prepare('UPDATE vv_api_keys SET last_used_at=? WHERE id=? AND (last_used_at IS NULL OR last_used_at<=?)')
        .bind(now, row.id, now - LAST_USED_THROTTLE_MS).run();
    }
    principal = { kind: 'key', id: row.id, scopes: JSON.parse(row.scopes), mailboxIds: row.mailbox_ids ? JSON.parse(row.mailbox_ids) : null };
  } else {
    const cookie = getCookie(c, 'vv_session');
    assert(cookie && cookie.length === 64, 'unauthorized', '请先登录', 401);
    const hash = await sha256(cookie);
    const row = await c.env.DB.prepare('SELECT csrf,reauth_at FROM vv_sessions WHERE hash=? AND expires_at>?').bind(hash, now).first<{ csrf: string; reauth_at: number }>();
    assert(row, 'unauthorized', '登录已失效', 401);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      assert(c.req.header('Origin') === c.env.APP_ORIGIN && c.req.header('X-CSRF-Token') === row.csrf, 'csrf', '请求来源或安全令牌无效', 403);
    }
    principal = { kind: 'owner', id: hash, scopes: SCOPES, mailboxIds: null, csrf: row.csrf, reauthAt: row.reauth_at };
  }
  c.set('principal', principal);
  await next();
});
export function requireScope(p: Principal, scope: string) {
  assert(p.scopes.includes(scope), 'forbidden', '权限不足', 403);
}
// Long-running requests must observe session/key revocation and changed grants.
// Revalidation intentionally does not charge the request rate limit again.
export async function revalidatePrincipal(env: Env, p: Principal): Promise<Principal> {
  if (p.kind === 'owner') {
    const session = await env.DB.prepare('SELECT reauth_at FROM vv_sessions WHERE hash=? AND expires_at>?').bind(p.id, Date.now()).first<{ reauth_at: number }>();
    assert(session, 'unauthorized', '登录已失效', 401);
    return { ...p, reauthAt: session.reauth_at };
  }
  const key = await env.DB.prepare('SELECT scopes,mailbox_ids FROM vv_api_keys WHERE id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)')
    .bind(p.id, Date.now()).first<{ scopes: string; mailbox_ids: string | null }>();
  assert(key, 'unauthorized', 'API Key 已失效或无效', 401);
  return { ...p, scopes: JSON.parse(key.scopes), mailboxIds: key.mailbox_ids ? JSON.parse(key.mailbox_ids) : null };
}
// Sensitive actions (credential exports, revealing a 2FA secret, API key
// creation, security changes, immediate cleanup) need a separate verification
// within the last 5 minutes; login itself does not count.
export const REAUTH_WINDOW_MS = 300_000;
export function requireOwner(p: Principal, recent = false) {
  assert(p.kind === 'owner', 'owner_required', '仅所有者可执行此操作', 403);
  if (recent) assert(p.reauthAt && Date.now() - p.reauthAt < REAUTH_WINDOW_MS, 'reauth_required', '请重新验证身份', 403);
}
export function allowMailbox(p: Principal, id: string) { return p.mailboxIds === null || p.mailboxIds.includes(id); }
export function requireMailbox(p: Principal, id: string) {
  assert(allowMailbox(p, id), 'not_found', '邮箱不存在', 404);
}
export function auditActor(actor: Principal | string) {
  return typeof actor === 'string' ? actor : actor.kind === 'owner' ? 'owner' : actor.id;
}
export async function audit(env: Env, actor: Principal | string, action: string, resource: string | null, result = 'ok') {
  await env.DB.prepare('INSERT INTO vv_audit_events(id,actor,action,resource,result,created_at) VALUES(?,?,?,?,?,?)')
    .bind(crypto.randomUUID(), auditActor(actor), action, resource, result, Date.now()).run();
}
