import { env } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import { archive, messageBody } from '../src/mail/archive';
import { receiveDomain, createDomainMailbox, domainAddress } from '../src/mail/domain';
import { localCode } from '../src/mail/query';
import { cleanup, deleteMessages } from '../src/mail/cleanup';
import { extract } from '../src/mail/extract';
import { commonParseMail } from '../src/common';
import { app } from '../src/worker';
import { sha256 } from '../src/auth/crypto';
import type { Env, ParsedMail, Mailbox } from '../src/types';

const bindings = env as unknown as Env;
const parsed = (text = 'Your verification code is 004829'): ParsedMail => ({ sender: 'Example <auth@example.com>', senderAddress: 'auth@example.com', subject: '登录验证', text, html: '', headers: [], attachments: [] });
const mailbox = () => createDomainMailbox(bindings, { prefix: `test${crypto.randomUUID().replaceAll('-', '')}`.slice(0, 28) });
describe('邮件身份、时间与存储', () => {
  it('地址策略拒绝无效边界，自定义字符随机生成不会出现首尾或连续点', () => {
    for (const policy of [{ MIN_ADDRESS_LEN: 0 }, { MIN_ADDRESS_LEN: 1.5 }, { MAX_ADDRESS_LEN: 65 }, { MIN_ADDRESS_LEN: 5, MAX_ADDRESS_LEN: 4 }, { ADDRESS_CHARSET: '.' }, { ADDRESS_CHARSET: '' }, { ADDRESS_CHARSET: 'aa' }]) {
      expect(() => domainAddress({ ...bindings, ...policy }, undefined, undefined)).toThrow();
    }
    const custom = { ...bindings, MIN_ADDRESS_LEN: 4, MAX_ADDRESS_LEN: 4, ADDRESS_CHARSET: 'a.b-' };
    expect(domainAddress(custom, 'a-bb', undefined)).toMatch(/^a-bb@/);
    expect(() => domainAddress(custom, 'abc', undefined)).toThrow();
    expect(() => domainAddress(custom, 'a..b', undefined)).toThrow();
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => { (array as Uint8Array)[0] = 1; return array; });
    try { expect(domainAddress(custom, undefined, undefined)).toMatch(/^b\.bb@/); }
    finally { random.mockRestore(); }
  });
  it('A01/A02 同码邮件独立计时，重复归档不续期或修改 TTL', async () => {
    const box = await mailbox(), now = Date.now();
    const a = await archive(bindings, box, { upstreamId: 'A', receivedAt: now - 360_000, parsed: parsed() });
    const b = await archive(bindings, box, { upstreamId: 'B', receivedAt: now - 60_000, parsed: parsed() });
    const retry = await archive(bindings, { ...box, ttl_seconds: 180 }, { upstreamId: 'A', receivedAt: now, parsed: parsed('Code 999999') });
    expect(retry.received_at).toBe(a.received_at); expect(retry.expires_at).toBe(a.expires_at); expect(retry.ttl_seconds).toBe(300);
    const code = await localCode(bindings, box.id, {}, () => now);
    expect(code).toMatchObject({ status: 'ok', code: '004829', message_id: b.id, remaining_seconds: 240 });
    expect(a.id).not.toBe(b.id);
  });
  it('A03/A04 历史邮件与精确到期边界不能返回', async () => {
    const box = await mailbox(), now = Date.now();
    await archive(bindings, box, { upstreamId: 'boundary', receivedAt: now - 300_000, parsed: parsed() });
    expect(await localCode(bindings, box.id, {}, () => now)).toMatchObject({ status: 'not_found', code: null });
    expect(await localCode(bindings, box.id, {}, () => now - 1)).toMatchObject({ status: 'ok', code: '004829' });
  });
  it('A05 在查询与响应之间过期必须重新检查', async () => {
    const box = await mailbox(), now = Date.now();
    await archive(bindings, box, { upstreamId: 'race', receivedAt: now - 299_999, parsed: parsed() });
    let calls = 0;
    expect(await localCode(bindings, box.id, {}, () => now + calls++)).toMatchObject({ status: 'not_found', code: null });
  });
  it('A10 缺失和未来时间不能作为当前有效结果', async () => {
    const box = await mailbox(), now = Date.now();
    await archive(bindings, box, { upstreamId: 'unknown', receivedAt: null, parsed: parsed() });
    await archive(bindings, box, { upstreamId: 'future', receivedAt: now + 10000, parsed: parsed() });
    expect(await localCode(bindings, box.id, {}, () => now)).toMatchObject({ status: 'time_unknown', code: null });
  });
  it('同一来源身份并发写入只归档一次，并清理失败竞争对象', async () => {
    const box = await mailbox(), now = Date.now();
    const incoming = { upstreamId: 'race', receivedAt: now, parsed: parsed(), raw: new TextEncoder().encode('raw') };
    const results = await Promise.all(Array.from({ length: 4 }, () => archive(bindings, box, incoming)));
    expect(new Set(results.map(r => r.id)).size).toBe(1);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_extractions WHERE message_id=?').bind(results[0].id).first()).n).toBe(1);
    const linked = await env.DB.prepare('SELECT key FROM vv_objects WHERE message_id=?').bind(results[0].id).all();
    expect(linked.results).toHaveLength(1);
    await cleanup(bindings, now + 86401_000);
    expect(await env.BUCKET.get(results[0].raw_key!)).not.toBeNull();
  });
  it('R2 失败重试也不会重置首次收件时间或 TTL', async () => {
    const box = await mailbox(), now = Date.now();
    const failing = { ...bindings, BUCKET: { put: async () => { throw new Error('simulated unavailable'); } } as unknown as R2Bucket };
    await expect(archive(failing, box, { upstreamId: 'failed', receivedAt: now - 60_000, parsed: parsed(), raw: new Uint8Array([1]) })).rejects.toThrow();
    const retry = await archive(bindings, { ...box, ttl_seconds: 180 }, { upstreamId: 'failed', receivedAt: now, parsed: parsed(), raw: new Uint8Array([1]) });
    expect(retry.received_at).toBe(now - 60_000); expect(retry.ttl_seconds).toBe(300);
  });
  it('A14 禁用、过期与删除地址不能由 catch-all 复活', async () => {
    for (const state of ['enabled=0', `expires_at=${Date.now() - 1}`, `deleted_at=${Date.now()}`]) {
      const box = await mailbox();
      await env.DB.prepare(`UPDATE vv_mailboxes SET ${state} WHERE id=?`).bind(box.id).run();
      await expect(receiveDomain(bindings, box.address, new TextEncoder().encode('Subject: code\r\n\r\ncode 123456'), Date.now())).rejects.toMatchObject({ code: 'recipient_rejected' });
    }
  });
  it('A15 超过 D1 行上限的大正文及附件完整存入 R2', async () => {
    const box = await mailbox(), p = parsed('邮件正文'.repeat(5_500));
    p.attachments.push({ filename: 'proof.txt', mimeType: 'text/plain', content: new TextEncoder().encode('完整附件'), disposition: 'attachment' });
    const message = await archive(bindings, box, { upstreamId: 'large', receivedAt: Date.now(), parsed: p, raw: new TextEncoder().encode('raw-large') });
    expect(message.text_body).toBeNull(); expect(message.body_key).not.toBeNull();
    expect((await messageBody(bindings, message)).text).toBe(p.text);
    const objects = await env.DB.prepare('SELECT key FROM vv_objects WHERE message_id=?').bind(message.id).all();
    expect(objects.results).toHaveLength(3);
    await deleteMessages(bindings, box.id);
    expect(await localCode(bindings, box.id)).toMatchObject({ status: 'not_found' });
    const failing = { ...bindings, BUCKET: { delete: async () => { throw new Error('transient'); } } as unknown as R2Bucket };
    expect((await cleanup(failing)).failed).toBeGreaterThanOrEqual(3);
    expect((await env.DB.prepare('SELECT last_error FROM vv_cleanup_jobs WHERE key=?').bind(message.body_key).first()).last_error).toBe('object_delete_failed');
    await cleanup(bindings, Date.now() + 120_000);
    expect(await env.BUCKET.get(message.body_key!)).toBeNull();
  });
  it('提取清理后重复取件不能重建结果，历史正文仍可查看', async () => {
    const box = await mailbox(), now = Date.now(), input = { upstreamId: 'retention', receivedAt: now, parsed: parsed() };
    const message = await archive(bindings, box, input);
    await cleanup(bindings, now + 86401_000);
    await archive(bindings, box, input);
    expect(await env.DB.prepare('SELECT * FROM vv_extractions WHERE message_id=?').bind(message.id).first()).toBeNull();
    expect((await messageBody(bindings, message)).text).toContain('004829');
  });
});
describe('MIME 与确定性提取', () => {
  it('嵌套隐藏元素与隐藏链接不参与提取；候选数量有界并明确不确定', () => {
    expect(extract('', '', '<div hidden><div>code 123456</div><p>code 654321</p><a href="https://old.example/verify">验证</a></div><p>验证码 001122</p>')).toMatchObject({ status: 'ok', code: '001122' });
    expect(extract('', '', '<blockquote><a href="https://old.example/verify">验证</a></blockquote>')).toMatchObject({ status: 'not_found', link: null });
    const result = extract('', 'code 123456\n'.repeat(20000));
    expect(result).toMatchObject({ status: 'ambiguous', code: null, limited: true });
    expect(result.candidates.length).toBeLessThanOrEqual(128);
  });
  it('UTF-8 multipart MIME 正文和附件解码', async () => {
    const raw = 'From: Example <auth@example.com>\r\nTo: owner@example.test\r\nSubject: =?UTF-8?B?55m75b2V6aqM6K+B?=\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="x"\r\n\r\n--x\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n验证码 012345\r\n--x\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename="proof.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n--x--';
    const mail = await commonParseMail(raw);
    expect(mail.subject).toBe('登录验证'); expect(mail.senderAddress).toBe('auth@example.com');
    expect(new TextDecoder().decode(mail.attachments[0].content)).toBe('hello');
    expect(extract(mail.subject, mail.text)).toMatchObject({ status: 'ok', code: '012345' });
  });
  it('隐藏/引用旧码不能优先，多候选时明确歧义', () => {
    const html = '<div hidden>code 123456</div><blockquote>code 234567</blockquote><p>Your verification code is 345678</p>';
    expect(extract('', '', html)).toMatchObject({ status: 'ok', code: '345678' });
    expect(extract('', 'code 123456 or 234567')).toMatchObject({ status: 'ambiguous', code: null });
    expect(extract('', '验证码 AB1234')).toMatchObject({ status: 'ok', code: 'AB1234', type: 'alphanumeric' });
  });
  it('链接只提取，不发起网络请求', () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(extract('', '', '<a href="https://example.com/verify?token=x">验证邮箱</a>')).toMatchObject({ status: 'ok', type: 'link', link: 'https://example.com/verify?token=x' });
    expect(spy).not.toHaveBeenCalled(); spy.mockRestore();
  });
  it('Outlook 引用区与 opacity/font-size 隐藏诱饵被过滤；超长追踪链接不触发全局 limited', () => {
    const html = '<span style="font-size:0">code 111111</span><div id="divRplyFwdMsg">Your verification code is 222222</div><p>Your verification code is 987654</p>';
    expect(extract('', '', html)).toMatchObject({ status: 'ok', code: '987654' });
    const hugeLink = 'https://track.example.com/click?' + 'a=1&'.repeat(2500);
    const res = extract('', `Your verification code is 778899\n${hugeLink}`);
    expect(res).toMatchObject({ status: 'ok', code: '778899' });
    expect(res.limited).toBeFalsy();
  });
  it('/messages/:id/raw 对 text/html 原文不返回 .html 扩展名并附带 nosniff', async () => {
    const box = await createDomainMailbox(bindings, { prefix: 'rawsafe' });
    const msg = await archive(bindings, box, {
      upstreamId: 'raw-html-1', receivedAt: Date.now(), raw: new TextEncoder().encode('<script>alert(1)</script>'),
      rawMime: 'text/html', parsed: parsed('code 123456')
    });
    const token = 'vv_raw_safe_key';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('raw-safe-key', 'raw', await sha256(token), '["mail:read"]', Date.now()).run();
    const res = await app.request(`https://verify.test/api/v1/messages/${msg.id}/raw`, { headers: { Authorization: `Bearer ${token}` } }, bindings);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="message.txt"');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
  it('POST /mailboxes 透传 ttl_seconds 并拒绝超界；信封发件人 <...> 命中黑名单；GET /messages/:id 不暴露 archive_attempt', async () => {
    const token = `vv_mail_r6_${crypto.randomUUID()}`;
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('mail-r6-key', 'r6', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const req = (path: string, method = 'GET', body?: unknown) => app.request(`https://verify.test/api/v1${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }, bindings);
    const created = await req('/mailboxes', 'POST', { prefix: 'ttlboxr6', ttl_seconds: 180 });
    expect(created.status).toBe(201);
    const box = await created.json();
    expect(box.ttl_seconds).toBe(180);
    expect((await req('/mailboxes', 'POST', { prefix: 'ttlbad9', ttl_seconds: 9999 })).status).toBe(400);

    await env.DB.prepare("INSERT INTO vv_sender_filters(id,action,sender,sender_match,mailbox_id,created_at) VALUES('sf-env-block','block','spam@blocked.example','exact',NULL,?)").bind(Date.now()).run();
    const raw = new TextEncoder().encode('From: clean@ok.example\r\nSubject: Hi\r\n\r\ncode 123456');
    await expect(receiveDomain(bindings, box.address, raw, Date.now(), 'Bad <spam@blocked.example>')).rejects.toMatchObject({ code: 'sender_rejected' });

    const msg = await archive(bindings, box, { upstreamId: 'omit-attempt', receivedAt: Date.now(), parsed: parsed('code 334455') });
    const detail = await (await req(`/messages/${msg.id}`)).json();
    expect(detail).not.toHaveProperty('archive_attempt');
  });
});
