import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt, keyId, masterKeys } from '../src/auth/crypto';
import { keyStatus, rewrap } from '../src/auth/rekey';
import type { Env } from '../src/types';
const bindings = env as unknown as Env;
const OLD = 'a'.repeat(64), NEW = 'b'.repeat(64);
// A v1 ciphertext exactly as the previous code wrote it (no key id).
async function v1(value: string, key: string, context: string) {
  const raw = Uint8Array.from(key.match(/../g)!, h => parseInt(h, 16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const k = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(context) }, k, new TextEncoder().encode(value)));
  const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
  return `v1.${b64(iv)}.${b64(data)}`;
}
describe('主密钥轮换', () => {
  it('v1 仍可读；新密文为 v2 且带密钥指纹；按指纹选钥，缺钥明确报错', async () => {
    const legacy = await v1('secret-1', OLD, 'ctx');
    expect(await decrypt(legacy, [NEW, OLD], 'ctx')).toBe('secret-1');
    const fresh = await encrypt('secret-2', NEW, 'ctx');
    expect(fresh.startsWith(`v2.${await keyId(NEW)}.`)).toBe(true);
    expect(fresh.includes(NEW)).toBe(false);
    expect(await decrypt(fresh, [OLD, NEW], 'ctx')).toBe('secret-2');
    await expect(decrypt(fresh, [OLD], 'ctx')).rejects.toMatchObject({ code: 'key_unavailable' });
    await expect(decrypt(fresh, [NEW], 'other-ctx')).rejects.toThrow(); // AAD still binds the object
    expect(masterKeys({ MASTER_KEY: NEW, MASTER_KEY_PREVIOUS: NEW })).toEqual([NEW]);
  });
  it('全量重新加密：凭据/2FA/HOTP 结果/登录 TOTP 迁到新钥；移除旧钥后仍可读；失败行计数且不改写', async () => {
    const rotating = { ...bindings, MASTER_KEY: NEW, MASTER_KEY_PREVIOUS: OLD } as Env, after = { ...bindings, MASTER_KEY: NEW } as Env;
    const cred = `cr_${crypto.randomUUID()}`, otp = `otp_${crypto.randomUUID()}`, leased = `cr_${crypto.randomUUID()}`, broken = `cr_${crypto.randomUUID()}`;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,0)').bind(cred, await v1('{"refreshToken":"r1"}', OLD, `credential:${cred}`)),
      env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,lease_owner,lease_until,created_at) VALUES(?,?,?,?,0)').bind(leased, await encrypt('{"refreshToken":"r2"}', OLD, `credential:${leased}`), 'refresher', Date.now() + 60_000),
      env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,0)').bind(broken, await v1('lost', 'c'.repeat(64), `credential:${broken}`)),
      env.DB.prepare("INSERT INTO vv_otp_entries(id,name,kind,secret,algorithm,digits,period,created_at) VALUES(?,'t','hotp',?,'SHA1',6,30,0)").bind(otp, await encrypt('JBSWY3DPEHPK3PXP', OLD, `otp:${otp}`)),
      env.DB.prepare('INSERT INTO vv_otp_issuances(entry_id,idempotency_key,counter,created_at,result) VALUES(?,?,0,0,?)').bind(otp, 'k1', await encrypt('123456', OLD, `otp-issuance:${otp}:k1`)),
      // This file's isolated database has no owner row yet, so create it.
      env.DB.prepare("INSERT OR REPLACE INTO vv_owner(id,password_hash,login_totp,created_at) VALUES(1,'x',?,0)").bind(await v1('LOGINSEED', OLD, 'owner:login-totp'))
    ]);
    const before = await keyStatus(rotating);
    expect(before.previous_key_configured).toBe(true);
    expect(before.not_current).toMatchObject({ otp_entries: 1, otp_issuances: 1, login_totp: 1 });
    const result = await rewrap(rotating);
    expect(result).toMatchObject({ otp_entries: { rewrapped: 1, failed: 0 }, otp_issuances: { rewrapped: 1, failed: 0 }, login_totp: { rewrapped: 1, failed: 0 } });
    expect(result.credentials.rewrapped).toBeGreaterThanOrEqual(1);
    expect(result.credentials.failed).toBeGreaterThanOrEqual(1); // the row under an unknown key
    const read = async (sql: string, id?: string) => (await env.DB.prepare(sql).bind(...(id ? [id] : [])).first<{ v: string }>())!.v;
    // Readable with the new key alone once the old one is removed.
    expect(await decrypt(await read('SELECT encrypted AS v FROM vv_credentials WHERE id=?', cred), masterKeys(after), `credential:${cred}`)).toBe('{"refreshToken":"r1"}');
    expect(await decrypt(await read('SELECT secret AS v FROM vv_otp_entries WHERE id=?', otp), masterKeys(after), `otp:${otp}`)).toBe('JBSWY3DPEHPK3PXP');
    expect(await decrypt(await read('SELECT result AS v FROM vv_otp_issuances WHERE entry_id=?', otp), masterKeys(after), `otp-issuance:${otp}:k1`)).toBe('123456');
    expect(await decrypt(await read('SELECT login_totp AS v FROM vv_owner WHERE id=1'), masterKeys(after), 'owner:login-totp')).toBe('LOGINSEED');
    // A credential under an active refresh lease is left for the next pass, and is
    // still counted in `remaining` so callers never drop MASTER_KEY_PREVIOUS early.
    expect(result.remaining).toBeGreaterThanOrEqual(2);
    expect((await read('SELECT encrypted AS v FROM vv_credentials WHERE id=?', leased)).startsWith(`v2.${await keyId(OLD)}.`)).toBe(true);
    expect((await read('SELECT encrypted AS v FROM vv_credentials WHERE id=?', broken)).startsWith('v1.')).toBe(true);
    expect((await read('SELECT secret_hmac AS v FROM vv_otp_entries WHERE id=?', otp)).startsWith(`v1.${await keyId(NEW)}.`)).toBe(true);
    await env.DB.prepare('UPDATE vv_credentials SET lease_owner=NULL,lease_until=NULL WHERE id=?').bind(leased).run();
    await rewrap(rotating);
    expect((await read('SELECT encrypted AS v FROM vv_credentials WHERE id=?', leased)).startsWith(`v2.${await keyId(NEW)}.`)).toBe(true);
    expect((await keyStatus(rotating)).not_current.otp_entries).toBe(0);
    await env.DB.prepare('UPDATE vv_owner SET login_totp=NULL WHERE id=1').run();
  });
  it('复合主键游标在不等长前缀（otp_1 vs otp_10）含损坏行时不死循环、不漏行', async () => {
    const rotating = { ...bindings, MASTER_KEY: NEW, MASTER_KEY_PREVIOUS: OLD } as Env, after = { ...bindings, MASTER_KEY: NEW } as Env;
    await env.DB.prepare("INSERT INTO vv_otp_entries(id,name,kind,secret,algorithm,digits,period,created_at) VALUES('otp_1','a','hotp',?,'SHA1',6,30,0),('otp_10','b','hotp',?,'SHA1',6,30,0)")
      .bind(await encrypt('JBSWY3DPEHPK3PXP', NEW, 'otp:otp_1'), await encrypt('JBSWY3DPEHPK3PXP', NEW, 'otp:otp_10')).run();
    // Corrupt rows under otp_1 and valid row under otp_10; tuple cursor must skip past otp_1 without skipping otp_10.
    const batch = [];
    for (let i = 0; i < 55; i++) {
      const k = String(i).padStart(3, '0');
      batch.push(env.DB.prepare('INSERT INTO vv_otp_issuances(entry_id,idempotency_key,counter,created_at,result) VALUES(?,?,?,0,?)')
        .bind('otp_1', k, i, await v1('bad', 'c'.repeat(64), `otp-issuance:otp_1:${k}`)));
    }
    batch.push(env.DB.prepare('INSERT INTO vv_otp_issuances(entry_id,idempotency_key,counter,created_at,result) VALUES(?,?,?,0,?)')
      .bind('otp_10', '000', 0, await encrypt('654321', OLD, 'otp-issuance:otp_10:000')));
    await env.DB.batch(batch);
    const result = await rewrap(rotating);
    expect(result.otp_issuances.failed).toBe(55);
    expect(result.otp_issuances.rewrapped).toBe(1);
    const val = (await env.DB.prepare("SELECT result FROM vv_otp_issuances WHERE entry_id='otp_10' AND idempotency_key='000'").first<{ result: string }>())!.result;
    expect(await decrypt(val, masterKeys(after), 'otp-issuance:otp_10:000')).toBe('654321');
  });
  it('损坏行不消耗写入预算，返回 cursors 可续扫并统计 failed_total', async () => {
    const rotating = { ...bindings, MASTER_KEY: NEW, MASTER_KEY_PREVIOUS: OLD } as Env, after = { ...bindings, MASTER_KEY: NEW } as Env;
    const batch = [];
    for (let i = 0; i < 60; i++) {
      const id = `cred_bad_${String(i).padStart(3, '0')}`;
      batch.push(env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,0)').bind(id, await v1('lost', 'c'.repeat(64), `credential:${id}`)));
    }
    const validId = 'cred_zzz_valid';
    batch.push(env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,0)').bind(validId, await encrypt('{"refreshToken":"ok"}', OLD, `credential:${validId}`)));
    await env.DB.batch(batch);
    const first = await rewrap(rotating);
    expect(first.failed_total).toBeGreaterThanOrEqual(60);
    expect(first.credentials.rewrapped).toBe(1);
    expect(first.cursors).toBeDefined();
    const raw = (await env.DB.prepare('SELECT encrypted FROM vv_credentials WHERE id=?').bind(validId).first<{ encrypted: string }>())!.encrypted;
    expect(await decrypt(raw, masterKeys(after), `credential:${validId}`)).toBe('{"refreshToken":"ok"}');
  });
  it('末页未满 pageLimit 时立即归零游标，避免下轮空跑与误报', async () => {
    const rotating = { ...bindings, MASTER_KEY: NEW, MASTER_KEY_PREVIOUS: OLD } as Env;
    await env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,0)')
      .bind('cred_only_bad', await v1('lost', 'c'.repeat(64), 'credential:cred_only_bad')).run();
    const res = await rewrap(rotating);
    expect(res.credentials.failed).toBe(1);
    expect(res.cursors.credentials).toEqual(['']);
  });
});
