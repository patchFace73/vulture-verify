import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import * as OTPAuth from 'otpauth';
import { app } from '../src/worker';
import { encrypt, hashPassword, sha256, randomToken } from '../src/auth/crypto';
import { createDomainMailbox } from '../src/mail/domain';
import { archive } from '../src/mail/archive';
import type { Env } from '../src/types';

// PRD 3 / 4.8 / 4.9, docs/design/backend.md: verification policy, batch
// mailbox policy, URL source import/export, settings admin endpoints.
const bindings = env as unknown as Env;
const PASSWORD = 'synthetic-owner-password', TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
async function ownerRow(totp = false) {
  await env.DB.prepare('INSERT INTO vv_owner(id,password_hash,login_totp,created_at) VALUES(1,?,?,?)')
    .bind(await hashPassword(PASSWORD), totp ? await encrypt(TOTP_SECRET, bindings.MASTER_KEY, 'owner:login-totp') : null, Date.now()).run();
}
async function session(reauthAt = Date.now()) {
  const cookie = randomToken(), csrf = 'mgmt-csrf';
  await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)').bind(await sha256(cookie), csrf, Date.now() + 86400_000, reauthAt, Date.now()).run();
  return (path: string, method = 'GET', body?: unknown) => app.request(`${bindings.APP_ORIGIN}${path}`, { method,
    headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, bindings);
}
const keyBody = { name: 'k', scopes: ['mail:read'] };

describe('验证频率与方式', () => {
  it('登录不算重新验证；验证后 5 分钟内不再要求验证，超过 5 分钟再次要求', async () => {
    await ownerRow();
    const loginRes = await app.request(`${bindings.APP_ORIGIN}/auth/login`, {
      method: 'POST', headers: { Origin: bindings.APP_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD })
    }, bindings);
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('Set-Cookie')!.split(';')[0], { csrf } = await loginRes.json();
    const afterLogin = (path: string, body: unknown) => app.request(`${bindings.APP_ORIGIN}${path}`, {
      method: 'POST', headers: { Cookie: cookie, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, bindings);
    const blocked = await afterLogin('/api/v1/api-keys', keyBody);
    expect(blocked.status).toBe(403); expect((await blocked.json()).error.code).toBe('reauth_required');
    const fresh = await session(Date.now() - 4 * 60_000);
    expect((await fresh('/api/v1/api-keys', 'POST', keyBody)).status).toBe(201);
    const stale = await session(Date.now() - 6 * 60_000);
    const denied = await stale('/api/v1/api-keys', 'POST', keyBody);
    expect(denied.status).toBe(403); expect((await denied.json()).error.code).toBe('reauth_required');
  });
  it('未启用登录验证器：只要密码', async () => {
    await ownerRow();
    const request = await session(0);
    expect((await request('/auth/reauth', 'POST', { password: 'wrong' })).status).toBe(401);
    expect(await (await request('/auth/reauth', 'POST', { password: PASSWORD })).json()).toMatchObject({ status: 'ok', method: 'password' });
    expect((await request('/api/v1/api-keys', 'POST', keyBody)).status).toBe(201);
  });
  it('启用登录验证器：只要动态码，密码不能替代', async () => {
    await ownerRow(true);
    const request = await session(0);
    const withPassword = await request('/auth/reauth', 'POST', { password: PASSWORD });
    expect(withPassword.status).toBe(401); expect((await withPassword.json()).error.code).toBe('second_factor_required');
    const code = new OTPAuth.TOTP({ secret: TOTP_SECRET }).generate();
    expect(await (await request('/auth/reauth', 'POST', { totp: code })).json()).toMatchObject({ status: 'ok', method: 'totp' });
    expect((await request('/api/v1/api-keys', 'POST', keyBody)).status).toBe(201);
  });
  it('API Key 导出凭据按同一规则：启用验证器时要动态码', async () => {
    await ownerRow(true);
    const token = randomToken();
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('exp', 'e', await sha256(token), '["otp:read","otp:manage","credentials:export"]', Date.now()).run();
    const call = (body: unknown) => app.request('https://verify.test/api/v1/otp/export', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, bindings);
    const created = await (await app.request('https://verify.test/api/v1/otp/entries', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'a', secret: TOTP_SECRET }) }, bindings)).json();
    const denied = await call({ ids: [created.id], format: 'uris', password: PASSWORD });
    expect(denied.status).toBe(403); expect((await denied.json()).error.code).toBe('reauth_required');
    expect((await call({ ids: [created.id], format: 'uris', totp: new OTPAuth.TOTP({ secret: TOTP_SECRET }).generate() })).status).toBe(200);
  });
  it('改密码：校验旧密码，不依赖近期验证；新旧相同拒绝；成功后其他会话退出', async () => {
    await ownerRow();
    const other = await session(), request = await session(0);
    expect((await request('/api/v1/security/password', 'POST', { current_password: 'wrong', password: 'new-password-123' })).status).toBe(401);
    expect((await request('/api/v1/security/password', 'POST', { current_password: PASSWORD, password: PASSWORD })).status).toBe(400);
    expect((await request('/api/v1/security/password', 'POST', { current_password: PASSWORD, password: 'short' })).status).toBe(400);
    expect((await request('/api/v1/security/password', 'POST', { current_password: PASSWORD, password: 'new-password-123' })).status).toBe(200);
    expect((await other('/auth/session')).status).toBe(401);
    expect((await request('/auth/session')).status).toBe(200);
  });
});

