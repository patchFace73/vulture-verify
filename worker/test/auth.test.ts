import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { app } from '../src/worker';
import { encrypt, decrypt, hashPassword, verifyPassword, sha256, randomToken } from '../src/auth/crypto';
import { createDomainMailbox } from '../src/mail/domain';
import { archive } from '../src/mail/archive';
import * as OTPAuth from 'otpauth';
import { verifySecondFactor } from '../src/auth/second-factor';
import type { Env } from '../src/types';

const bindings = env as unknown as Env;
async function key(scopes: string[], mailboxIds: string[] | null = null, expires = Date.now() + 60000) {
  const token = randomToken(), id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,mailbox_ids,expires_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id, 'test', await sha256(token), JSON.stringify(scopes), mailboxIds === null ? null : JSON.stringify(mailboxIds), expires, Date.now()).run();
  return { token, id };
}
function request(path: string, token?: string, init: RequestInit = {}) {
  return app.request(`https://verify.test${path}`, { ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers } }, bindings);
}
describe('单用户和资源鉴权', () => {
  it('独立登录 TOTP 校验、重放拒绝和恢复码单次消费', async () => {
    const secret = 'JBSWY3DPEHPK3PXP', encrypted = await encrypt(secret, bindings.MASTER_KEY, 'owner:login-totp');
    await env.DB.prepare('INSERT INTO vv_owner(id,password_hash,login_totp,created_at) VALUES(1,?,?,?)')
      .bind(await hashPassword('test-password-123'), encrypted, Date.now()).run();
    const token = new OTPAuth.TOTP({ secret }).generate();
    await verifySecondFactor(bindings, encrypted, token);
    await expect(verifySecondFactor(bindings, encrypted, token)).rejects.toMatchObject({ code: 'invalid_credentials' });
    await env.DB.prepare('INSERT INTO vv_recovery_codes(hash) VALUES(?)').bind(await sha256('offline-recovery-fixture')).run();
    await verifySecondFactor(bindings, encrypted, undefined, 'offline-recovery-fixture');
    await expect(verifySecondFactor(bindings, encrypted, undefined, 'offline-recovery-fixture')).rejects.toMatchObject({ code: 'invalid_credentials' });
    const ordinaryKey = await key(['otp:read']);
    expect((await request('/api/v1/security', ordinaryKey.token)).status).toBe(403);
  });
  it('旧公开注册、发件、Telegram 路由彻底关闭', async () => {
    for (const path of ['/user_api/register', '/api/send_mail', '/external/api/send_mail', '/telegram/webhook', '/open_api/auth', '/redeem_api/redeem', '/admin/new_address']) {
      expect((await request(path, undefined, { method: 'POST' })).status).toBe(404);
    }
  });
  it('密码哈希和加密上下文隔离', async () => {
    const hash = await hashPassword('correct-long-password');
    expect(await verifyPassword('correct-long-password', hash)).toBe(true);
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
    const encrypted = await encrypt('sensitive', bindings.MASTER_KEY, 'credential:one');
    expect(encrypted).not.toContain('sensitive');
    expect(await decrypt(encrypted, bindings.MASTER_KEY, 'credential:one')).toBe('sensitive');
    await expect(decrypt(encrypted, bindings.MASTER_KEY, 'credential:two')).rejects.toThrow();
  });
  it('A16 无凭据、过期和撤销 Key 不能查询；错误和成功都 no-store', async () => {
    expect((await request('/api/v1/mailboxes')).status).toBe(401);
    const expired = await key(['mail:read'], null, Date.now() - 1);
    expect((await request('/api/v1/mailboxes', expired.token)).status).toBe(401);
    const valid = await key(['mail:read']);
    const response = await request('/api/v1/mailboxes', valid.token);
    expect(response.status).toBe(200); expect(response.headers.get('Cache-Control')).toBe('no-store');
    await env.DB.prepare('UPDATE vv_api_keys SET revoked_at=? WHERE id=?').bind(Date.now(), valid.id).run();
    const revoked = await request('/api/v1/mailboxes', valid.token);
    expect(revoked.status).toBe(401); expect(revoked.headers.get('Cache-Control')).toBe('no-store');
  });
  it('A16 列表、详情、附件、地址取码均执行范围过滤', async () => {
    const box = await createDomainMailbox(bindings, { prefix: 'protected' });
    const mail = await archive(bindings, box, { upstreamId: 'private', receivedAt: Date.now(), parsed: {
      sender: 'Sender', senderAddress: 'sender@example.com', subject: 'Private', text: 'code 123456', html: '', headers: [],
      attachments: [{ filename: 'private.txt', content: new Uint8Array([1, 2]), mimeType: 'text/plain', disposition: 'attachment' }]
    } });
    const restricted = await key(['mail:read'], []), allowed = await key(['mail:read'], [box.id]);
    expect(await (await request('/api/v1/mailboxes', restricted.token)).json()).toEqual({ items: [] });
    expect((await request(`/api/v1/messages/${mail.id}`, restricted.token)).status).toBe(404);
    const object = await env.DB.prepare("SELECT key FROM vv_objects WHERE message_id=? AND kind='attachment'").bind(mail.id).first();
    expect((await request(`/api/v1/messages/${mail.id}/attachments/${encodeURIComponent(object.key)}`, restricted.token)).status).toBe(404);
    expect((await request(`/api/v1/code?address=${box.address}`, restricted.token)).status).toBe(404);
    expect((await request(`/api/v1/messages/${mail.id}/attachments/${encodeURIComponent(object.key)}`, allowed.token)).status).toBe(200);
  });
  it('A08 地址歧义只统计有权访问的来源', async () => {
    const address = 'same@example.com', graph = crypto.randomUUID(), imap = crypto.randomUUID();
    for (const [id, source] of [[graph, 'outlook_graph'], [imap, 'imap']]) await env.DB.prepare('INSERT INTO vv_mailboxes(id,source,address,name,created_at) VALUES(?,?,?,?,?)').bind(id, source, address, source, Date.now()).run();
    const both = await key(['mail:read'], [graph, imap]), one = await key(['mail:read'], [graph]);
    expect((await request(`/api/v1/code?address=${address}`, both.token)).status).toBe(409);
    const response = await request(`/api/v1/code?address=${address}`, one.token);
    expect(response.status).toBe(409); // The selected Graph resource lacks credentials; it never falls back to IMAP.
    expect((await response.json()).error.code).toBe('credential_missing');
  });
  it('安全 Cookie、CSRF、登出撤销与登录限流', async () => {
    await env.DB.prepare('INSERT OR REPLACE INTO vv_owner(id,password_hash,created_at) VALUES(1,?,?)').bind(await hashPassword('correct-password-123'), Date.now()).run();
    const login = () => request('/auth/login', undefined, { method: 'POST', headers: { Origin: bindings.APP_ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'correct-password-123' }) });
    expect((await request('/auth/login', undefined, { method: 'POST', body: '{}' })).status).toBe(403);
    const response = await login(); expect(response.status).toBe(200);
    const cookie = response.headers.get('Set-Cookie')!; expect(cookie).toContain('HttpOnly'); expect(cookie).toContain('Secure'); expect(cookie).toContain('SameSite=Strict');
    const { csrf } = await response.json();
    expect((await request('/auth/logout', undefined, { method: 'POST', headers: { Cookie: cookie } })).status).toBe(403);
    expect((await request('/auth/logout', undefined, { method: 'POST', headers: { Cookie: cookie, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf } })).status).toBe(200);
    expect((await request('/auth/session', undefined, { headers: { Cookie: cookie } })).status).toBe(401);
    for (let i = 0; i < 9; i++) await login();
    expect((await login()).status).toBe(429);
  });
});

