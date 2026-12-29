import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { ruleInput, extractRules, presetRules, senderMatches, configuredRules } from '../src/rules/engine';
import { createDomainMailbox } from '../src/mail/domain';
import { archive } from '../src/mail/archive';
import { app } from '../src/worker';
import { sha256 } from '../src/auth/crypto';
import { localCode } from '../src/mail/query';
import { extract } from '../src/mail/extract';
import type { Env } from '../src/types';
const bindings = env as unknown as Env;
const sample = (patch = {}) => ({ sender: 'sender@example.com', subject: 'Login', text: 'code 123456', html: '', ...patch });
const rule = (patch = {}, id = 'custom') => ruleInput({ name: 'Custom', pattern: 'PIN: ([A-Z0-9]{6})', kind: 'code', ...patch }, id);
describe('规则优先级、解释和预算', () => {
  it('预置与自定义规则同级：只按优先级排序，同优先级不同结果为歧义；规则都优先于通用', () => {
    const mail = sample({ sender: 'noreply@accounts.google.com', text: 'G-111111\ncode 222222\nPIN: ABC123' });
    // Same priority as the Google preset: two rules, two values, no tier between them.
    expect(extractRules(mail, [...presetRules, rule({ sender: '@accounts.google.com' })])).toMatchObject({ status: 'ambiguous', code: null });
    expect(extractRules(mail, [...presetRules, rule({ sender: '@accounts.google.com', priority: 1 })])).toMatchObject({ status: 'ok', code: 'ABC123', rule: 'custom' });
    expect(extractRules(mail, [...presetRules, rule({ sender: '@google.com' })])).toMatchObject({ code: '111111', rule: 'builtin:google' });
    // A rule hit outranks the generic keyword rule whatever its priority.
    expect(extractRules(mail, [rule({ sender: '@accounts.google.com', priority: -100 })])).toMatchObject({ status: 'ok', code: 'ABC123' });
    expect(extractRules(sample({ text: 'PIN: ABC123 PIN: DEF456' }), [rule()])).toMatchObject({ status: 'ambiguous', code: null });
    expect(extractRules(sample({ text: 'PIN: ABC123 PASS: DEF456' }), [rule({ priority: 1 }), rule({ pattern: 'PASS: ([A-Z0-9]{6})', priority: 2 }, 'higher')])).toMatchObject({ status: 'ok', code: 'DEF456', rule: 'higher' });
  });
  it.each([
    ['google', 'noreply@accounts.google.com', 'G-012345'],
    ['microsoft', 'account-security-noreply@accountprotection.microsoft.com', 'Security code: 012345'],
    ['github', 'noreply@github.com', 'Your verification code: 012345'],
    ['apple', 'appleid@id.apple.com', 'Apple ID code: 012345'],
    ['amazon', 'account@amazon.com', 'OTP: 012345']
  ])('内置 %s 严格发件域和模板，不影响同码独立邮件', (name, sender, text) => {
    expect(extractRules(sample({ sender, text }))).toMatchObject({ status: 'ok', code: '012345', rule: `builtin:${name}` });
    expect(extractRules(sample({ sender: 'evil@not-' + sender.split('@')[1], text })).rule).not.toBe(`builtin:${name}`);
  });
  it('隐藏/引用内容不进入自定义规则，链接保留可见目标且从不访问', () => {
    const result = extractRules(sample({ text: '', html: '<p>PIN: ABC123</p><blockquote>PIN: DEF456</blockquote><div hidden>PIN: XYZ999</div>' }), [rule()]);
    expect(result.code).toBe('ABC123');
    const link = rule({ pattern: '(https://example.com/activate/[a-z]+)', kind: 'link' });
    expect(extractRules(sample({ html: '<a href="https://example.com/activate/visible">确认</a><div hidden><a href="https://example.com/activate/hidden">确认</a></div>' }), [link])).toMatchObject({ status: 'ok', link: 'https://example.com/activate/visible' });
    expect(extractRules(sample({ text: 'PIN: ABC123\nOn yesterday wrote:\nPIN: XYZ999' }), [rule()]).code).toBe('ABC123');
  });
  it('安全正则拒绝回溯引用/非法捕获组，复杂嵌套表达式不会指数执行', () => {
    expect(() => rule({ pattern: '(a)\\1' })).toThrow('RE2');
    expect(() => rule({ pattern: '(a)', capture_group: 2 })).toThrow('捕获组');
    expect(() => rule({ sender: 12 })).toThrow('发件');
    const started = Date.now();
    const result = extractRules(sample({ text: 'a'.repeat(4096) + '!' }), [rule({ pattern: '((a+)+)$' })]);
    expect(result.status).toBe('not_found'); expect(Date.now() - started).toBeLessThan(2000);
  });
  it('内容/候选预算超限返回 limited；不返回部分提取的码', () => {
    expect(extractRules(sample({ text: 'PIN: ABC123' + ' '.repeat(262144) }), [rule()])).toMatchObject({ status: 'ambiguous', code: null, limited: true });
    expect(extractRules(sample({ text: 'PIN: ABC123 '.repeat(150) }), [rule()])).toMatchObject({ status: 'ambiguous', limited: true });
    expect(presetRules.length).toBe(7);
  });
});
describe('发件人正则', () => {
  it('整址匹配：覆盖临时子域，拒绝仿冒域名，大小写不敏感', () => {
    const openai = rule({ sender: '.+@(?:[a-z0-9-]+\\.)*openai\\.com', sender_match: 'regex' });
    for (const sender of ['noreply@openai.com', 'noreply@tm.openai.com', 'otp@tm1.openai.com', 'a@mail.tm.openai.com', 'NoReply@TM.OpenAI.com'])
      expect(senderMatches(openai, sender), sender).toBe(true);
    for (const sender of ['noreply@openai.com.evil.example', 'noreply@evilopenai.com', 'openai.com@evil.example', ''])
      expect(senderMatches(openai, sender), sender).toBe(false);
  });
  it('正则保留大小写写法；精确模式仍转小写；非法输入明确报错', () => {
    expect(rule({ sender: '.+@Example\\.COM', sender_match: 'regex' }).sender).toBe('.+@Example\\.COM');
    expect(rule({ sender: 'A@Example.COM' }).sender).toBe('a@example.com');
    expect(() => rule({ sender: '', sender_match: 'regex' })).toThrow('发件人正则');
    expect(() => rule({ sender: '(a)\\1', sender_match: 'regex' })).toThrow('RE2');
    expect(() => rule({ sender: '@example.com', sender_match: 'fuzzy' })).toThrow('exact/regex');
  });
  it('精确 @domain 不含子域，与此前行为一致', () => {
    const exact = rule({ sender: '@github.com' });
    expect(senderMatches(exact, 'noreply@github.com')).toBe(true);
    expect(senderMatches(exact, 'noreply@notifications.github.com')).toBe(false);
  });
});
describe('预置规则是普通规则', () => {
  async function owner() {
    const cookie = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''), csrf = 'rules-csrf';
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)').bind(await sha256(cookie), csrf, Date.now() + 3600_000, Date.now(), Date.now()).run();
    return (path: string, method = 'GET', body?: unknown) => app.request(`${bindings.APP_ORIGIN}/api/v1${path}`, { method,
      headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, bindings);
  }
  const github = { sender: 'noreply@notifications.github.com', subject: '', text: 'Your verification code: 012345', html: '' };
  it('迁移写入 7 条预置规则；与其他规则同一列表，可编辑、停用、删除且不会再出现', async () => {
    const request = await owner(), id = encodeURIComponent('builtin:github');
    const listed = await (await request('/rules')).json();
    expect(listed.builtins).toBeUndefined();
    expect(listed.items.map((r: any) => r.id).sort()).toEqual(presetRules.map(r => r.id).sort());
    expect(listed.items.every((r: any) => r.fold_width === 1)).toBe(true);
    // Default @github.com is exact: a notifications. subdomain falls back to generic.
    expect(extractRules(github, (await configuredRules(bindings)).enabled)).toMatchObject({ code: '012345', rule: 'builtin:generic-keyword' });
    const preset = presetRules.find(r => r.id === 'builtin:github')!;
    const draft = await (await request('/rules/test', 'POST', { ...github, rule: { ...preset, sender: '.+@(?:[a-z0-9-]+\\.)*github\\.com', sender_match: 'regex' } })).json();
    expect(draft).toMatchObject({ status: 'ok', code: '012345', rule: 'builtin:github' });
    expect((await env.DB.prepare("SELECT sender_match FROM vv_rules WHERE id='builtin:github'").first())!.sender_match).toBe('exact'); // drafts are not saved
    expect((await request(`/rules/${id}`, 'PATCH', { sender: '.+@(?:[a-z0-9-]+\\.)*github\\.com', sender_match: 'regex' })).status).toBe(200);
    expect(extractRules(github, (await configuredRules(bindings)).enabled)).toMatchObject({ code: '012345', rule: 'builtin:github' });
    expect((await request(`/rules/${id}`, 'PATCH', { enabled: 0 })).status).toBe(200);
    expect(extractRules(github, (await configuredRules(bindings)).enabled).rule).toBe('builtin:generic-keyword');
    expect((await request(`/rules/${id}`, 'PATCH', { pattern: '(a)\\1' })).status).toBe(400);
    expect((await request(`/rules/${encodeURIComponent('builtin:missing')}`, 'PATCH', { enabled: 0 })).status).toBe(404);
    expect((await request(`/rules/${id}`, 'DELETE')).status).toBe(200);
    expect((await configuredRules(bindings)).all.map(r => r.id)).not.toContain('builtin:github');
    expect((await request(`/rules/${id}`, 'PATCH', { enabled: 1 })).status).toBe(404); // deleted presets do not come back
    const audits = (await env.DB.prepare("SELECT action FROM vv_audit_events WHERE resource='builtin:github'").all()).results.map((r: any) => r.action).sort();
    expect(audits).toEqual(['rule.delete', 'rule.update', 'rule.update']);
  });
  it('全角统一按规则单独设置：预置开启，新规则默认关闭', async () => {
    const fullWidth = sample({ sender: 'noreply@accounts.google.com', text: 'G-１２３４５６' });
    expect(extractRules(fullWidth, presetRules)).toMatchObject({ status: 'ok', code: '123456', rule: 'builtin:google' });
    const own = rule({ pattern: 'G-([0-9]{6})' });
    expect(own.fold_width).toBe(0);
    expect(extractRules(fullWidth, [own]).rule).not.toBe('custom');
    expect(extractRules(fullWidth, [rule({ pattern: 'G-([0-9]{6})', fold_width: 1 })])).toMatchObject({ status: 'ok', code: '123456', rule: 'custom' });
  });
  it('规则总数上限包含预置规则', async () => {
    const request = await owner();
    for (let i = 0; i < 93; i++) await env.DB.prepare("INSERT INTO vv_rules(id,name,pattern,kind,priority,created_at) VALUES(?,'r','PIN: ([0-9]{6})','code',0,0)").bind(`r${i}`).run();
    expect((await request('/rules', 'POST', { name: 'over', pattern: 'X([0-9]{6})' })).status).toBe(409);
  });
  it('API Key 不能修改规则', async () => {
    const token = 'rule-builtin-token';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('rule-builtin-key', 'Rule', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const response = await app.request(`https://verify.test/api/v1/rules/${encodeURIComponent('builtin:github')}`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{"enabled":0}' }, bindings);
    expect(response.status).toBe(403);
    expect((await env.DB.prepare("SELECT enabled FROM vv_rules WHERE id='builtin:github'").first())!.enabled).toBe(1);
  });
});
describe('归档/历史重提取和权限', () => {
  it('所有来源公共归档使用规则，重提取不重置收件/TTL/保留时钟，清理后拒绝复活', async () => {
    const box = await createDomainMailbox(bindings, { prefix: 'rules' });
    await env.DB.prepare("INSERT INTO vv_rules(id,name,pattern,kind,priority,created_at) VALUES('custom','Test','PIN: ([A-Z0-9]{6})','code',10,?)").bind(Date.now()).run();
    const message = await archive(bindings, box, { upstreamId: 'test', receivedAt: Date.now() - 600000, parsed: { sender: '', senderAddress: 'sender@example.com', subject: 'Test', text: 'PIN: ABC123', html: '', headers: [], attachments: [] } });
    const extraction = await env.DB.prepare('SELECT * FROM vv_extractions WHERE message_id=?').bind(message.id).first();
    expect(extraction.code).toBe('ABC123');
    const token = 'rule-test-token'; await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('rule-key', 'Rule', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const req = (path: string) => app.request(`https://verify.test/api/v1${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' }, bindings);
    expect((await req('/rules/test')).status).toBe(403);
    const response = await req(`/messages/${message.id}/reextract`); expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expires_at: message.expires_at, received_at: message.received_at, extraction_created_at: extraction.created_at });
    expect(await localCode(bindings, box.id)).toMatchObject({ status: 'not_found' });
    await env.DB.prepare('DELETE FROM vv_extractions WHERE message_id=?').bind(message.id).run();
    expect((await req(`/messages/${message.id}/reextract`)).status).toBe(409);
    await env.DB.prepare("UPDATE vv_api_keys SET mailbox_ids='[]' WHERE id='rule-key'").run();
    expect((await req(`/messages/${message.id}/reextract`)).status).toBe(404);
  });
  it('HTML 超过 256 个链接时仍保留无链接竞争的 Tier 1 验证码规则提取', () => {
    const manyLinks = '<a href="https://shop.example/p">item</a>'.repeat(270);
    const html = `<p>Your Google verification code is 482913</p>${manyLinks}`;
    const result = extractRules({ sender: 'noreply@accounts.google.com', subject: 'Code', text: '', html }, presetRules);
    expect(result).toMatchObject({ status: 'ok', code: '482913', rule: 'builtin:google' });
  });
  it('linksLimited 与规则步数超限（>512）同时发生时仍返回 ambiguous（limited）', () => {
    const manyLinks = '<a href="https://shop.example/p">item</a>'.repeat(270);
    const noisy = 'ZZ '.repeat(520);
    const html = `<p>Your Google verification code is 482913</p><p>${noisy}</p>${manyLinks}`;
    const noisyRule = rule({ name: 'Noisy', pattern: '(ZZ)', kind: 'code', priority: -1 }, 'noisy');
    const result = extractRules({ sender: 'noreply@accounts.google.com', subject: 'Code', text: '', html }, [...presetRules, noisyRule]);
    expect(result).toMatchObject({ status: 'ambiguous', code: null, limited: true });
  });
  it('linksLimited 与通用关键词扫描上限（>512）同时发生时仍保留 hardLimited', () => {
    const manyLinks = '<a href="https://shop.example/p">item</a>'.repeat(270);
    const kwSpam = 'code 123456 '.repeat(520);
    const html = `<p>Your Google verification code is 482913</p><p>${kwSpam}</p>${manyLinks}`;
    const result = extractRules({ sender: 'noreply@accounts.google.com', subject: 'Code', text: '', html }, presetRules);
    expect(result).toMatchObject({ status: 'ambiguous', code: null, limited: true });
  });
  it('低优先级 link 规则在超长 href 拼接超限时，不误伤已命中的 Tier-1 验证码规则', () => {
    const longLinks = Array.from({ length: 40 }, (_, i) => `<a href="https://track.example/${'a'.repeat(7000)}/${i}">x</a>`).join('');
    const html = `<p>Your Google verification code is 482913</p>${longLinks}`;
    const linkRule = rule({ name: 'AnyLink', pattern: '(https://unused\\.example/\\w+)', kind: 'link', priority: -10 }, 'any-link');
    const result = extractRules({ sender: 'noreply@accounts.google.com', subject: 'Code', text: '', html }, [...presetRules, linkRule]);
    expect(result).toMatchObject({ status: 'ok', code: '482913', rule: 'builtin:google' });
  });
  it('HTML 回复/转发区链接不进入提取；>8192 链接规则跳过不置 limited；Tier-0 满 128 不挤占 Tier-1；高优 link 截断不被低优 code 掩盖；100 条满额可测禁用的草稿；fold_width=1 折叠 subject', async () => {
    // 1) Quoted / reply-preamble <a href> excluded from Tier-0 and Tier-1 link extraction.
    const quotedHtml = '<p>Hello world</p><div id="divRplyFwdMsg"><a href="https://old.example/verify">Old</a></div><p>On Tue wrote: <a href="https://stale.example/reset">Stale</a></p>';
    const anyLink = rule({ name: 'Link', pattern: '(https://(?:old|stale)\\.example/\\w+)', kind: 'link' }, 'link-check');
    expect(extractRules({ sender: 'a@example.com', subject: 'Hi', text: '', html: quotedHtml }, [anyLink])).toMatchObject({ status: 'not_found', link: null });

    // 2) Single >8192 link is skipped without setting limited.
    const giantLink = `<a href="https://huge.example/${'x'.repeat(8500)}">big</a>`;
    const okWithGiant = extractRules({ sender: 'noreply@accounts.google.com', subject: 'Code', text: '', html: `<p>Your Google verification code is 617283</p>${giantLink}` }, [...presetRules, rule({ name: 'L', pattern: '(https://huge\\.example/\\w+)', kind: 'link' }, 'l-huge')]);
    expect(okWithGiant).toMatchObject({ status: 'ok', code: '617283', rule: 'builtin:google' });
    expect(okWithGiant.limited).toBeFalsy();

    // 3) 128 Tier-0 generic candidates do not crowd out Tier-1 builtin:google.
    const spamCodes = Array.from({ length: 135 }, (_, i) => `code ${String(100000 + i)}`).join(' ');
    const crowded = extractRules({ sender: 'noreply@accounts.google.com', subject: 'Code', text: `${spamCodes} Your Google verification code is 909192`, html: '' }, presetRules);
    expect(crowded).toMatchObject({ status: 'ok', code: '909192', rule: 'builtin:google' });

    // 4) Higher-priority link rule truncated by >256 links is not masked by lower-priority code rule.
    const manyLinks = '<a href="https://shop.example/p">item</a>'.repeat(270);
    const highLink = rule({ name: 'HiLink', pattern: '(https://target\\.example/\\w+)', kind: 'link', priority: 10 }, 'hi-link');
    const lowCode = rule({ name: 'LoCode', pattern: 'PIN: ([0-9]{6})', kind: 'code', priority: 1 }, 'lo-code');
    const masked = extractRules({ sender: 'a@example.com', subject: 'Code', text: '', html: `<p>PIN: 223344</p>${manyLinks}` }, [highLink, lowCode]);
    expect(masked).toMatchObject({ status: 'ambiguous', limited: true });

    // 5) fold_width=1 folds subject width.
    const folded = extractRules({ sender: 'a@example.com', subject: 'ＰＩＮ：９８７６５４', text: '', html: '' }, [rule({ name: 'Fold', pattern: 'PIN:([0-9]{6})', kind: 'code', fold_width: 1 }, 'fold-subj')]);
    expect(folded).toMatchObject({ status: 'ok', code: '987654', rule: 'fold-subj' });

    // 6) POST /rules/test works at 100-rule limit with an enabled: 0 draft.
    const cookie = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''), csrf = 'rules-100-csrf';
    await env.DB.prepare('INSERT INTO vv_owner(id,password_hash,created_at) VALUES(1,?,?)').bind('unused', Date.now()).run().catch(() => {});
    await env.DB.prepare('INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES(?,?,?,?,?)').bind(await sha256(cookie), csrf, Date.now() + 3600_000, Date.now(), Date.now()).run();
    const existingCount = (await env.DB.prepare('SELECT COUNT(*) AS n FROM vv_rules').first<{ n: number }>())!.n;
    const filler = [];
    for (let i = existingCount; i < 100; i++) filler.push(env.DB.prepare("INSERT INTO vv_rules(id,name,pattern,kind,priority,created_at) VALUES(?,'r','ZZ: ([0-9]{6})','code',0,0)").bind(`full-${i}`));
    if (filler.length) await env.DB.batch(filler);
    const res = await app.request(`${bindings.APP_ORIGIN}/api/v1/rules/test`, {
      method: 'POST',
      headers: { Cookie: `vv_session=${cookie}`, Origin: bindings.APP_ORIGIN, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: 'a@example.com', subject: 'Test', text: 'DRAFT: 765432', html: '', rule: { name: 'Draft', pattern: 'DRAFT: ([0-9]{6})', kind: 'code', enabled: 0 } })
    }, bindings);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', code: '765432' });
  });
  it('HTML CRLF 表格/前导 &nbsp;/无文本图片按钮/转发与 Outlook <br>/<div> 换行及纯文本 >256 链接限额均精确对齐', () => {
    const anyLink = rule({ name: 'AnyLink', pattern: '(https://[a-z0-9.-]+/\\S+)', kind: 'link' }, 'any-link');

    // 1) CRLF formatted table before reply header must not let stale reply link drift left into live body.
    const crlfRows = Array.from({ length: 15 }, (_, i) => `<tr><td>row ${i}</td></tr>`).join('\r\n');
    const crlfHtml = `<table>\r\n${crlfRows}\r\n</table>\r\n<p>On Mon, Jan 1 wrote:</p>\r\n<p><a href="https://stale.example/old-token">Old</a></p>`;
    expect(extractRules({ sender: 'a@example.com', subject: 'Hi', text: '', html: crlfHtml }, [anyLink])).toMatchObject({ status: 'not_found', link: null });

    // 2) Leading &nbsp; must not shift live link right past reply cutEnd.
    const nbspHtml = '<p>&nbsp;</p><p><a href="https://live.example/verify">Verify</a></p><p>On Mon, Jan 1 wrote:</p><p><a href="https://stale.example/drop">Old</a></p>';
    expect(extractRules({ sender: 'a@example.com', subject: 'Hi', text: '', html: nbspHtml }, [anyLink])).toMatchObject({ status: 'ok', link: 'https://live.example/verify' });

    // 3) Image-only button immediately before reply header stays alive (both with and without intro text).
    const imgTop = '<p><a href="https://live.example/img-top"><img alt="Verify" src="x"></a></p><p>On Mon, Jan 1 wrote:</p><p><a href="https://stale.example/drop">Old</a></p>';
    expect(extractRules({ sender: 'a@example.com', subject: 'Hi', text: '', html: imgTop }, [anyLink])).toMatchObject({ status: 'ok', link: 'https://live.example/img-top' });
    const imgIntro = '<p>Please click:</p><p><a href="https://live.example/img-intro"><img alt="Verify" src="x"></a></p><p>On Mon, Jan 1 wrote:</p><p><a href="https://stale.example/drop">Old</a></p>';
    expect(extractRules({ sender: 'a@example.com', subject: 'Hi', text: '', html: imgIntro }, [anyLink])).toMatchObject({ status: 'ok', link: 'https://live.example/img-intro' });

    // 4) HTML <br>-separated forward headers and <div> Outlook From/Sent reply headers strip header/reply links and codes.
    const fwdHtml = '<p>---------- Forwarded message ---------<br>From: a@b.com<br>Date: Mon<br>To: <a href="https://hdr.example/skip">hdr</a><br>Body <a href="https://live.example/fwd">ok</a></p>';
    expect(extractRules({ sender: 'a@example.com', subject: 'Fwd', text: '', html: fwdHtml }, [anyLink])).toMatchObject({ status: 'ok', link: 'https://live.example/fwd' });
    const outlookHtml = '<p>Fresh message</p><div>From: old@example.com</div><div>Sent: Mon</div><p>code 999999</p>';
    expect(extractRules({ sender: 'a@example.com', subject: 'Re', text: '', html: outlookHtml }, presetRules)).toMatchObject({ status: 'not_found', code: null });

    // 5) >256 plain-text URLs mark limited: true when no Tier-1 code wins.
    const manyPlainUrls = Array.from({ length: 265 }, (_, i) => `https://bulk.example/${i}`).join('\n');
    expect(extractRules({ sender: 'a@example.com', subject: 'Urls', text: manyPlainUrls, html: '' }, [anyLink])).toMatchObject({ status: 'ambiguous', limited: true });
  });
  it('第八轮回归：无文本图片按钮 layoutText 精确防越界/误删，且无 Tier-1 命中时保留 Tier-0 128 候选截断歧义', () => {
    // 1) Reply header followed by 40 <br> tags and an image-only verify link must NOT escape into live body.
    const deepReply = '<p>Hi</p><p>On Mon, Jan 1, 2026, Alice wrote:</p>'
      + '<br>'.repeat(40)
      + '<a href="https://old.example/verify?token=abcdefgh12345678"><img src="btn.png"></a>';
    expect(extract('Re: Verify', '', deepReply)).toMatchObject({ status: 'not_found', link: null });
    expect(extractRules({ sender: 'a@example.com', subject: 'Re: Verify', text: '', html: deepReply }, presetRules)).toMatchObject({ status: 'not_found', link: null });

    // 2) Forwarded HTML whose body starts with an image-only verify link keeps the button (both <br><br> and <br>), while stripping header image link.
    const fwdDoubleBr = '<div>---------- Forwarded message ---------<br>'
      + 'From: Acme &lt;noreply@acme.example&gt;<br>Date: Mon, Jan 1, 2026<br>'
      + 'Subject: Confirm<br>To: <a href="https://hdr.example/verify?token=1111222233334444"><img src="hdr.png"></a><br><br>'
      + '<a href="https://acme.example/verify?token=abcdefgh12345678"><img src="confirm.png"></a>'
      + '<p>Welcome</p></div>';
    expect(extract('Fwd: Confirm', '', fwdDoubleBr)).toMatchObject({ status: 'ok', link: 'https://acme.example/verify?token=abcdefgh12345678' });
    const fwdSingleBr = fwdDoubleBr.replace('<br><br>', '<br>');
    expect(extract('Fwd: Confirm', '', fwdSingleBr)).toMatchObject({ status: 'ok', link: 'https://acme.example/verify?token=abcdefgh12345678' });

    // 3) Image-only button on the line AFTER a > quote stays alive (with or without trailing text), while inline > quote link is stripped.
    const afterQuoteWithText = '<p>&gt; Earlier quote</p><p><a href="https://acme.example/verify?token=abcdefgh12345678"><img src="verify.png"></a></p><p>Here it is.</p>';
    expect(extract('Re: Quote', '', afterQuoteWithText)).toMatchObject({ status: 'ok', link: 'https://acme.example/verify?token=abcdefgh12345678' });
    const afterQuoteTrailing = '<p>&gt; Earlier quote</p><p><a href="https://acme.example/verify?token=abcdefgh12345678"><img src="verify.png"></a></p>';
    expect(extract('Re: Quote', '', afterQuoteTrailing)).toMatchObject({ status: 'ok', link: 'https://acme.example/verify?token=abcdefgh12345678' });
    const inlineQuote = '<p>&gt; Earlier quote <a href="https://old.example/verify?token=abcdefgh12345678"><img src="old.png"></a></p>';
    expect(extract('Re: Quote', '', inlineQuote)).toMatchObject({ status: 'not_found', link: null });

    // 4) >128 Tier-0 candidates: without Tier-1 match, extractRules preserves ambiguous + limited; with Tier-1 match, Tier-1 still wins ok.
    const noiseCodes = Array.from({ length: 129 }, (_, i) => `pin ${String(100000 + i)}`).join('\n');
    const htmlWith129 = `<p>${noiseCodes}</p><a href="https://unknown.example/verify?token=abcdefgh12345678">Verify email</a>`;
    expect(extract('Notice', '', htmlWith129)).toMatchObject({ status: 'ambiguous', limited: true });
    expect(extractRules({ sender: 'unknown@example.org', subject: 'Notice', text: '', html: htmlWith129 }, presetRules)).toMatchObject({ status: 'ambiguous', limited: true });
    const tier1Rule = rule({ name: 'ExactCode', sender: 'vip@example.org', pattern: 'VIP: ([0-9]{6})', kind: 'code' }, 'vip-rule');
    expect(extractRules({ sender: 'vip@example.org', subject: 'Notice', text: '', html: `<p>VIP: 887766</p>${htmlWith129}` }, [tier1Rule])).toMatchObject({ status: 'ok', code: '887766' });
  });
});