describe('批量邮箱策略', () => {
  it('只改提交的字段；任一邮箱无效则全部不改；受限 Key 不能越权', async () => {
    await ownerRow();
    const request = await session();
    const a = await createDomainMailbox(bindings, { prefix: 'batcha' }), b = await createDomainMailbox(bindings, { prefix: 'batchb' });
    await env.DB.prepare('UPDATE vv_mailboxes SET ttl_seconds=200 WHERE id=?').bind(b.id).run();
    expect(await (await request('/api/v1/mailboxes/policy', 'POST', { ids: [a.id, b.id], patch: { enabled: 0 } })).json()).toMatchObject({ updated: 2 });
    const rows = (await env.DB.prepare('SELECT id,enabled,ttl_seconds FROM vv_mailboxes WHERE id IN (?,?) ORDER BY address').bind(a.id, b.id).all()).results;
    expect(rows).toEqual([{ id: a.id, enabled: 0, ttl_seconds: null }, { id: b.id, enabled: 0, ttl_seconds: 200 }]);
    expect((await request('/api/v1/mailboxes/policy', 'POST', { ids: [a.id, 'mb_missing'], patch: { enabled: 1 } })).status).toBe(404);
    expect((await request('/api/v1/mailboxes/policy', 'POST', { ids: [a.id], patch: { ttl_seconds: 10 } })).status).toBe(400);
    expect((await env.DB.prepare('SELECT enabled FROM vv_mailboxes WHERE id=?').bind(a.id).first())!.enabled).toBe(0);
    const token = randomToken();
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,mailbox_ids,created_at) VALUES(?,?,?,?,?,?)').bind('lim', 'l', await sha256(token), '["mail:manage"]', JSON.stringify([a.id]), Date.now()).run();
    const limited = await app.request('https://verify.test/api/v1/mailboxes/policy', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [a.id, b.id], patch: { enabled: 1 } }) }, bindings);
    expect(limited.status).toBe(404);
    expect((await env.DB.prepare('SELECT enabled FROM vv_mailboxes WHERE id=?').bind(a.id).first())!.enabled).toBe(0);
  });
});

