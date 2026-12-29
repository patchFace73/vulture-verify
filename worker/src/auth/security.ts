import { Hono } from 'hono';
import * as OTPAuth from 'otpauth';
import type { App } from '../types';
import { assert, readJsonObject, readOptionalJsonObject } from '../errors';
import { audit, rateLimit, requireOwner } from './access';
import { encrypt, decrypt, randomToken, sha256, hashPassword, masterKeys, verifyPassword } from './crypto';
import { keyStatus, rewrap } from './rekey';

export const securityRoutes = new Hono<App>();
securityRoutes.use('*', async (c, next) => { requireOwner(c.get('principal')); await next(); });
securityRoutes.get('/security', async c => {
  const owner = await c.env.DB.prepare('SELECT login_totp FROM vv_owner WHERE id=1').first<{ login_totp: string | null }>();
  return c.json({ totp_enabled: Boolean(owner?.login_totp) });
});
// Master key rotation: set the new MASTER_KEY with the old one as
// MASTER_KEY_PREVIOUS, rewrap until remaining is 0, then remove the old key.
securityRoutes.get('/security/keys', async c => c.json(await keyStatus(c.env)));
securityRoutes.post('/security/keys/rewrap', async c => {
  const p = c.get('principal'); requireOwner(p, true);
  const body = await readOptionalJsonObject<{ cursors?: Record<string, unknown[]> }>(c.req);
  const result = await rewrap(c.env, body.cursors);
  await audit(c.env, p, 'security.key_rewrap', null, result.remaining ? 'partial' : 'ok');
  return c.json(result);
});
securityRoutes.post('/security/totp/setup', async c => {
  requireOwner(c.get('principal'), true);
  const owner = await c.env.DB.prepare('SELECT login_totp FROM vv_owner WHERE id=1').first<{ login_totp: string | null }>();
  assert(!owner?.login_totp, 'already_enabled', '请先关闭现有登录验证器', 409);
  const totp = new OTPAuth.TOTP({ issuer: 'V Verify', label: 'Owner login', secret: new OTPAuth.Secret({ size: 20 }) });
  const encrypted = await encrypt(JSON.stringify({ secret: totp.secret.base32, expires: Date.now() + 600_000 }), c.env.MASTER_KEY, `totp-setup:${c.get('principal').id}`);
  await c.env.DB.prepare("INSERT OR REPLACE INTO vv_settings(key,value) VALUES('login_totp_pending',?)").bind(encrypted).run();
  return c.json({ uri: totp.toString(), secret: totp.secret.base32 });
});
securityRoutes.post('/security/totp/confirm', async c => {
  const p = c.get('principal'); requireOwner(p, true);
  const { code } = await readJsonObject<{ code: string }>(c.req);
  assert(typeof code === 'string' && /^\d{6}$/.test(code), 'invalid_input', '请输入六位动态码');
  const row = await c.env.DB.prepare("SELECT value FROM vv_settings WHERE key='login_totp_pending'").first<{ value: string }>();
  assert(row, 'setup_expired', '请重新开始设置', 409);
  let setup: { secret: string; expires: number };
  try { setup = JSON.parse(await decrypt(row.value, masterKeys(c.env), `totp-setup:${p.id}`)); }
  catch { assert(false, 'setup_expired', '请重新开始设置', 409); }
  assert(setup.expires > Date.now(), 'setup_expired', '设置已过期', 409);
  const totp = new OTPAuth.TOTP({ secret: setup.secret });
  const timestamp = Date.now(), delta = totp.validate({ token: code, timestamp, window: 1 });
  assert(delta !== null, 'invalid_code', '动态码无效');
  // Atomically verify login_totp_pending, claim login_totp, replace recovery
  // codes and revoke other sessions in one D1 batch so a quota/transient error
  // can never leave login 2FA enabled without recovery codes.
  const encryptedTotp = await encrypt(setup.secret, c.env.MASTER_KEY, 'owner:login-totp');
  const recovery = Array.from({ length: 10 }, () => randomToken().slice(0, 24));
  const hashes = await Promise.all(recovery.map(sha256));
  const batch = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM vv_recovery_codes WHERE (SELECT login_totp FROM vv_owner WHERE id=1) IS NULL AND EXISTS(SELECT 1 FROM vv_settings WHERE key='login_totp_pending' AND value=?)")
      .bind(row.value),
    c.env.DB.prepare("UPDATE vv_owner SET login_totp=?,last_totp_step=? WHERE id=1 AND login_totp IS NULL AND EXISTS(SELECT 1 FROM vv_settings WHERE key='login_totp_pending' AND value=?)")
      .bind(encryptedTotp, Math.floor(timestamp / 30000) + delta, row.value),
    c.env.DB.prepare("DELETE FROM vv_settings WHERE key='login_totp_pending' AND value=? AND EXISTS(SELECT 1 FROM vv_owner WHERE id=1 AND login_totp=?)")
      .bind(row.value, encryptedTotp),
    c.env.DB.prepare('INSERT INTO vv_recovery_codes(hash) SELECT value FROM json_each(?) WHERE EXISTS(SELECT 1 FROM vv_owner WHERE id=1 AND login_totp=?)')
      .bind(JSON.stringify(hashes), encryptedTotp),
    c.env.DB.prepare('DELETE FROM vv_sessions WHERE hash<>? AND EXISTS(SELECT 1 FROM vv_owner WHERE id=1 AND login_totp=?)')
      .bind(p.id, encryptedTotp)
  ]);
  if (batch[1].meta.changes !== 1) {
    const owner = await c.env.DB.prepare('SELECT login_totp FROM vv_owner WHERE id=1').first<{ login_totp: string | null }>();
    assert(!owner?.login_totp, 'already_enabled', '登录验证器已启用', 409);
    assert(false, 'setup_expired', '设置已处理或过期，请刷新重试', 409);
  }
  assert(batch[2].meta.changes === 1, 'setup_expired', '设置已处理或过期，请刷新重试', 409);
  await audit(c.env, 'owner', 'security.totp.enable', null);
  return c.json({ status: 'ok', recovery_codes: recovery, warning: '仅本次显示；请离线保存恢复码' });
});
securityRoutes.delete('/security/totp', async c => {
  const p = c.get('principal'); requireOwner(p, true);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE vv_owner SET login_totp=NULL,last_totp_step=NULL WHERE id=1'),
    c.env.DB.prepare("DELETE FROM vv_settings WHERE key='login_totp_pending'"),
    c.env.DB.prepare('DELETE FROM vv_recovery_codes'),
    c.env.DB.prepare('DELETE FROM vv_sessions WHERE hash<>?').bind(p.id)
  ]);
  await audit(c.env, 'owner', 'security.totp.disable', null);
  return c.json({ status: 'ok' });
});
// Old password + new password (+ confirmation in the UI). When login TOTP is
// enabled, recent re-verification is required before consuming rate limit.
securityRoutes.post('/security/password', async c => {
  const p = c.get('principal'); requireOwner(p);
  const owner = await c.env.DB.prepare('SELECT password_hash,login_totp FROM vv_owner WHERE id=1').first<{ password_hash: string; login_totp: string | null }>();
  if (owner?.login_totp) requireOwner(p, true);
  await rateLimit(c.env, `password:${p.id}`, 10, 300);
  await rateLimit(c.env, 'owner_factor:global', 20, 300);
  const { current_password: current, password, revoke_api_keys: revokeApiKeys } = await readJsonObject<{ current_password?: string; password: string; revoke_api_keys?: boolean }>(c.req);
  assert(revokeApiKeys === undefined || typeof revokeApiKeys === 'boolean', 'invalid_input', '撤销 API Key 参数无效');
  if (!(owner && typeof current === 'string' && current.length <= 1024 && await verifyPassword(current, owner.password_hash))) {
    await audit(c.env, 'owner', 'security.password.update', null, 'denied');
    assert(false, 'invalid_credentials', '旧密码错误', 401);
  }
  assert(typeof password === 'string' && password.length >= 12 && password.length <= 1024, 'invalid_password', '密码长度必须为 12–1024 字符');
  assert(password !== current, 'invalid_password', '新密码不能与旧密码相同');
  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare('UPDATE vv_owner SET password_hash=? WHERE id=1').bind(await hashPassword(password)),
    c.env.DB.prepare('DELETE FROM vv_sessions WHERE hash<>?').bind(p.id),
    c.env.DB.prepare("DELETE FROM vv_settings WHERE key='login_totp_pending'")
  ];
  if (revokeApiKeys) {
    statements.push(c.env.DB.prepare('UPDATE vv_api_keys SET revoked_at=? WHERE revoked_at IS NULL').bind(Date.now()));
  }
  await c.env.DB.batch(statements);
  await audit(c.env, 'owner', 'security.password.update', revokeApiKeys ? 'revoke_keys' : null);
  return c.json({ status: 'ok' });
});