describe('长轮询撤销状态', () => {
  it.each(['revoked', 'scope', 'disabled'])('等待期间 %s 在返回前重新验证', async change => {
    const box = await createDomainMailbox(bindings, { prefix: 'longpoll' });
    const credential = await key(['mail:read']);
    const pending = request(`/api/v1/mailboxes/${box.id}/code?wait=2`, credential.token);
    await new Promise(resolve => setTimeout(resolve, 100));
    if (change === 'revoked') await env.DB.prepare('UPDATE vv_api_keys SET revoked_at=? WHERE id=?').bind(Date.now(), credential.id).run();
    if (change === 'scope') await env.DB.prepare("UPDATE vv_api_keys SET scopes='[]' WHERE id=?").bind(credential.id).run();
    if (change === 'disabled') await env.DB.prepare('UPDATE vv_mailboxes SET enabled=0 WHERE id=?').bind(box.id).run();
    expect((await pending).status).toBe(change === 'revoked' ? 401 : change === 'scope' ? 403 : 409);
  });
  it('登录传入非字符串 recovery_code 返回 400 而非 500；缺失 /assets/* 不回退 HTML；有效 /assets/* 强缓存', async () => {
    const secret = 'JBSWY3DPEHPK3PXP', encrypted = await encrypt(secret, bindings.MASTER_KEY, 'owner:login-totp');
    await env.DB.prepare('INSERT OR REPLACE INTO vv_owner(id,password_hash,login_totp,created_at) VALUES(1,?,?,?)')
      .bind(await hashPassword('test-password-123'), encrypted, Date.now()).run();
    const badLogin = await request('/auth/login', undefined, { method: 'POST', headers: { Origin: bindings.APP_ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-password-123', recovery_code: {} }) });
    expect(badLogin.status).toBe(400);
    const mockAssets = {
      fetch: async (req: Request) => new URL(req.url).pathname === '/assets/index-ok.js'
        ? new Response('export {}', { headers: { 'Content-Type': 'text/javascript' } })
        : new Response('<html>spa</html>', { headers: { 'Content-Type': 'text/html' } })
    } as unknown as Fetcher;
    const withAssets = { ...bindings, ASSETS: mockAssets };
    const hit = await app.request('https://verify.test/assets/index-ok.js', {}, withAssets);
    expect(hit.status).toBe(200);
    expect(hit.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    const miss = await app.request('https://verify.test/assets/old-chunk.js', {}, withAssets);
    expect(miss.status).toBe(404);
  });
  it('登录限流按 IPv6 /64 归并，且 /security/totp/confirm 并发只能消费一次 pending 草稿', async () => {
    const password = 'ipv6-throttle-password';
    await env.DB.prepare('INSERT OR REPLACE INTO vv_owner(id,password_hash,created_at) VALUES(1,?,?)').bind(await hashPassword(password), Date.now()).run();
    const attempt = (ip: string) => request('/auth/login', undefined, {
      method: 'POST', headers: { Origin: bindings.APP_ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ password: 'wrong-password-123' })
    });
    for (let i = 1; i <= 10; i++) expect((await attempt(`2001:db8:abcd:1::${i}`)).status).toBe(401);
    // Different host in the same /64 prefix shares the bucket and is rate-limited.
    expect((await attempt('2001:db8:abcd:1::ffff')).status).toBe(429);
    // Confirm CAS: only one of two concurrent confirms succeeds with the same pending draft.
    const cookie = randomToken(), csrf = 'totp-cas-csrf';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)')
      .bind(await sha256(cookie), csrf, Date.now() + 3600_000, Date.now(), Date.now()).run();
    const ownerPost = (path: string, body?: unknown) => app.request(`${bindings.APP_ORIGIN}${path}`, {
      method: 'POST', headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {})
    }, bindings);
    const setup = await (await ownerPost('/api/v1/security/totp/setup')).json();
    const code = new OTPAuth.TOTP({ secret: setup.secret }).generate();
    const [r1, r2] = await Promise.all([ownerPost('/api/v1/security/totp/confirm', { code }), ownerPost('/api/v1/security/totp/confirm', { code })]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
  });
  it('交错 totp/setup 与 confirm 不清空已生效恢复码；改密清理 pending 并支持 revoke_api_keys；JSON null 返回 400', async () => {
    const oldPass = 'fixture-password-123456';
    await env.DB.prepare('INSERT OR REPLACE INTO vv_owner(id,password_hash,login_totp,last_totp_step,created_at) VALUES(1,?,NULL,NULL,?)')
      .bind(await hashPassword(oldPass), Date.now()).run();
    await env.DB.prepare("DELETE FROM vv_settings WHERE key='login_totp_pending'").run();
    const cookie = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''), csrf = 'csrf-round4';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)')
      .bind(await sha256(cookie), csrf, Date.now() + 3600_000, Date.now(), Date.now()).run();
    const ownerPost = (path: string, rawBody: string) => app.request(`${bindings.APP_ORIGIN}${path}`, {
      method: 'POST', headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: rawBody
    }, bindings);
    // JSON literal null must return 400 invalid_input rather than 500 TypeError.
    expect((await ownerPost('/auth/login', 'null')).status).toBe(400);
    expect((await ownerPost('/api/v1/security/totp/confirm', 'null')).status).toBe(400);
    expect((await ownerPost('/api/v1/security/password', 'null')).status).toBe(400);
    expect((await ownerPost('/api/v1/mailboxes', 'null')).status).toBe(400);
    // Enable TOTP A and verify 10 recovery codes exist.
    const setupA = await (await ownerPost('/api/v1/security/totp/setup', '{}')).json();
    const codeA = new OTPAuth.TOTP({ secret: setupA.secret }).generate();
    const confA = await ownerPost('/api/v1/security/totp/confirm', JSON.stringify({ code: codeA }));
    expect(confA.status).toBe(200);
    const { recovery_codes: codesA } = await confA.json();
    expect(codesA).toHaveLength(10);
    const hashA0 = await sha256(codesA[0]);
    // Simulate stale tab B pending secret written before A finished confirming.
    const secretB = new OTPAuth.Secret({ size: 20 }).base32;
    const { encrypt } = await import('../src/auth/crypto');
    const sessionHash = await sha256(cookie);
    await env.DB.prepare("INSERT OR REPLACE INTO vv_settings(key,value) VALUES('login_totp_pending',?)")
      .bind(await encrypt(JSON.stringify({ secret: secretB, expires: Date.now() + 600_000 }), bindings.MASTER_KEY, `totp-setup:${sessionHash}`)).run();
    const codeB = new OTPAuth.TOTP({ secret: secretB }).generate();
    const confB = await ownerPost('/api/v1/security/totp/confirm', JSON.stringify({ code: codeB }));
    expect(confB.status).toBe(409);
    // Recovery codes from A MUST still be intact!
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_recovery_codes').first<{ n: number }>())!.n).toBe(10);
    expect(await env.DB.prepare('SELECT hash FROM vv_recovery_codes WHERE hash=?').bind(hashA0).first()).toBeTruthy();
    // Password change clears login_totp_pending and revokes API keys when requested.
    await env.DB.prepare("INSERT OR REPLACE INTO vv_settings(key,value) VALUES('login_totp_pending','stale')").run();
    await env.DB.prepare("INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES('k_rev','rev',?,'[\"mail:read\"]',0)").bind(await sha256('vv_rev_test')).run();
    const pwRes = await ownerPost('/api/v1/security/password', JSON.stringify({ current_password: oldPass, password: 'new-fixture-password-789', revoke_api_keys: true }));
    expect(pwRes.status).toBe(200);
    expect(await env.DB.prepare("SELECT value FROM vv_settings WHERE key='login_totp_pending'").first()).toBeNull();
    expect((await env.DB.prepare("SELECT revoked_at FROM vv_api_keys WHERE id='k_rev'").first<{ revoked_at: number | null }>())!.revoked_at).not.toBeNull();
  });
});