describe('URL 来源导入导出', () => {
  const source = (name: string, address: string | null, header = 'Bearer secret-header-value') => ({ name, address, config: { url: 'https://mail.example.com/api', headers: { Authorization: header }, mapping: { subject: 'subject', text: 'text' } } });
  it('导出含完整配置并记审计；导入预览脱敏；确认后按地址跳过或覆盖', async () => {
    await ownerRow();
    const request = await session();
    const created = await (await request('/api/v1/url-sources', 'POST', { ...source('One', 'one@url.example').config, name: 'One', address: 'one@url.example' })).json();
    const exported = await (await request('/api/v1/url-sources/export', 'POST', { ids: [created.id] })).json();
    const file = JSON.parse(exported.text);
    expect(file).toMatchObject({ format: 'v-verify-url-sources', version: 1, items: [{ name: 'One', address: 'one@url.example', config: { headers: { Authorization: 'Bearer secret-header-value' } } }] });
    expect((await env.DB.prepare("SELECT action FROM vv_audit_events WHERE action='url.credentials.export'").first())).not.toBeNull();
    const text = JSON.stringify({ items: [source('One renamed', 'one@url.example', 'Bearer rotated'), source('Two', null), { name: '' }] });
    const preview = await (await request('/api/v1/url-sources/import', 'POST', { text })).json();
    expect(JSON.stringify(preview)).not.toContain('rotated');
    expect(preview.items).toHaveLength(2); expect(preview.errors).toHaveLength(1);
    expect(preview.items[0].headers).toEqual({ Authorization: '••••' });
    const skipped = await (await request('/api/v1/url-sources/import', 'POST', { text, confirm: true })).json();
    expect(skipped.items.map((r: any) => r.status)).toEqual(['skipped', 'imported', 'error']);
    const overwritten = await (await request('/api/v1/url-sources/import', 'POST', { text, confirm: true, duplicates: 'overwrite' })).json();
    expect(overwritten.items[0]).toMatchObject({ status: 'overwritten', id: created.id });
    const again = JSON.parse((await (await request('/api/v1/url-sources/export', 'POST', { ids: [created.id] })).json()).text);
    expect(again.items[0]).toMatchObject({ name: 'One renamed', config: { headers: { Authorization: 'Bearer rotated' } } });
  });
  it('导出需要 credentials:export；超过 5 分钟未验证的会话被要求重新验证', async () => {
    await ownerRow();
    const request = await session(Date.now() - 6 * 60_000);
    const created = await (await request('/api/v1/url-sources', 'POST', { ...source('S', null).config, name: 'S' })).json();
    expect((await (await request('/api/v1/url-sources/export', 'POST', { ids: [created.id] })).json()).error.code).toBe('reauth_required');
    const token = randomToken();
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('ro', 'r', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const byKey = await app.request('https://verify.test/api/v1/url-sources/export', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [created.id], password: PASSWORD }) }, bindings);
    expect(byKey.status).toBe(403);
  });
});

