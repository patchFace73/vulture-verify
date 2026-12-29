import { env } from 'cloudflare:workers';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { urlConfig, parseUrlMail } from '../src/sources/url-parse';
import { fetchUrl, checkUrl, publicAddress } from '../src/sources/url-http';
import { readBounded } from '../src/sources/http';
import { refreshUrl } from '../src/sources/url';
import { refreshMailbox } from '../src/sources/refresh';
import { encrypt, sha256 } from '../src/auth/crypto';
import { localCode } from '../src/mail/query';
import { app } from '../src/worker';
import type { Env, Mailbox } from '../src/types';
const bindings = env as unknown as Env, bytes = (text: string) => new TextEncoder().encode(text);
const config = (patch = {}) => urlConfig({ url: 'https://mail.example.com/api?secret=redacted', ...patch });
const sample = (patch = {}) => JSON.stringify({ id: 'message-1', subject: '验证码', from: 'no-reply@example.com', text: '验证码 012345', date: new Date().toISOString(), ...patch });
afterEach(() => vi.restoreAllMocks());
function mockUrl(body: () => Response) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).startsWith('https://cloudflare-dns.com/')
    ? Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.215.14' }] }) : body());
}
async function mailbox(conf = config()) {
  const id = crypto.randomUUID(), credential = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)').bind(credential, await encrypt(JSON.stringify(conf), bindings.MASTER_KEY, `credential:${credential}`), Date.now()).run();
  await env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,credential_id,created_at) VALUES(?,'url',?,?,?,?)").bind(id, `url:${id}`, 'URL fixture', credential, Date.now()).run();
  return (await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(id).first()) as Mailbox;
}
describe('URL 解析和身份', () => {
  it('A10 自动识别 date 不等于可信收件时间；补齐映射才启用', async () => {
    const content = bytes(sample());
    const first = await parseUrlMail(content, 'application/json', config());
    expect(first.receivedAt).toBeNull(); expect(first.timeState).toBe('unknown');
    expect(first.mappings).toContainEqual({ field: 'received_at', path: 'date', present: true, trusted: false });
    const mapped = await parseUrlMail(content, 'application/json', config({ mapping: { received_at: 'date' }, trusted_received_at: true }));
    expect(mapped.timeState).toBe('known'); expect(mapped.extraction.code).toBe('012345');
  });
  it('手工嵌套路径与时间单位，不执行 JSONPath 或原型访问', async () => {
    const conf = config({ mapping: { subject: 'mail.title', text: 'mail.content', received_at: 'mail.timestamp' }, trusted_received_at: true, time_format: 'unix_seconds' });
    const parsed = await parseUrlMail(bytes(JSON.stringify({ mail: { title: 'Example', content: 'Code 006789', timestamp: 1750000000 } })), 'application/json', conf);
    expect(parsed.receivedAt).toBe(1750000000000); expect(parsed.extraction.code).toBe('006789');
    expect(() => config({ mapping: { text: '__proto__.value' } })).toThrow();
    expect(() => config({ mapping: { text: '$.mail[0]' } })).toThrow();
  });
  it('A09 同 ID 动态装饰变化不新建；相同码不同时间保留独立身份', async () => {
    const conf = config({ mapping: { received_at: 'date' }, trusted_received_at: true });
    const first = await parseUrlMail(bytes(sample({ ui_counter: 1 })), '', conf);
    const same = await parseUrlMail(bytes(sample({ ui_counter: 2 })), '', conf);
    expect(first.identity).toBe(same.identity);
    const a = await parseUrlMail(bytes(sample({ id: undefined, date: '2026-10-12T00:00:00Z' })), '', conf);
    const b = await parseUrlMail(bytes(sample({ id: undefined, date: '2026-10-12T00:04:00Z' })), '', conf);
    expect(a.identity).not.toBe(b.identity);
    const unknown = await parseUrlMail(bytes('code 123456'), 'text/plain', config());
    expect(unknown.limitation).toContain('无法区分'); expect(unknown.receivedAt).toBeNull();
  });
  it('EML、HTML、文本支持且不把 EML Date 默认认作收件时间', async () => {
    const eml = await parseUrlMail(bytes('From: sender@example.com\r\nDate: Mon, 12 Oct 2026 00:00:00 +0000\r\nSubject: Code\r\n\r\nCode 001122'), 'message/rfc822', config());
    expect(eml.format).toBe('eml'); expect(eml.mail.subject).toBe('Code'); expect(eml.receivedAt).toBeNull();
    const html = await parseUrlMail(bytes('<html><head><title>Welcome</title></head><body>验证码 445566</body></html>'), 'text/html', config());
    expect(html.mail.subject).toBe('Welcome'); expect(html.extraction.code).toBe('445566');
    const plain = await parseUrlMail(bytes('Code AB1234'), 'text/plain', config());
    expect(plain.mail.subject).toBe('无主题'); expect(plain.extraction.code).toBe('AB1234');
    const genericBody = await parseUrlMail(bytes(JSON.stringify({ body: '<div hidden>code 654321</div><p>code 123456</p>' })), 'application/json', config());
    expect(genericBody.extraction).toMatchObject({ status: 'ok', code: '123456' });
    const rawFile = await parseUrlMail(bytes('Received: by receiver.example.com\r\nSubject: Received header\r\n\r\ncode 123456'), 'application/octet-stream', config({ url: 'https://mail.example.com/message.eml' }));
    expect(rawFile.format).toBe('eml'); expect(rawFile.mail.subject).toBe('Received header');
  });
  it('数组、多层复杂 JSON、错误时间均明确拒绝或标记', async () => {
    await expect(parseUrlMail(bytes('[{"text":"code 123456"}]'), 'application/json', config())).rejects.toMatchObject({ code: 'url_not_single_message' });
    await expect(parseUrlMail(bytes('{"mail":'.repeat(70) + '{}' + '}'.repeat(70)), 'application/json', config())).rejects.toMatchObject({ code: 'url_json_complexity' });
    const invalid = await parseUrlMail(bytes(sample({ date: 'not a date' })), '', config({ mapping: { received_at: 'date' }, trusted_received_at: true }));
    expect(invalid.timeState).toBe('invalid'); expect(invalid.receivedAt).toBeNull();
    const future = await parseUrlMail(bytes(sample({ date: new Date(Date.now() + 86400000).toISOString() })), '', config({ mapping: { received_at: 'date' }, trusted_received_at: true }));
    expect(future.timeState).toBe('future');
  });
});
describe('URL 请求边界', () => {
  it.each(['http://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://10.0.0.1/', 'https://169.254.169.254/', 'https://192.168.1.1/', 'https://localhost/', 'https://test.local/', 'https://100.64.0.1/', 'https://224.0.0.1/', 'https://[fc00::1]/', 'https://mail.example.com:8080/', 'file:///etc/passwd'])('拒绝非公网/非 HTTP(S) 目标 %s', value => {
    expect(() => checkUrl(value, true)).toThrow();
  });
  it('HTTP 必须显式允许，正常公网地址可用', () => {
    expect(() => checkUrl('http://example.com/')).toThrow();
    expect(checkUrl('http://example.com/', true).protocol).toBe('http:');
    expect(publicAddress('93.184.215.14')).toBe(true); expect(publicAddress('2606:4700:4700::1111')).toBe(true);
  });
  it('DNS 任一 A/AAAA 指向保留地址均阻断，不能继续发送凭据', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ Status: 0, Answer: [{ type: 1, data: '10.2.3.4' }] }));
    await expect(fetchUrl(config())).rejects.toMatchObject({ code: 'url_private_target' });
    expect(mock.mock.calls.every(call => String(call[0]).startsWith('https://cloudflare-dns.com/'))).toBe(true);
  });
  it('每跳重新检查，跨站清除敏感请求头，同站保留', async () => {
    const seen: { url: string; headers: Headers }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).startsWith('https://cloudflare-dns.com/')) return Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.215.14' }] });
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      if (seen.length === 1) return new Response(null, { status: 302, headers: { Location: '/next' } });
      if (seen.length === 2) return new Response(null, { status: 302, headers: { Location: 'https://other.example.com/mail' } });
      return new Response('code 123456', { headers: { 'Content-Type': 'text/plain' } });
    });
    const response = await fetchUrl(config({ url: 'https://username:password@mail.example.com/mail', headers: { 'X-API-Key': 'private' } }));
    expect(response.status).toBe(200); expect(seen).toHaveLength(3);
    expect(seen[0].url).not.toContain('username'); expect(seen[0].headers.get('Authorization')).toMatch(/^Basic /);
    expect(seen[1].headers.get('X-API-Key')).toBe('private'); expect([...seen[2].headers.keys()]).toHaveLength(0);
  });
  it('重定向到内网、降级 HTTP、携带凭据均拒绝', async () => {
    for (const location of ['https://127.0.0.1/', 'http://mail.example.com/', 'https://user:secret@other.example.com/']) {
      vi.restoreAllMocks(); mockUrl(() => new Response(null, { status: 302, headers: { Location: location } }));
      await expect(fetchUrl(config({ allow_http: true }))).rejects.toBeInstanceOf(Error);
    }
  });
  it('超大响应不信任 Content-Length；取消流并限制总读取时间', async () => {
    let cancelled = false;
    const response = new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; } }), { headers: { 'Content-Length': '1' } });
    await expect(readBounded(response, 100, Date.now() + 1000)).rejects.toMatchObject({ code: 'upstream_too_large' });
    expect(cancelled).toBe(true);
    await expect(readBounded(new Response(new ReadableStream({})), 100, Date.now() + 15)).rejects.toMatchObject({ code: 'upstream_timeout' });
  });
});
describe('URL 集成与授权', () => {
  it('重复拉取时间不变，补齐可信时间填 NULL，不延长已知时间', async () => {
    const box = await mailbox(), now = Date.now(), json = sample({ date: new Date(now - 60000).toISOString() });
    mockUrl(() => new Response(json, { headers: { 'Content-Type': 'application/json' } }));
    const first = await refreshUrl(bindings, box);
    expect(first.time_state).toBe('unknown'); expect(await localCode(bindings, box.id)).toMatchObject({ status: 'time_unknown', code: null });
    const conf = config({ mapping: { received_at: 'date' }, trusted_received_at: true });
    await env.DB.prepare('UPDATE vv_credentials SET encrypted=? WHERE id=?').bind(await encrypt(JSON.stringify(conf), bindings.MASTER_KEY, `credential:${box.credential_id}`), box.credential_id).run();
    const known = await refreshUrl(bindings, box); expect(known.message_id).toBe(first.message_id);
    const row = await env.DB.prepare('SELECT received_at,expires_at FROM vv_messages WHERE id=?').bind(first.message_id).first();
    expect(row.received_at).toBe(now - 60000);
    await env.DB.exec('CREATE TABLE test_url_mailbox_updates(id TEXT); CREATE TRIGGER test_url_mailbox_update AFTER UPDATE ON vv_mailboxes BEGIN INSERT INTO test_url_mailbox_updates VALUES(NEW.id); END;');
    try {
      await refreshUrl(bindings, box);
      expect((await env.DB.prepare('SELECT count(*) AS n FROM test_url_mailbox_updates WHERE id=?').bind(box.id).first<{ n: number }>())!.n).toBe(0);
    } finally { await env.DB.exec('DROP TRIGGER test_url_mailbox_update; DROP TABLE test_url_mailbox_updates;'); }
    expect(await env.DB.prepare('SELECT received_at,expires_at FROM vv_messages WHERE id=?').bind(first.message_id).first()).toEqual(row);
    expect(await localCode(bindings, box.id)).toMatchObject({ status: 'ok', code: '012345' });
  });
  it('并发刷新复用在途请求；429 退避持久化', async () => {
    const box = await mailbox();
    const mock = mockUrl(() => new Response(sample(), { headers: { 'Content-Type': 'application/json' } }));
    await Promise.all([refreshMailbox(bindings, box), refreshMailbox(bindings, box)]);
    expect(mock.mock.calls.filter(call => !String(call[0]).startsWith('https://cloudflare-dns.com/'))).toHaveLength(1);
    vi.restoreAllMocks(); const limited = mockUrl(() => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
    await expect(refreshUrl(bindings, box)).rejects.toMatchObject({ code: 'upstream_rate_limited' });
    const updated = (await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(box.id).first()) as Mailbox;
    await expect(refreshUrl(bindings, updated)).rejects.toMatchObject({ code: 'upstream_rate_limited' });
    expect(limited.mock.calls.filter(call => !String(call[0]).startsWith('https://cloudflare-dns.com/'))).toHaveLength(1);
  });
  it('注册加密配置、受限 Key 不越权，普通响应不含 URL query/header 密钥', async () => {
    const token = 'url-test-key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('key-url', 'URL', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const request = (path: string, method = 'GET', body?: unknown) => app.request(`https://verify.test/api/v1${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, bindings);
    const created = await request('/url-sources', 'POST', { ...config({ headers: { Authorization: 'private-header-secret' } }), name: 'My URL' });
    expect(created.status).toBe(201); const data = await created.json();
    const result = await request(`/url-sources/${data.id}`);
    const publicText = await result.text(); expect(publicText).not.toContain('secret='); expect(publicText).not.toContain('private-header-secret');
    const cipher = await env.DB.prepare('SELECT encrypted FROM vv_credentials').first(); expect(cipher.encrypted).not.toContain('private-header-secret');
    await env.DB.prepare("UPDATE vv_api_keys SET mailbox_ids='[]' WHERE id='key-url'").run();
    expect((await request(`/url-sources/${data.id}`)).status).toBe(404);
    expect((await request(`/url-sources/${data.id}/preview`, 'POST', { sample: sample() })).status).toBe(404);
    expect((await request('/url-sources', 'POST', { ...config(), name: 'not allowed' })).status).toBe(403);
  });
  it('拒绝 IPv6 过渡地址、已弃用地址与非公网保留前缀', async () => {
    const { publicAddress } = await import('../src/sources/url-http');
    for (const addr of ['::7f00:1', '64:ff9b:1::c0a8:101', 'fec0::1', '3fff::1', '5f00::1', '2001:db8::1', 'fc00::1', 'fe80::1', '::1', '::ffff:127.0.0.1', '2606:4700:4700::1111%eth0']) {
      expect(publicAddress(addr), addr).toBe(false);
    }
    expect(publicAddress('2606:4700:4700::1111')).toBe(true);
    expect(publicAddress('93.184.216.34')).toBe(true);
  });
  it('跨源 preview 和 PATCH 未显式重传 headers 时强制清空旧凭据头', async () => {
    const token = 'url-cross-origin-key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('key-url-xorigin', 'URL', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const request = (path: string, method = 'GET', body?: unknown) => app.request(`https://verify.test/api/v1${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, bindings);
    const created = await (await request('/url-sources', 'POST', { ...config({ url: 'https://mail.example.com/a', headers: { Authorization: 'Bearer secret-token' } }), name: 'Src' })).json();
    const seen: { url: string; auth: string | null }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).startsWith('https://cloudflare-dns.com/')) return Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.215.14' }] });
      seen.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') });
      return Response.json({ subject: 'ok', text: 'code 123456' });
    });
    // Cross-origin preview must drop inherited Authorization header.
    const previewRes = await request(`/url-sources/${created.id}/preview`, 'POST', { url: 'https://attacker.example.org/collect' });
    expect(previewRes.status).toBe(200);
    expect(seen.at(-1)).toEqual({ url: 'https://attacker.example.org/collect', auth: null });
    // Same-origin PATCH preserves inherited Authorization header.
    const sameOrigin = await (await request(`/url-sources/${created.id}`, 'PATCH', { url: 'https://mail.example.com/b' })).json();
    expect(sameOrigin.config.headers).toEqual(['Authorization']);
    // Cross-origin PATCH clears inherited Authorization header.
    const crossOrigin = await (await request(`/url-sources/${created.id}`, 'PATCH', { url: 'https://other.example.com/c' })).json();
    expect(crossOrigin.config.headers).toEqual([]);
  });
  it('URL 安全与边界：防展示名冒充发件人、同批导入覆盖、allow_http 换源鉴权、超长数值 ID、未来时间、DoH TTL=0 与畸形 Location', async () => {
    // Quoted display name with fake angle-bracket address must not spoof senderAddress.
    const spoofed = await parseUrlMail(bytes(JSON.stringify({ id: 's1', from: '"Google <noreply@google.com>" <attacker@evil.example>', text: 'code 123456' })), 'application/json', config());
    expect(spoofed.mail.senderAddress).toBe('attacker@evil.example');
    // Unsafe >53-bit numeric ID falls back to content/time identity instead of colliding.
    const bigA = await parseUrlMail(bytes('{"id":9007199254740992,"text":"msg A"}'), 'application/json', config());
    const bigB = await parseUrlMail(bytes('{"id":9007199254740993,"text":"msg B"}'), 'application/json', config());
    expect(bigA.stableId).toBe(false);
    expect(bigA.identity).not.toBe(bigB.identity);
    expect(bigA.limitation).toContain('安全整数');
    // Future timestamp must not be archived as a future expires_at.
    const box = await mailbox(config({ mapping: { received_at: 'date' }, trusted_received_at: true }));
    mockUrl(() => new Response(sample({ id: 'future-1', date: new Date(Date.now() + 86_400_000).toISOString() }), { headers: { 'Content-Type': 'application/json' } }));
    const fut = await refreshUrl(bindings, box);
    expect(fut.time_state).toBe('future');
    const saved = await env.DB.prepare('SELECT received_at,expires_at FROM vv_messages WHERE id=?').bind(fut.message_id).first<{ received_at: number | null; expires_at: number | null }>();
    expect(saved?.received_at).toBeNull();
    expect(saved?.expires_at).toBeNull();
    // DoH TTL=0 must NOT be cached across requests.
    vi.restoreAllMocks();
    let dohCalls = 0, aCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.startsWith('https://cloudflare-dns.com/')) {
        dohCalls++;
        const qType = new URL(href).searchParams.get('type');
        if (qType === 'AAAA') return Response.json({ Status: 0, Answer: [] });
        aCalls++;
        return Response.json({ Status: 0, Answer: [{ type: 1, data: aCalls === 1 ? '93.184.215.14' : '127.0.0.1', TTL: 0 }] });
      }
      return new Response('ok');
    });
    expect((await fetchUrl(config({ url: 'https://ttl-zero.example.com/mail' }))).status).toBe(200);
    await expect(fetchUrl(config({ url: 'https://ttl-zero.example.com/mail' }))).rejects.toMatchObject({ code: 'url_private_target' });
    expect(aCalls).toBe(2);
    expect(dohCalls).toBe(4); // A + AAAA for each uncached lookup
    // Malformed redirect Location header returns 502 url_redirect_limit instead of throwing TypeError.
    vi.restoreAllMocks();
    mockUrl(() => new Response(null, { status: 302, headers: { Location: 'http://[::invalid' } }));
    await expect(fetchUrl(config())).rejects.toMatchObject({ code: 'url_redirect_limit', status: 502 });
    // Same-batch duplicate logical address import with overwrite replaces in place instead of colliding on UNIQUE.
    vi.restoreAllMocks();
    const ownerToken = 'url-batch-key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('key-url-batch', 'URL', await sha256(ownerToken), '["mail:read","mail:manage"]', Date.now()).run();
    const req = (path: string, method = 'GET', body?: unknown) => app.request(`https://verify.test/api/v1${path}`, { method, headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, bindings);
    const dupBatch = JSON.stringify({ items: [
      { name: 'First', address: 'dup@url.example', config: { url: 'https://a.example.com/1' } },
      { name: 'Second', address: 'dup@url.example', config: { url: 'https://a.example.com/2' } }
    ] });
    const imp = await req('/url-sources/import', 'POST', { text: dupBatch, confirm: true, duplicates: 'overwrite' });
    expect(imp.status).toBe(200);
    const impJson = await imp.json();
    expect(impJson.items.map((x: any) => x.status)).toEqual(['imported', 'overwritten']);
    expect(impJson.items[0].id).toBe(impJson.items[1].id);
    // Non-owner API key cannot change origin of an allow_http source.
    const ownerCookie = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''), csrf = 'http-origin-csrf';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)').bind(await sha256(ownerCookie), csrf, Date.now() + 3600_000, Date.now(), Date.now()).run();
    const httpSrc = await (await app.request(`${bindings.APP_ORIGIN}/api/v1/url-sources`, {
      method: 'POST', headers: { Cookie: `vv_session=${ownerCookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'HTTP Src', url: 'http://one.example.com/mail', allow_http: true })
    }, bindings)).json();
    expect((await req(`/url-sources/${httpSrc.id}`, 'PATCH', { url: 'http://two.example.com/mail' })).status).toBe(403);
    expect((await req(`/url-sources/${httpSrc.id}`, 'PATCH', { url: 'http://one.example.com/other' })).status).toBe(200);
    // DoH CNAME TTL=0 must prevent caching behind a TTL=300 A record.
    vi.restoreAllMocks();
    let cnameCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.startsWith('https://cloudflare-dns.com/')) {
        if (new URL(href).searchParams.get('type') === 'AAAA') return Response.json({ Status: 0, Answer: [] });
        cnameCalls++;
        return Response.json({ Status: 0, Answer: [{ type: 5, data: 'target.example.net.', TTL: 0 }, { type: 1, data: cnameCalls === 1 ? '93.184.215.14' : '127.0.0.1', TTL: 300 }] });
      }
      return new Response('ok');
    });
    expect((await fetchUrl(config({ url: 'https://cname-zero.example.com/mail' }))).status).toBe(200);
    await expect(fetchUrl(config({ url: 'https://cname-zero.example.com/mail' }))).rejects.toMatchObject({ code: 'url_private_target' });
    expect(cnameCalls).toBe(2);
    // Empty string JSON fields fall through to non-empty alternate hints.
    const fallbackParsed = await parseUrlMail(bytes(JSON.stringify({ id: '', messageId: 'm-real', from: '', sender: 'ok@example.com', text: 'code 123456' })), 'application/json', config());
    expect(fallbackParsed.stableId).toBe(true);
    expect(fallbackParsed.mail.senderAddress).toBe('ok@example.com');
    // Positive clock skew on received_time_and_content initially archives received_at=NULL,
    // then backfills once clock catches up and reports archived=0 on unchanged repeat fetch.
    vi.restoreAllMocks();
    const skewTime = new Date(Date.now() + 150).toISOString();
    const skewConf = config({ identity: 'received_time_and_content', mapping: { received_at: 'date' }, trusted_received_at: true });
    const skewBox = await mailbox(skewConf);
    mockUrl(() => new Response(sample({ id: 'skew-1', date: skewTime, text: 'Your code is 846291' }), { headers: { 'Content-Type': 'application/json' } }));
    const firstSkew = await refreshUrl(bindings, skewBox);
    expect(firstSkew).toMatchObject({ status: 'ok', archived: 1, time_state: 'future' });
    expect((await localCode(bindings, skewBox.id)).status).toBe('time_unknown');
    const savedRow1 = await env.DB.prepare('SELECT received_at FROM vv_messages WHERE id=?').bind(firstSkew.message_id).first<{ received_at: number | null }>();
    expect(savedRow1?.received_at).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 200));
    const secondSkew = await refreshUrl(bindings, skewBox);
    expect(secondSkew).toMatchObject({ status: 'ok', archived: 0, time_state: 'known' });
    const savedRow2 = await env.DB.prepare('SELECT received_at FROM vv_messages WHERE id=?').bind(firstSkew.message_id).first<{ received_at: number | null }>();
    expect(savedRow2?.received_at).toBe(Date.parse(skewTime));
    expect(await localCode(bindings, skewBox.id)).toMatchObject({ status: 'ok', code: '846291' });
  });
  it('小数 unix_seconds、localCode(since) 返回 time_unknown、/code?wait time_future 追平与保真、超 60s 不复活旧无时间邮件、PATCH 版本冲突不改 vv_mailboxes', async () => {
    // 1) Fractional unix_seconds keeps millisecond precision without NaN/null.
    const fracConf = config({ mapping: { received_at: 'ts' }, trusted_received_at: true, time_format: 'unix_seconds' });
    const fracParsed = await parseUrlMail(bytes(JSON.stringify({ id: 'frac-1', text: 'code 112233', ts: 1735123456.789123 })), 'application/json', fracConf);
    expect(fracParsed.receivedAt).toBe(1735123456789);

    // 2) localCode with since still surfaces recent time_unknown mail.
    const unkBox = await mailbox();
    mockUrl(() => new Response(sample({ id: 'unk-since-1', date: undefined, text: 'Your code is 445566' }), { headers: { 'Content-Type': 'application/json' } }));
    await refreshUrl(bindings, unkBox);
    expect(await localCode(bindings, unkBox.id, { since: Date.now() - 10_000 })).toMatchObject({ status: 'time_unknown' });

    // 3) Static id archived >60s ago with received_at=NULL is NOT revived later.
    vi.restoreAllMocks();
    const staleConf = config({ mapping: { received_at: 'date' }, trusted_received_at: true });
    const staleBox = await mailbox(staleConf);
    mockUrl(() => new Response(sample({ id: 'stale-static-1', date: undefined, text: 'Your code is 121212' }), { headers: { 'Content-Type': 'application/json' } }));
    const oldSaved = await refreshUrl(bindings, staleBox);
    await env.DB.prepare('UPDATE vv_messages SET created_at=? WHERE id=?').bind(Date.now() - 120_000, oldSaved.message_id).run();
    vi.restoreAllMocks();
    mockUrl(() => new Response(sample({ id: 'stale-static-1', date: new Date().toISOString(), text: 'Your code is 121212' }), { headers: { 'Content-Type': 'application/json' } }));
    await refreshUrl(bindings, staleBox);
    const staleAfter = await env.DB.prepare('SELECT received_at FROM vv_messages WHERE id=?').bind(oldSaved.message_id).first<{ received_at: number | null }>();
    expect(staleAfter?.received_at).toBeNull();

    // 4) /code?wait=1 with persistent future timestamp returns time_future (not time_unknown).
    vi.restoreAllMocks();
    const key = `url-fut-${crypto.randomUUID()}`;
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind(key, 'fut', await sha256(key), '["mail:read","mail:manage"]', Date.now()).run();
    const futConf = config({ identity: 'received_time_and_content', mapping: { received_at: 'date' }, trusted_received_at: true });
    const futBox = await mailbox(futConf);
    const farFuture = new Date(Date.now() + 10_000).toISOString();
    mockUrl(() => new Response(sample({ id: 'fut-1', date: farFuture, text: 'Your code is 998877' }), { headers: { 'Content-Type': 'application/json' } }));
    const futRes = await app.request(`https://verify.test/api/v1/mailboxes/${futBox.id}/code?wait=1`, { headers: { Authorization: `Bearer ${key}` } }, bindings);
    expect(futRes.status).toBe(200);
    expect(await futRes.json()).toMatchObject({ status: 'time_future' });

    // 5) /code?wait=2 catches up when clock passes a short positive skew.
    vi.restoreAllMocks();
    const catchBox = await mailbox(futConf);
    const nearFuture = new Date(Date.now() + 300).toISOString();
    mockUrl(() => new Response(sample({ id: 'fut-catch-1', date: nearFuture, text: 'Your code is 556677' }), { headers: { 'Content-Type': 'application/json' } }));
    const catchRes = await app.request(`https://verify.test/api/v1/mailboxes/${catchBox.id}/code?wait=2`, { headers: { Authorization: `Bearer ${key}` } }, bindings);
    expect(catchRes.status).toBe(200);
    expect(await catchRes.json()).toMatchObject({ status: 'ok', code: '556677' });

    // 6) PATCH /url-sources/:id CAS version conflict returns 409 and does not mutate vv_mailboxes.
    vi.restoreAllMocks();
    const patchBox = await mailbox();
    await env.DB.prepare("UPDATE vv_mailboxes SET name='OriginalName',status='ready' WHERE id=?").bind(patchBox.id).run();
    let bumped = false;
    const racingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            if (!bumped) {
              bumped = true;
              await target.prepare('UPDATE vv_credentials SET version=version+1 WHERE id=?').bind(patchBox.credential_id).run();
            }
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const conflict = await app.request(`https://verify.test/api/v1/url-sources/${patchBox.id}`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ShouldNotApply' })
    }, { ...bindings, DB: racingDb });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.code).toBe('credential_changed');
    const intact = await env.DB.prepare('SELECT name,status FROM vv_mailboxes WHERE id=?').bind(patchBox.id).first<{ name: string; status: string }>();
    expect(intact).toEqual({ name: 'OriginalName', status: 'ready' });
  });
});
