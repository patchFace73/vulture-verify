import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/worker';
import { sha256 } from '../src/auth/crypto';
import { createDomainMailbox, email, receiveDomain, SMTP_REASONS } from '../src/mail/domain';
import { decide, filterInput, type SenderFilter } from '../src/mail/sender-filter';
import type { Env } from '../src/types';
const bindings = env as unknown as Env;
const prefix = () => crypto.randomUUID().replaceAll('-', '').slice(0, 20);
const mail = (from: string) => new TextEncoder().encode(`From: Sender <${from}>\r\nTo: x@example.test\r\nSubject: hi\r\n\r\ncode 123456`);
async function filter(action: 'block' | 'allow', sender: string, sender_match: 'exact' | 'regex' = 'exact', mailbox_id: string | null = null) {
  await env.DB.prepare('INSERT INTO vv_sender_filters(id,action,sender,sender_match,mailbox_id,created_at) VALUES(?,?,?,?,?,?)')
    .bind(`sf_${crypto.randomUUID()}`, action, sender, sender_match, mailbox_id, Date.now()).run();
}
const mailboxFor = (address: string) => env.DB.prepare('SELECT id FROM vv_mailboxes WHERE address=?').bind(address).first();
describe('发件人过滤判定', () => {
  const f = (action: 'block' | 'allow', sender: string, mailbox_id: string | null = null, sender_match: 'exact' | 'regex' = 'exact') =>
    ({ id: sender, action, sender, sender_match, mailbox_id, note: null, created_at: 0 }) as SenderFilter;
  it('黑名单优先；白名单只约束所属邮箱；其他邮箱的规则不生效', () => {
    const rules = [f('block', '@spam.example'), f('allow', '@ok.example', 'mb_a'), f('block', 'bad@ok.example', 'mb_a'), f('allow', '@other.example', 'mb_b')];
    expect(decide(rules, 'mb_a', 'a@ok.example')).toBe('accept');
    expect(decide(rules, 'mb_a', 'bad@ok.example')).toBe('blocked');
    expect(decide(rules, 'mb_a', 'a@else.example')).toBe('not_allowed');
    expect(decide(rules, 'mb_a', 'a@spam.example')).toBe('blocked');
    expect(decide(rules, 'mb_c', 'a@else.example')).toBe('accept');
    expect(decide(rules, null, 'a@spam.example')).toBe('blocked');
    expect(decide([f('block', '.+@(?:[a-z0-9-]+\\.)*spam\\.example', null, 'regex')], null, 'a@mx.spam.example')).toBe('blocked');
  });
  it('输入校验：白名单必须指定邮箱；正则需合法', () => {
    expect(() => filterInput({ action: 'allow', sender: '@ok.example' })).toThrow('白名单必须指定邮箱');
    expect(() => filterInput({ action: 'drop', sender: '@ok.example' })).toThrow('block 或 allow');
    expect(() => filterInput({ action: 'block', sender: '' })).toThrow('发件人');
    expect(() => filterInput({ action: 'block', sender: '(a)\\1', sender_match: 'regex' })).toThrow('RE2');
    expect(filterInput({ action: 'block', sender: 'A@Spam.Example' })).toMatchObject({ sender: 'a@spam.example', mailbox_id: null });
  });
});
describe('域名收件应用发件人过滤', () => {
  it('全局黑名单在自动建档之前拒收：不建地址、不保存邮件', async () => {
    await filter('block', '@blocked-a.example');
    const address = `${prefix()}@example.test`;
    await expect(receiveDomain(bindings, address, mail('x@blocked-a.example'), Date.now())).rejects.toMatchObject({ code: 'sender_rejected' });
    expect(await mailboxFor(address)).toBeNull();
    const accepted = await receiveDomain(bindings, address, mail('x@fine-a.example'), Date.now());
    expect(accepted.mailbox_id).toBe((await mailboxFor(address))!.id);
  });
  it('正则黑名单覆盖子域；不误伤仿冒后缀之外的域', async () => {
    await filter('block', '.+@(?:[a-z0-9-]+\\.)*blocked-b\\.example', 'regex');
    const box = await createDomainMailbox(bindings, { prefix: prefix() });
    await expect(receiveDomain(bindings, box.address, mail('x@mx.blocked-b.example'), Date.now())).rejects.toMatchObject({ code: 'sender_rejected' });
    expect((await receiveDomain(bindings, box.address, mail('x@blocked-b.example.fine'), Date.now())).mailbox_id).toBe(box.id);
  });
  it('邮箱白名单只收匹配发件人；不影响其他邮箱', async () => {
    const box = await createDomainMailbox(bindings, { prefix: prefix() }), other = await createDomainMailbox(bindings, { prefix: prefix() });
    await filter('allow', '@allowed-c.example', 'exact', box.id);
    await expect(receiveDomain(bindings, box.address, mail('x@random-c.example'), Date.now())).rejects.toMatchObject({ code: 'sender_rejected', message: '发件人不在此邮箱的白名单中' });
    expect((await receiveDomain(bindings, box.address, mail('x@allowed-c.example'), Date.now())).mailbox_id).toBe(box.id);
    expect((await receiveDomain(bindings, other.address, mail('x@random-c.example'), Date.now())).mailbox_id).toBe(other.id);
  });
  it('SMTP 退信原因为纯 ASCII 且逐项区分：删除/停用/过期/屏蔽', async () => {
    const reject = async (to: string, from: string) => {
      let reason: string | undefined;
      const raw = mail(from);
      await email({ to, from, rawSize: raw.length, raw: new Response(raw).body!, setReject: (r: string) => { reason = r; } } as unknown as ForwardableEmailMessage, bindings);
      return reason;
    };
    const gone = await createDomainMailbox(bindings, { prefix: prefix() }), off = await createDomainMailbox(bindings, { prefix: prefix() }), old = await createDomainMailbox(bindings, { prefix: prefix() });
    await env.DB.prepare('UPDATE vv_mailboxes SET enabled=0,deleted_at=? WHERE id=?').bind(Date.now(), gone.id).run();
    await env.DB.prepare('UPDATE vv_mailboxes SET enabled=0 WHERE id=?').bind(off.id).run();
    await env.DB.prepare('UPDATE vv_mailboxes SET expires_at=? WHERE id=?').bind(Date.now() - 1000, old.id).run();
    await filter('block', '@smtp-f.example');
    const reasons = [await reject(gone.address, 'a@ok-f.example'), await reject(off.address, 'a@ok-f.example'), await reject(old.address, 'a@ok-f.example'), await reject(`${prefix()}@example.test`, 'a@smtp-f.example')];
    expect(reasons).toEqual(['Mailbox has been deleted', 'Mailbox is disabled', 'Mailbox has expired', 'Sender is blocked by the recipient']);
    expect(Object.values(SMTP_REASONS).every(r => /^[\x20-\x7e]+$/.test(r))).toBe(true);
  });
  it('收件结构化日志：接收与拒收各一行，只含域名/大小/ID/原因，不含地址、发件人、主题或验证码', async () => {
    const lines: string[] = [], spy = vi.spyOn(console, 'log').mockImplementation(l => { lines.push(String(l)); });
    try {
      const local = prefix(), to = `${local}@example.test`, raw = new TextEncoder().encode(`From: <leaky@logcheck-g.example>\r\nTo: ${to}\r\nSubject: SecretSubject\r\n\r\ncode 735164`);
      await email({ to, from: 'leaky@logcheck-g.example', rawSize: raw.length, raw: new Response(raw).body!, setReject() {} } as unknown as ForwardableEmailMessage, bindings);
      await filter('block', '@logcheck-h.example');
      const blocked = new TextEncoder().encode('From: <x@logcheck-h.example>\r\n\r\nhi');
      await email({ to, from: 'x@logcheck-h.example', rawSize: blocked.length, raw: new Response(blocked).body!, setReject() {} } as unknown as ForwardableEmailMessage, bindings);
      const events = lines.map(l => JSON.parse(l)).filter(e => e.event === 'mail.receive');
      expect(events).toEqual([
        expect.objectContaining({ outcome: 'accepted', domain: 'example.test', message_id: expect.stringMatching(/^msg_/) }),
        expect.objectContaining({ outcome: 'rejected', reason: 'sender', detail: 'Sender is blocked by the recipient', domain: 'example.test' })
      ]);
      const text = lines.join('\n');
      for (const secret of [local, 'leaky', 'logcheck-g', 'SecretSubject', '735164']) expect(text).not.toContain(secret);
    } finally { spy.mockRestore(); }
  });
  it('停用地址仍先按收件人拒收', async () => {
    const box = await createDomainMailbox(bindings, { prefix: prefix() });
    await env.DB.prepare('UPDATE vv_mailboxes SET enabled=0 WHERE id=?').bind(box.id).run();
    await expect(receiveDomain(bindings, box.address, mail('x@any-d.example'), Date.now())).rejects.toMatchObject({ code: 'recipient_rejected' });
  });
});
describe('发件人过滤 API', () => {
  async function owner() {
    const cookie = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''), csrf = 'filter-csrf';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)').bind(await sha256(cookie), csrf, Date.now() + 3600_000, Date.now(), Date.now()).run();
    return (path: string, method = 'GET', body?: unknown) => app.request(`${bindings.APP_ORIGIN}/api/v1${path}`, { method,
      headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, bindings);
  }
  it('仅所有者可增删查；校验邮箱存在；变更有审计', async () => {
    const request = await owner(), box = await createDomainMailbox(bindings, { prefix: prefix() });
    const created = await request('/sender-filters', 'POST', { action: 'allow', sender: '@api-e.example', mailbox_id: box.id, note: '只收' });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect((await request('/sender-filters', 'POST', { action: 'allow', sender: '@api-e.example' })).status).toBe(400);
    expect((await request('/sender-filters', 'POST', { action: 'block', sender: '@api-e.example', mailbox_id: 'mb_missing' })).status).toBe(400);
    const listed = (await (await request('/sender-filters')).json()).items.find((x: any) => x.id === id);
    expect(listed).toMatchObject({ action: 'allow', sender: '@api-e.example', mailbox_address: box.address, note: '只收' });
    expect((await request(`/sender-filters/${id}`, 'DELETE')).status).toBe(200);
    expect((await (await request('/sender-filters')).json()).items.some((x: any) => x.id === id)).toBe(false);
    const audits = (await env.DB.prepare('SELECT action FROM vv_audit_events WHERE resource=?').bind(id).all()).results.map((r: any) => r.action).sort();
    expect(audits).toEqual(['sender_filter.create', 'sender_filter.delete']);
    const token = 'filter-token';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('filter-key', 'F', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const byKey = await app.request('https://verify.test/api/v1/sender-filters', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'block', sender: '@x.example' }) }, bindings);
    expect(byKey.status).toBe(403);
  });
  it('信封 MAIL FROM 与多 From 头不能绕过发件人黑名单；CATCH_ALL 接受含点号/加号的合法前缀', async () => {
    const request = await owner();
    const block = await request('/sender-filters', 'POST', { action: 'block', sender: '@blocked.example' });
    expect(block.status).toBe(201);
    const { receiveDomain } = await import('../src/mail/domain');
    const createEnv = { ...bindings, CATCH_ALL: 'create' as const };
    // Spoofed benign From header with blocked SMTP envelope MAIL FROM must still be blocked.
    const mime = new TextEncoder().encode('From: good@safe.example\r\nSubject: Hi\r\n\r\nCode 123456');
    await expect(receiveDomain(createEnv, 'alice.bob+tag@example.test', mime, Date.now(), 'evil@blocked.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    // Multi-From header containing blocked sender as 2nd header must also be blocked.
    const multiFrom = new TextEncoder().encode('From: good@safe.example\r\nFrom: evil@blocked.example\r\nSubject: Hi\r\n\r\nCode 123456');
    await expect(receiveDomain(createEnv, 'alice.bob+tag@example.test', multiFrom, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    // Legitimate catch-all address with dot, underscore, hyphen and plus succeeds.
    const ok = await receiveDomain(createEnv, 'alice.bob_1-2+tag@example.test', mime, Date.now(), 'good@safe.example');
    expect(ok.id).toMatch(/^msg_/);
    // Invalid catch-all local part maps cleanly to recipient_rejected.
    await expect(receiveDomain(createEnv, '..bad..@example.test', mime, Date.now())).rejects.toMatchObject({ code: 'recipient_rejected' });
    // Quoted display names cannot trigger blocklist false positives or bypass allow lists.
    const allowBox = await createDomainMailbox(bindings, { prefix: prefix() });
    expect((await request('/sender-filters', 'POST', { action: 'allow', sender: '@trusted.example', mailbox_id: allowBox.id })).status).toBe(201);
    const quotedAllowed = new TextEncoder().encode('From: "report spam@blocked.example" <ok@trusted.example>\r\nSubject: Ok\r\n\r\nCode 112233');
    expect((await receiveDomain(createEnv, allowBox.address, quotedAllowed, Date.now(), 'ok@trusted.example')).id).toMatch(/^msg_/);
    const multiAllowBypass = new TextEncoder().encode('From: ok@trusted.example\r\nFrom: evil@untrusted.example\r\nSubject: Bypass\r\n\r\nCode 112233');
    await expect(receiveDomain(createEnv, allowBox.address, multiAllowBypass, Date.now(), 'ok@trusted.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    // Nested RFC 5322 comment, quoted local-part, quote inside comment, and >64 KiB header padding must not bypass blocklist.
    const nested = new TextEncoder().encode('From: good@safe.example\r\nFrom: bad(a(b))@blocked.example\r\nSubject: Hi\r\n\r\nCode 123456');
    await expect(receiveDomain(createEnv, 'nested@example.test', nested, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    const quotedLocal = new TextEncoder().encode('From: good@safe.example\r\nFrom: "evil"@blocked.example\r\nSubject: Hi\r\n\r\nCode 123456');
    await expect(receiveDomain(createEnv, 'quoted-local@example.test', quotedLocal, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    const quoteInComment = new TextEncoder().encode('From: good@safe.example\r\nFrom: (fake " quote) evil@blocked.example (")\r\nSubject: Hi\r\n\r\nCode 123456');
    await expect(receiveDomain(createEnv, 'quote-comment@example.test', quoteInComment, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    const padded = new TextEncoder().encode(`From: good@safe.example\r\nX-Pad: ${'a'.repeat(70_000)}\r\nFrom: evil@blocked.example\r\nSubject: Hi\r\n\r\nCode 123456`);
    await expect(receiveDomain(createEnv, 'padded@example.test', padded, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    // Dotted whitespace bypass, RFC 5322 group From, and >512 KiB trailing From header must not bypass blocklist.
    const dotSpace = new TextEncoder().encode('From: good@safe.example\r\nFrom: evil@blocked.example .x\r\nSubject: Hi\r\n\r\nCode 123456');
    await expect(receiveDomain(createEnv, 'dot-space@example.test', dotSpace, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    const groupFrom = new TextEncoder().encode('From: Support: good@safe.example, evil@blocked.example;\r\nSubject: Hi\r\n\r\nCode 123456');
    await expect(receiveDomain(createEnv, 'group-from@example.test', groupFrom, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    const hugePad = new TextEncoder().encode(`From: good@safe.example\r\nX-Pad: ${'a'.repeat(540_000)}\r\nFrom: evil@blocked.example\r\nSubject: Hi\r\n\r\nCode 123456`);
    await expect(receiveDomain(createEnv, 'huge-pad@example.test', hugePad, Date.now(), 'good@safe.example')).rejects.toMatchObject({ code: 'sender_rejected' });
    // Multi-From mail blanks senderAddress so sender-pinned Tier-1 rules cannot be spoofed while displaying every sender.
    const { commonParseMail } = await import('../src/common');
    const multiParsed = await commonParseMail(new TextEncoder().encode('From: Google <noreply@accounts.google.com>\r\nFrom: Evil <attacker@evil.example>\r\nSubject: Code\r\n\r\nYour code is 482913'));
    expect(multiParsed.senderAddress).toBe('');
    expect(multiParsed.sender).toContain('noreply@accounts.google.com');
    expect(multiParsed.sender).toContain('attacker@evil.example');
    expect(multiParsed.fromAddresses).toEqual(['noreply@accounts.google.com', 'attacker@evil.example']);
  });
});
