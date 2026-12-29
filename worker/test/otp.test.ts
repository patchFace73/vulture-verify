import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import * as OTPAuth from 'otpauth';
import { otpInput, otpUri, parseImport, previewImport, twoFauth, twoFauthText } from '../src/otp/formats';
import { createEntry, advanceHotp, totpCode, updateEntry } from '../src/otp/service';
import { encrypt, decrypt } from '../src/auth/crypto';
import type { Env, Principal } from '../src/types';
const bindings = env as unknown as Env;
const owner: Principal = { kind: 'owner', id: 'test-owner', scopes: ['otp:read', 'otp:manage', 'otp:advance'], mailboxIds: null };
const secret = OTPAuth.Secret.fromUTF8('12345678901234567890').base32;
const input = (patch = {}) => otpInput({ name: 'owner@example.test', issuer: 'Example', secret, ...patch });
describe('2FAuth 8.0.2 原生格式边界', () => {
  it('URI明确issuer时保留完整冒号标签，缺少issuer时沿用传统分隔且冲突报错', () => {
    for (const patch of [{ name: 'account', issuer: 'team:service' }, { name: 'team:account', issuer: '' }, { name: ':account:', issuer: ':issuer:' }, { name: '用户:%2F &', issuer: '服务:%3A' }]) {
      const entry = input(patch), result = parseImport(otpUri(entry));
      expect(result.errors).toEqual([]); expect(result.items[0].entry).toEqual(entry);
    }
    expect(parseImport(`otpauth://totp/Legacy:account?secret=${secret}`).items[0].entry).toMatchObject({ name: 'account', issuer: 'Legacy' });
    expect(parseImport(`otpauth://totp/Other:account?secret=${secret}&issuer=Different`).errors[0].code).toBe('invalid_uri');
    expect(parseImport(`otpauth://totp/account?secret=${secret}&issuer=OnlyQuery`).items[0].entry).toMatchObject({ name: 'account', issuer: 'OnlyQuery' });
  });
  it('实体文字在官方预解码前保持JSON有效，往返标签原样', () => {
    const entry = input({ name: 'literal &quot; account', issuer: 'literal &amp; &lt; &#039;' });
    const text = twoFauthText([entry]);
    expect(text).not.toContain('&');
    expect(parseImport(text).items[0].entry).toEqual(entry);
  });
  it.each([{ name: 'team:account' }, { issuer: 'team:service' }, { issuer: 'Steam' }, { issuer: 'sTeAm' }])('拒绝官方无法无损保存或会改算法的标签 %j', patch => {
    const entry = input(patch);
    expect(() => twoFauthText([entry])).toThrow(/2FAuth 8.0.2/);
    expect(otpUri(entry)).toContain('otpauth://totp/');
  });
});
const vectors = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826']
];
describe('业务 OTP 算法与状态', () => {
  it.each(['SHA1', 'SHA256', 'SHA512'])('RFC6238 %s 标准向量和周期边界，读取不修改条目', async algorithm => {
    const index = ['SHA1', 'SHA256', 'SHA512'].indexOf(algorithm);
    const raw = ['12345678901234567890', '12345678901234567890123456789012', '1234567890123456789012345678901234567890123456789012345678901234'][index];
    const entry = await createEntry(bindings, owner, input({ algorithm, digits: 8, secret: OTPAuth.Secret.fromUTF8(raw).base32 }));
    for (const vector of vectors) expect((await totpCode(bindings, owner, entry.id, Number(vector[0]) * 1000)).code).toBe(vector[index + 1]);
    expect((await totpCode(bindings, owner, entry.id, 59999)).remaining_seconds).toBe(1);
    expect((await totpCode(bindings, owner, entry.id, 60000)).remaining_seconds).toBe(30);
    expect(await env.DB.prepare('SELECT counter,version FROM vv_otp_entries WHERE id=?').bind(entry.id).first()).toEqual({ counter: 0, version: 1 });
  });
  it('RFC4226 HOTP 十个向量、显式推进和安全输出', async () => {
    const entry = await createEntry(bindings, owner, input({ kind: 'hotp' }));
    expect(JSON.stringify(entry)).not.toContain(secret);
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    for (let i = 0; i < expected.length; i++) expect(await advanceHotp(bindings, owner, entry.id, `vector-${i}`)).toMatchObject({ counter: i, code: expected[i] });
    await expect(totpCode(bindings, owner, entry.id)).rejects.toMatchObject({ code: 'hotp_requires_post' });
    const row = await env.DB.prepare('SELECT counter,secret FROM vv_otp_entries WHERE id=?').bind(entry.id).first();
    expect(row.counter).toBe(10); expect(row.secret).not.toContain(secret);
    const audit = await env.DB.prepare('SELECT * FROM vv_audit_events').all();
    expect(JSON.stringify(audit)).not.toContain('755224'); expect(JSON.stringify(audit)).not.toContain(secret);
  });
  it('A11 同幂等键并发只推进一次，修改 secret 后重试仍返回原发行结果', async () => {
    const entry = await createEntry(bindings, owner, input({ kind: 'hotp' }));
    const results = await Promise.all(Array.from({ length: 5 }, () => advanceHotp(bindings, owner, entry.id, 'retry-one-request')));
    expect(new Set(results.map(r => r.code))).toEqual(new Set(['755224'])); expect(new Set(results.map(r => r.counter))).toEqual(new Set([0]));
    expect((await env.DB.prepare('SELECT counter FROM vv_otp_entries').first()).counter).toBe(1);
    await updateEntry(bindings, owner, entry.id, { secret: 'JBSWY3DPEHPK3PXP' });
    expect(await advanceHotp(bindings, owner, entry.id, 'retry-one-request')).toMatchObject({ code: '755224', counter: 0, replayed: true });
    await expect(updateEntry(bindings, owner, entry.id, { counter: 0 })).rejects.toMatchObject({ code: 'counter_rollback' });
  });
  it('A11 不同幂等键并发不重复计数器，10 位输出保留前导零', async () => {
    const entry = await createEntry(bindings, owner, input({ kind: 'hotp', digits: 10 }));
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => advanceHotp(bindings, owner, entry.id, `parallel-${i}`)));
    expect(results.map(r => r.counter).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(results.every(r => /^\d{10}$/.test(r.code))).toBe(true);
    expect(results.find(r => r.counter === 0)?.code).toBe('1284755224');
  });
  it('只读 Key 不能推进；分组与关联邮箱已移除，传入值不被保存', async () => {
    const entry = await createEntry(bindings, owner, input({ kind: 'hotp', group_id: 'other', mailbox_id: 'mb_missing' }));
    expect(entry).toMatchObject({ group_id: '', mailbox_id: null });
    await expect(advanceHotp(bindings, { ...owner, scopes: ['otp:read'] }, entry.id, 'not-allowed')).rejects.toMatchObject({ code: 'forbidden' });
    expect(await updateEntry(bindings, owner, entry.id, { group_id: 'other' })).toMatchObject({ group_id: '' });
  });
  it('A18 复制加密状态后以备份主密钥恢复，错误密钥不能解密', async () => {
    const entry = await createEntry(bindings, owner, input());
    const row = await env.DB.prepare('SELECT secret FROM vv_otp_entries WHERE id=?').bind(entry.id).first<{ secret: string }>();
    const backup = JSON.parse(JSON.stringify({ cipher: row!.secret, id: entry.id, master: bindings.MASTER_KEY }));
    expect(await decrypt(backup.cipher, backup.master, `otp:${backup.id}`)).toBe(secret);
    await expect(decrypt(backup.cipher, '2'.repeat(64), `otp:${backup.id}`)).rejects.toThrow();
    // This is cryptographic state round-trip; complete DB/object backup restore
    // is a separate deployment acceptance exercise, not claimed here.
  });
});
describe('业务 OTP 导入格式', () => {
  it('URI 和 2FAuth schema 1 往返保留算法、位数、周期和计数器', () => {
    const entries = [input({ algorithm: 'SHA512', digits: 10, period: 45, issuer: '服务 名称' }), input({ kind: 'hotp', counter: 12345, digits: 7 })];
    for (const entry of entries) expect(parseImport(otpUri(entry)).items[0].entry).toEqual(entry);
    const exported = twoFauth(entries);
    // Official MigratorFactory selects its JSON importer by this prefix.
    expect(exported.app.startsWith('2fauth_')).toBe(true); expect(exported.producer).toBe('v-verify');
    expect(exported.data.map(item => item.legacy_uri)).toEqual(entries.map(otpUri));
    expect(parseImport(JSON.stringify(exported)).items.map(i => i.entry)).toEqual(entries);
    expect(JSON.stringify(previewImport(entries.map(otpUri).join('\n')))).not.toContain(secret);
  });
  it('A12 Aegis 明文逐项参数预览，加密备份明确拒绝', () => {
    const aegis = { version: 1, header: { slots: null }, db: { version: 3, entries: [{ type: 'totp', name: 'Account', issuer: 'Issuer', info: { secret, algo: 'SHA256', digits: 8, period: 45 } }, { type: 'steam', name: 'unsupported', info: { secret } }] } };
    const parsed = parseImport(JSON.stringify(aegis));
    expect(parsed.items[0].entry).toMatchObject({ algorithm: 'SHA256', digits: 8, period: 45 }); expect(parsed.errors[0].code).toBe('unsupported_otp');
    expect(() => parseImport(JSON.stringify({ db: 'ciphertext', header: { slots: [{}] } }))).toThrow('不支持 Aegis 加密备份');
  });
  it('无效 Base32、算法、参数不静默使用默认；逐行错误不回显 secret', () => {
    const bad = ['otpauth://totp/Bad?secret=invalid-secret', `otpauth://totp/Bad?secret=${secret}&algorithm=MD5`, `otpauth://totp/Bad?secret=${secret}&digits=5`, `otpauth://hotp/Bad?secret=${secret}`];
    const result = parseImport(bad.join('\n')); expect(result.items).toHaveLength(0); expect(result.errors).toHaveLength(4);
    expect(JSON.stringify(result.errors)).not.toContain(secret);
    expect(() => otpInput(input({ counter: Number.MAX_SAFE_INTEGER + 1 }))).toThrow();
  });
  it('Google 迁移 v1 多页批次完整性和字段映射', () => {
    const integer = (n: number) => { const out: number[] = []; do { out.push((n & 127) | (n >= 128 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return out; };
    const field = (n: number, value: number | number[]) => typeof value === 'number' ? [...integer(n * 8), ...integer(value)] : [...integer(n * 8 + 2), ...integer(value.length), ...value];
    const bytes = (s: string) => [...new TextEncoder().encode(s)];
    const entry = [...field(1, bytes('12345678901234567890')), ...field(2, bytes('account')), ...field(3, bytes('issuer')), ...field(4, 1), ...field(5, 1), ...field(6, 2)];
    const page = (index: number) => 'otpauth-migration://offline?data=' + encodeURIComponent(btoa(String.fromCharCode(...[...field(1, entry), ...field(2, 1), ...field(3, 2), ...field(4, index), ...field(5, 123)])));
    expect(() => parseImport(page(0))).toThrow('批次不完整');
    expect(() => parseImport(page(0) + '\n' + page(0))).toThrow('批次不完整');
    const result = parseImport(page(1) + '\n' + page(0)); expect(result.items).toHaveLength(2);
    expect(result.items[0].entry).toMatchObject({ name: 'account', issuer: 'issuer', kind: 'totp', algorithm: 'SHA1', digits: 6, secret });
  });
});

// Exercise HTTP grants and protected export, beyond direct service tests.
describe('OTP HTTP 合同', () => {
  it('导出必须重新验证，普通列表不泄露 secret；HOTP GET 不消耗', async () => {
    const { app } = await import('../src/worker');
    const { sha256, hashPassword } = await import('../src/auth/crypto');
    const token = 'vv_otp_fixture_key', password = 'synthetic-owner-password';
    await env.DB.prepare('INSERT INTO vv_owner(id,password_hash,created_at) VALUES(1,?,?)').bind(await hashPassword(password), Date.now()).run();
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('otp-key', 'OTP fixture', await sha256(token), '["otp:read","otp:manage","otp:advance","credentials:export"]', Date.now()).run();
    const request = (path: string, body?: any, method = body === undefined ? 'GET' : 'POST') => app.request('https://verify.test/api/v1' + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, bindings);
    const created = await (await request('/otp/entries', input({ kind: 'hotp' }))).json();
    expect((await request(`/otp/${created.id}/code`)).status).toBe(409);
    expect(await (await request('/otp/entries')).text()).not.toContain(secret);
    expect((await request('/otp/export', { ids: [created.id], format: 'uris' })).status).toBe(403);
    const exported = await request('/otp/export', { ids: [created.id], format: 'uris', password });
    expect(exported.status).toBe(200); expect((await exported.json()).text).toContain(secret);
    expect((await request(`/otp/entries/${created.id}/secret`, {})).status).toBe(403);
    const revealed = await request(`/otp/entries/${created.id}/secret`, { password });
    expect(revealed.status).toBe(200);
    expect(await revealed.json()).toMatchObject({ id: created.id, secret, uri: expect.stringContaining(`secret=${secret}`) });
    expect((await request('/otp/groups')).status).toBe(404); // grouping is by issuer, no group API
  });
  it('查看 2FA 密钥：登录不算验证，启用登录验证器时必须验证 2FA，通过后 5 分钟内可查看并记日志', async () => {
    const { app } = await import('../src/worker');
    const { encrypt, hashPassword, sha256, randomToken } = await import('../src/auth/crypto');
    const loginTotpSecret = 'JBSWY3DPEHPK3PXP', password = 'synthetic-owner-password';
    await env.DB.prepare('INSERT INTO vv_owner(id,password_hash,login_totp,created_at) VALUES(1,?,?,?)')
      .bind(await hashPassword(password), await encrypt(loginTotpSecret, bindings.MASTER_KEY, 'owner:login-totp'), Date.now()).run();
    const cookie = randomToken(), csrf = 'otp-secret-csrf';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)')
      .bind(await sha256(cookie), csrf, Date.now() + 86400_000, 0, Date.now()).run();
    const call = (path: string, body?: unknown) => app.request(`${bindings.APP_ORIGIN}${path}`, {
      method: 'POST', headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {})
    }, bindings);
    const created = await (await call('/api/v1/otp/entries', input({ name: 'reveal@acme.example', issuer: 'Acme' }))).json();
    // Fresh login without reauth is refused.
    const denied = await call(`/api/v1/otp/entries/${created.id}/secret`);
    expect(denied.status).toBe(403); expect((await denied.json()).error.code).toBe('reauth_required');
    // Password cannot bypass enabled login 2FA.
    expect((await call('/auth/reauth', { password })).status).toBe(401);
    const code = new OTPAuth.TOTP({ secret: loginTotpSecret }).generate();
    expect((await call('/auth/reauth', { totp: code })).status).toBe(200);
    // Verified: secret and otpauth URI are returned; audit logs entry id without secret.
    const revealed = await call(`/api/v1/otp/entries/${created.id}/secret`);
    expect(revealed.status).toBe(200);
    expect(await revealed.json()).toMatchObject({ id: created.id, name: 'reveal@acme.example', issuer: 'Acme', secret, uri: expect.stringContaining(`secret=${secret}`) });
    const auditRows = (await env.DB.prepare("SELECT actor,action,resource,result FROM vv_audit_events WHERE action='otp.secret.read' ORDER BY created_at,rowid").all()).results;
    expect(auditRows).toEqual([
      { actor: 'owner', action: 'otp.secret.read', resource: created.id, result: 'denied' },
      { actor: 'owner', action: 'otp.secret.read', resource: created.id, result: 'ok' }
    ]);
    // Also works for export within the 5-minute window without re-prompting.
    expect((await call('/api/v1/otp/export', { ids: [created.id], format: 'uris' })).status).toBe(200);
  });
  it('同一 secret 重复添加返回 409 并点名已有条目；allow_duplicate 放行；替换 secret 同样查重；导入预览标出重复并默认跳过', async () => {
    const { app } = await import('../src/worker');
    const { sha256 } = await import('../src/auth/crypto');
    const token = 'vv_otp_duplicate_key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('dup-key', 'dup', await sha256(token), '["otp:read","otp:manage"]', Date.now()).run();
    const request = (path: string, body?: any, method = body === undefined ? 'GET' : 'POST') => app.request('https://verify.test/api/v1' + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, bindings);
    const other = OTPAuth.Secret.fromUTF8('a-different-secret-1').base32;
    const first = await (await request('/otp/entries', input({ name: 'alice@acme.example', issuer: 'Acme' }))).json();
    // Same secret again (even with a different name, lower-case / spaced Base32): 409 naming the existing entry.
    const dup = await request('/otp/entries', input({ name: 'alice-copy@acme.example', issuer: 'Acme' }));
    expect(dup.status).toBe(409);
    const body = await dup.json(); expect(body.error.code).toBe('duplicate_secret'); expect(body.error.message).toContain('Acme · alice@acme.example'); expect(JSON.stringify(body)).not.toContain(secret);
    const forced = await request('/otp/entries', { ...input({ name: 'alice-copy@acme.example', issuer: 'Acme' }), allow_duplicate: true });
    expect(forced.status).toBe(201);
    // Replacing an entry's secret with another entry's secret is refused; keeping its own is fine.
    const second = await (await request('/otp/entries', input({ name: 'bob@acme.example', secret: other }))).json();
    expect((await request(`/otp/entries/${second.id}`, { secret }, 'PATCH')).status).toBe(409);
    expect((await request(`/otp/entries/${second.id}`, { secret: other, notes: 'same secret, new note' }, 'PATCH')).status).toBe(200);
    expect((await request(`/otp/entries/${second.id}`, { notes: 'metadata only' }, 'PATCH')).status).toBe(200);
    expect((await request(`/otp/entries/${second.id}`, { secret, allow_duplicate: true }, 'PATCH')).status).toBe(200);
    // Import: preview flags duplicates of existing entries and within the batch; confirm skips them unless asked.
    const fresh = OTPAuth.Secret.fromUTF8('brand-new-secret-abc').base32;
    const text = [otpUri(input({ name: 'imp-dup', issuer: 'Acme' })), otpUri(input({ name: 'imp-new', secret: fresh })), otpUri(input({ name: 'imp-new-again', secret: fresh }))].join('\n');
    const preview = await (await request('/otp/import', { text })).json();
    expect(preview.duplicates).toBe(2);
    expect(preview.items.map((i: any) => i.duplicate_of)).toEqual([expect.stringContaining('Acme · alice@acme.example'), null, expect.stringContaining('第 2 项')]);
    expect(preview.items.map((i: any) => i.duplicate_kind)).toEqual(['existing', null, 'batch']);
    expect(JSON.stringify(preview)).not.toContain(secret); expect(JSON.stringify(preview)).not.toContain(fresh);
    const imported = await (await request('/otp/import', { text, confirm: true })).json();
    expect(imported.items.map((i: any) => i.status)).toEqual(['duplicate', 'imported', 'duplicate']);
    const before = (await env.DB.prepare('SELECT count(*) AS n FROM vv_otp_entries').first<{ n: number }>())!.n;
    // Asked to include duplicates: all three are saved (imp-new now duplicates the entry the previous run created).
    const included = await (await request('/otp/import', { text, confirm: true, include_duplicates: true })).json();
    expect(included.items.map((i: any) => i.status)).toEqual(['imported', 'imported', 'imported']);
    expect(included.items.every((i: any) => typeof i.duplicate_of === 'string')).toBe(true);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_otp_entries').first<{ n: number }>())!.n).toBe(before + 3);
    void first;
  });
});

it('PRD 按名称查找在授权范围内判断歧义，规范路由提供 TOTP/HOTP', async () => {
  const { app } = await import('../src/worker'), { sha256 } = await import('../src/auth/crypto');
  const token = 'vv_named_otp_key';
  await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('named-key', 'Named', await sha256(token), '["otp:read","otp:advance"]', Date.now()).run();
  const request = (path: string, method = 'GET') => app.request(`https://verify.test/api/v1${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'named-otp-request' } }, bindings);
  const first = await createEntry(bindings, owner, input({ name: 'Duplicate', secret: OTPAuth.Secret.fromUTF8('named-secret-value-1').base32 }));
  expect((await request(`/otp/${first.id}`)).status).toBe(200);
  expect((await request('/otp?name=Duplicate')).status).toBe(200);
  await createEntry(bindings, owner, input({ name: 'Duplicate', issuer: 'Other', secret: OTPAuth.Secret.fromUTF8('named-secret-value-2').base32 }));
  expect((await request('/otp?name=Duplicate')).status).toBe(409);
  const hotp = await createEntry(bindings, owner, input({ kind: 'hotp' }));
  expect((await (await request(`/otp/${hotp.id}/next`, 'POST')).json()).code).toBe('755224');
});

describe('OTP 审计加固：预解析上限、盲索引查重、多格式导入与收藏排序', () => {
  it('超过 1000 项或单条 URI 超过 2048 字符在解析前拒绝', () => {
    const tooMany = Array.from({ length: 1001 }, (_, i) => `otpauth://totp/a${i}?secret=${secret}`).join('\n');
    expect(() => parseImport(tooMany)).toThrow(/1–1000/);
    const longUri = `otpauth://totp/${'a'.repeat(2050)}?secret=${secret}`;
    expect(parseImport(longUri).errors[0].code).toBe('invalid_uri');
  });
  it('支持 Google 迁移 proto3 默认枚举 0、空账户名回退，以及 Bitwarden / 2FAS JSON 导入', () => {
    const integer = (n: number) => { const out: number[] = []; do { out.push((n & 127) | (n >= 128 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return out; };
    const field = (n: number, value: number | number[]) => typeof value === 'number' ? [...integer(n * 8), ...integer(value)] : [...integer(n * 8 + 2), ...integer(value.length), ...value];
    const bytes = (s: string) => [...new TextEncoder().encode(s)];
    // Algorithm/digits/type omitted (default 0 in proto3), name empty, issuer present.
    const entry = [...field(1, bytes('12345678901234567890')), ...field(3, bytes('GitHub'))];
    const page = 'otpauth-migration://offline?data=' + encodeURIComponent(btoa(String.fromCharCode(...[...field(1, entry), ...field(2, 1), ...field(3, 1), ...field(4, 0), ...field(5, 1)])));
    const ga = parseImport(page);
    expect(ga.errors).toEqual([]);
    expect(ga.items[0].entry).toMatchObject({ name: 'GitHub', issuer: 'GitHub', kind: 'totp', algorithm: 'SHA1', digits: 6 });

    const bw = parseImport(JSON.stringify({ items: [{ name: 'NoTotp', login: { username: 'u' } }, { name: 'Cloudflare', login: { username: 'admin@example.test', totp: secret } }] }));
    expect(bw.format).toBe('bitwarden-json'); expect(bw.items).toHaveLength(1);
    expect(bw.items[0].entry).toMatchObject({ name: 'admin@example.test', issuer: 'Cloudflare', secret });

    const twofas = parseImport(JSON.stringify({ services: [{ name: 'GitLab', secret, otp: { account: 'dev@example.test', tokenType: 'TOTP', algorithm: 'SHA256', digits: 8, period: 30 } }] }));
    expect(twofas.format).toBe('2fas-json'); expect(twofas.items).toHaveLength(1);
    expect(twofas.items[0].entry).toMatchObject({ name: 'dev@example.test', issuer: 'GitLab', algorithm: 'SHA256', digits: 8 });
  });
  it('盲索引懒回填查重 + 收藏置顶且编辑元数据不泄露 secret_hmac', async () => {
    const { app } = await import('../src/worker'), { sha256 } = await import('../src/auth/crypto');
    const token = 'vv_otp_fav_key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('fav-key', 'fav', await sha256(token), '["otp:read","otp:manage"]', Date.now()).run();
    const request = (path: string, body?: any, method = body === undefined ? 'GET' : 'POST') => app.request('https://verify.test/api/v1' + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, bindings);
    const a = await (await request('/otp/entries', input({ name: 'alpha', issuer: 'AAA', secret }))).json();
    const b = await (await request('/otp/entries', input({ name: 'zeta', issuer: 'ZZZ', secret: OTPAuth.Secret.fromUTF8('second-unique-secret!').base32 }))).json();
    // Simulate legacy pre-0019 row without secret_hmac; duplicate check must lazily backfill and still catch duplicates.
    await env.DB.prepare('UPDATE vv_otp_entries SET secret_hmac=NULL WHERE id=?').bind(a.id).run();
    expect((await request('/otp/entries', input({ name: 'dup', issuer: 'Other', secret }))).status).toBe(409);
    expect(await env.DB.prepare('SELECT secret_hmac FROM vv_otp_entries WHERE id=?').bind(a.id).first('secret_hmac')).toBeTruthy();
    // Favorite ZZZ so it sorts ahead of AAA; response never exposes secret_hmac.
    const patched = await (await request(`/otp/entries/${b.id}`, { is_favorite: true }, 'PATCH')).json();
    expect(patched.is_favorite).toBe(true); expect('secret_hmac' in patched).toBe(false);
    const list = (await (await request('/otp/entries')).json()).items;
    expect(list[0].id).toBe(b.id); expect(list[0].is_favorite).toBe(true); expect(list[1].is_favorite).toBe(false);
  });
  it('拒绝孤立 UTF-16 代理项、明确提示 2FAS STEAM 不支持、懒回填跳过损坏密文不阻塞新建', async () => {
    expect(() => otpInput({ name: 'bad\ud800label', issuer: 'Acme', secret })).toThrow();
    expect(otpUri({ name: 'bad\ud800label', issuer: 'Acme', kind: 'totp', secret, algorithm: 'SHA1', digits: 6, period: 30, counter: 0, group_id: '', mailbox_id: null, icon: '', notes: '' })).toContain('otpauth://totp/');
    const steam2fas = parseImport(JSON.stringify({ services: [{ name: 'Steam', secret, otp: { tokenType: 'STEAM', account: 'u' } }] }));
    expect(steam2fas.errors[0].message).toContain('Steam');
    // Corrupt legacy row with secret_hmac=NULL must not brick creating new OTP entries.
    const { app } = await import('../src/worker'), { sha256 } = await import('../src/auth/crypto');
    const token = 'vv_otp_corrupt_key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('corrupt-key', 'corrupt', await sha256(token), '["otp:read","otp:manage"]', Date.now()).run();
    await env.DB.prepare("INSERT INTO vv_otp_entries(id,name,kind,secret,secret_hmac,algorithm,digits,period,created_at) VALUES('otp_corrupt','bad','totp','v1.bad.bad',NULL,'SHA1',6,30,0)").run();
    const res = await app.request('https://verify.test/api/v1/otp/entries', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input({ name: 'good', issuer: 'OK', secret: OTPAuth.Secret.fromUTF8('third-unique-secret!!').base32 }))
    }, bindings);
    expect(res.status).toBe(201);
  });
  it('大写 otpauth://TOTP、加密 2FAS/Bitwarden 拒绝、2FAS otp.label 回退与子集 indexes 去重导入', async () => {
    const upper = parseImport(`otpauth://TOTP/Acme:alice%40acme.example?SECRET=${secret}&ISSUER=Acme&DIGITS=6&PERIOD=30`);
    expect(upper.errors).toEqual([]);
    expect(upper.items[0].entry).toMatchObject({ kind: 'totp', name: 'alice@acme.example', issuer: 'Acme', secret });
    expect(() => parseImport(JSON.stringify({ servicesEncrypted: 'cipher' }))).toThrow();
    expect(() => parseImport(JSON.stringify({ encrypted: true, items: [] }))).toThrow();
    const labelFallback = parseImport(JSON.stringify({ services: [{ name: 'Svc', secret, otp: { label: 'Svc:bob@example.com', tokenType: 'totp' } }] }));
    expect(labelFallback.errors).toEqual([]);
    expect(labelFallback.items[0].entry).toMatchObject({ issuer: 'Svc', name: 'bob@example.com' });
    // 2FAS HOTP period: 0 normalizes to 30 and AWS IAM colon-containing labels import cleanly.
    const hotpZero = parseImport(JSON.stringify({ services: [{ name: 'Token', secret, otp: { tokenType: 'HOTP', account: 'u1', period: 0, counter: 5 } }] }));
    expect(hotpZero.errors).toEqual([]);
    expect(hotpZero.items[0].entry).toMatchObject({ kind: 'hotp', period: 30, counter: 5 });
    const awsUri = parseImport(`otpauth://totp/arn:aws:iam::123456789012:mfa/alice?secret=${secret}&issuer=Amazon%20Web%20Services`);
    expect(awsUri.errors).toEqual([]);
    expect(awsUri.items[0].entry).toMatchObject({ issuer: 'Amazon Web Services', name: 'arn:aws:iam::123456789012:mfa/alice' });
    // Trimmed name/issuer round-trips cleanly.
    const trimmed = otpInput({ name: '  alice  ', issuer: '  Acme  ', secret });
    expect(trimmed).toMatchObject({ name: 'alice', issuer: 'Acme' });
    // Subset selection during confirm only deduplicates within selected indexes.
    const { app } = await import('../src/worker'), { sha256 } = await import('../src/auth/crypto');
    const token = 'vv_otp_subset_key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('subset-key', 'subset', await sha256(token), '["otp:read","otp:manage"]', Date.now()).run();
    const fresh = OTPAuth.Secret.fromUTF8('subset-unique-secret!').base32;
    const text = [otpUri(input({ name: 'first', secret: fresh })), otpUri(input({ name: 'second', secret: fresh }))].join('\n');
    const imported = await (await app.request('https://verify.test/api/v1/otp/import', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, confirm: true, indexes: [2] })
    }, bindings)).json();
    expect(imported.items).toHaveLength(1);
    expect(imported.items[0]).toMatchObject({ index: 2, status: 'imported' });
  });
  it('导出触发 429 rate_limited 时不写入 denied 审计日志', async () => {
    const { app } = await import('../src/worker'), { sha256 } = await import('../src/auth/crypto');
    const token = 'vv_otp_rl_export_key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('rl-export-key', 'rl-export', await sha256(token), '["otp:read","credentials:export"]', Date.now()).run();
    const entry = await createEntry(bindings, owner, input({ name: 'rl-export@example.test', secret: OTPAuth.Secret.fromUTF8('ratelimit-export-key!').base32 }));
    const ownerCookie = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''), csrf = 'rl-csrf';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)').bind(await sha256(ownerCookie), csrf, Date.now() + 3600_000, Date.now(), Date.now()).run();
    // API key export calls verifyOwnerFactor, which requires owner password/totp; check owner password is set or verify 5 calls with owner factor.
    const { hashPassword } = await import('../src/auth/crypto');
    await env.DB.prepare('INSERT OR REPLACE INTO vv_owner(id,password_hash,login_totp,created_at) VALUES(1,?,NULL,?)').bind(await hashPassword('rl-owner-password-123'), Date.now()).run();
    for (let i = 0; i < 5; i++) {
      const ok = await app.request('https://verify.test/api/v1/otp/export', {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [entry.id], format: 'uris', password: 'rl-owner-password-123' })
      }, bindings);
      expect(ok.status).toBe(200);
    }
    const before = (await env.DB.prepare('SELECT count(*) AS n FROM vv_audit_events').first<{ n: number }>())!.n;
    const limited = await app.request('https://verify.test/api/v1/otp/export', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [entry.id], format: 'uris', password: 'rl-owner-password-123' })
    }, bindings);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error?.code).toBe('rate_limited');
    const after = (await env.DB.prepare('SELECT count(*) AS n FROM vv_audit_events').first<{ n: number }>())!.n;
    expect(after).toBe(before);

    // Non-string secret on PATCH returns 400 invalid_otp; invalid source query on /code returns 400 invalid_source.
    const manageToken = 'vv_otp_type_check_key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('type-check-key', 'tc', await sha256(manageToken), '["otp:manage","mail:read"]', Date.now()).run();
    for (const bad of [null, 123]) {
      const r = await app.request(`https://verify.test/api/v1/otp/entries/${entry.id}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${manageToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: bad })
      }, bindings);
      expect(r.status).toBe(400);
      expect((await r.json()).error?.code).toBe('invalid_otp');
    }
    const badSrc = await app.request('https://verify.test/api/v1/code?address=a@example.test&source=evil', {
      headers: { Authorization: `Bearer ${manageToken}` }
    }, bindings);
    expect(badSrc.status).toBe(400);
    expect((await badSrc.json()).error?.code).toBe('invalid_source');
  });
});