describe('设置：数据库、Worker 配置、立即清理', () => {
  it('数据库状态与配置不含密钥值；只限所有者', async () => {
    await ownerRow();
    const request = await session();
    const db = await (await request('/api/v1/admin/database')).json();
    expect(db.schema).toMatchObject({ ok: true, required: '0024_custom_ext_retention_index.sql' });
    expect(db.tables.vv_rules).toBe(7);
    const configText = await (await request('/api/v1/admin/config')).text();
    expect(configText).not.toContain(bindings.MASTER_KEY);
    expect(JSON.parse(configText)).toMatchObject({ vars: { DOMAINS: ['example.test'], CATCH_ALL: 'create' }, secrets: { MASTER_KEY: true, MASTER_KEY_PREVIOUS: false } });
    const token = randomToken();
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('any', 'a', await sha256(token), JSON.stringify(['mail:read', 'mail:manage', 'credentials:export']), Date.now()).run();
    expect((await app.request('https://verify.test/api/v1/admin/config', { headers: { Authorization: `Bearer ${token}` } }, bindings)).status).toBe(403);
  });
  it('删除 N 天前邮件留墓碑并登记对象清理；过期地址连同邮件删除；日志按天数删除；都返回剩余数量', async () => {
    await ownerRow();
    const request = await session();
    const box = await createDomainMailbox(bindings, { prefix: 'oldmail' });
    const old = await archive(bindings, box, { upstreamId: 'old', receivedAt: Date.now(), raw: new TextEncoder().encode('raw'), parsed: { sender: '', senderAddress: 'a@b.test', subject: 'old', text: 'x', html: '', headers: [], attachments: [] } });
    const recent = await archive(bindings, box, { upstreamId: 'new', receivedAt: Date.now(), parsed: { sender: '', senderAddress: 'a@b.test', subject: 'new', text: 'x', html: '', headers: [], attachments: [] } });
    await env.DB.prepare('UPDATE vv_messages SET created_at=? WHERE id=?').bind(Date.now() - 40 * 86400_000, old.id).run();
    expect(await (await request('/api/v1/admin/cleanup', 'POST', { action: 'old_mail', days: 30 })).json()).toMatchObject({ processed: 1, remaining: 0 });
    expect((await env.DB.prepare('SELECT deleted_at,subject FROM vv_messages WHERE id=?').bind(old.id).first())).toMatchObject({ subject: '' });
    expect((await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE id=?').bind(recent.id).first())!.deleted_at).toBeNull();
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_cleanup_jobs').first<{ n: number }>())!.n).toBeGreaterThan(0);
    await env.DB.prepare('UPDATE vv_mailboxes SET expires_at=? WHERE id=?').bind(Date.now() - 1000, box.id).run();
    expect(await (await request('/api/v1/admin/cleanup', 'POST', { action: 'expired_addresses' })).json()).toMatchObject({ processed: 1, remaining: 0 });
    expect((await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE id=?').bind(recent.id).first())!.deleted_at).not.toBeNull();
    await env.DB.prepare("INSERT INTO vv_audit_events(id,actor,action,resource,result,created_at) VALUES('old-log','owner','login',NULL,'ok',?)").bind(Date.now() - 100 * 86400_000).run();
    expect(await (await request('/api/v1/admin/cleanup', 'POST', { action: 'old_logs', days: 90 })).json()).toMatchObject({ processed: 1, remaining: 0 });
    expect((await request('/api/v1/admin/cleanup', 'POST', { action: 'old_mail', days: 0 })).status).toBe(400);
    expect((await request('/api/v1/admin/cleanup', 'POST', { action: 'drop_everything' })).status).toBe(400);
  });
  it('日志按类别与失败筛选，分页沿用筛选；类别白名单之外拒绝', async () => {
    await ownerRow();
    const request = await session();
    const at = Date.now();
    const rows = [['l1', 'login', 'ok', at - 1000], ['l2', 'login', 'denied', at - 2000], ['e1', 'otp.export', 'ok', at - 3000], ['e2', 'outlook.credentials.export', 'failed', at - 4000], ['r1', 'rule.update', 'ok', at - 5000], ['m1', 'maintenance.old_mail', 'partial', at - 6000]];
    for (const [id, action, result, created] of rows) await env.DB.prepare("INSERT INTO vv_audit_events(id,actor,action,resource,result,created_at) VALUES(?,'owner',?,NULL,?,?)").bind(id, action, result, created).run();
    const ids = async (query: string) => ((await (await request(`/api/v1/audit${query}`)).json()).items as { id: string }[]).map(r => r.id);
    expect(await ids('?category=login')).toEqual(['l1', 'l2']);
    expect(await ids('?category=export')).toEqual(['e1', 'e2']);
    expect(await ids('?category=rules')).toEqual(['r1']);
    expect(await ids('?category=maintenance')).toEqual(['m1']);
    await env.DB.prepare("INSERT INTO vv_audit_events(id,actor,action,resource,result,created_at) VALUES('d1','owner','mail.delete','box:2','ok',?)").bind(at - 7000).run();
    expect(await ids('?category=mail')).toEqual(['d1']);
    expect(await ids('?failed=1')).toEqual(['l2', 'e2']); // partial counts as not failed
    expect(await ids('?category=export&failed=1')).toEqual(['e2']);
    expect(await ids(`?category=login&before=${at - 1500}`)).toEqual(['l2']);
    expect((await (await request('/api/v1/audit?category=login')).json()).categories).toContain('otp');
    expect((await request("/api/v1/audit?category=login' OR 1=1--")).status).toBe(400);
    expect((await request('/api/v1/audit?failed=yes')).status).toBe(400);
  });
  it('API Key 每次调用更新最近使用时间，列表返回 last_used_at；未用过的为 null', async () => {
    await ownerRow();
    const request = await session();
    const created = await (await request('/api/v1/api-keys', 'POST', { name: 'used', scopes: ['mail:read'] })).json();
    const idle = await (await request('/api/v1/api-keys', 'POST', { name: 'idle', scopes: ['mail:read'] })).json();
    let list = (await (await request('/api/v1/api-keys')).json()).items as { id: string; last_used_at: number | null }[];
    expect(list.find(k => k.id === created.id)!.last_used_at).toBeNull();
    const before = Date.now();
    expect((await app.request('https://verify.test/api/v1/mailboxes', { headers: { Authorization: `Bearer ${created.key}` } }, bindings)).status).toBe(200);
    list = (await (await request('/api/v1/api-keys')).json()).items as { id: string; last_used_at: number | null }[];
    expect(list.find(k => k.id === created.id)!.last_used_at).toBeGreaterThanOrEqual(before);
    expect(list.find(k => k.id === idle.id)!.last_used_at).toBeNull();
    // A rejected call (bad key) writes nothing.
    expect((await app.request('https://verify.test/api/v1/mailboxes', { headers: { Authorization: 'Bearer vv_nope' } }, bindings)).status).toBe(401);
  });
  it('old_mail 跨 20 个以上邮箱执行常量级 D1 语句（json_each 原子批处理）', async () => {
    await ownerRow();
    const request = await session();
    const oldAt = Date.now() - 40 * 86400_000;
    for (let i = 0; i < 22; i++) {
      const box = await createDomainMailbox(bindings, { prefix: `bulkold${i}` });
      const msg = await archive(bindings, box, { upstreamId: `old-${i}`, receivedAt: Date.now(), parsed: { sender: '', senderAddress: 'a@b.test', subject: `s${i}`, text: 'x', html: '', headers: [], attachments: [] } });
      await env.DB.prepare('UPDATE vv_messages SET created_at=? WHERE id=?').bind(oldAt, msg.id).run();
    }
    const cookie = randomToken(), csrf = 'meter-csrf';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)').bind(await sha256(cookie), csrf, Date.now() + 86400_000, Date.now(), Date.now()).run();
    let prepared = 0;
    const meteredDb = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'prepare') return (sql: string) => { prepared++; return target.prepare(sql); };
        if (key === 'batch') return (stmts: D1PreparedStatement[]) => target.batch(stmts);
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const res = await app.request(`${bindings.APP_ORIGIN}/api/v1/admin/cleanup`, {
      method: 'POST',
      headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'old_mail', days: 30 })
    }, { ...bindings, DB: meteredDb });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 22, remaining: 0 });
    expect(prepared).toBeLessThanOrEqual(12);
    expect((await (await request('/api/v1/admin/database')).json()).tables.vv_messages).toBeGreaterThanOrEqual(22);
  });
  it('日志保留天数由定时清理执行，并记录上次运行', async () => {
    await ownerRow();
    const request = await session();
    expect((await request('/api/v1/settings', 'PATCH', { audit_retention_days: 30 })).status).toBe(200);
    await env.DB.prepare("INSERT INTO vv_audit_events(id,actor,action,resource,result,created_at) VALUES('stale','owner','login',NULL,'ok',?)").bind(Date.now() - 40 * 86400_000).run();
    expect(await (await request('/api/v1/admin/cleanup', 'POST', { action: 'scheduled' })).json()).toMatchObject({ status: 'ok' });
    expect(await env.DB.prepare("SELECT id FROM vv_audit_events WHERE id='stale'").first()).toBeNull();
    expect((await (await request('/api/v1/admin/database')).json()).cleanup_last_run).toMatchObject({ removed: 0, failed: 0 });
    expect((await (await request('/api/v1/settings')).json()).cleanup_last_run).toBeUndefined();
  });
});
