import { env } from 'cloudflare:workers';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { previewAccounts, parseAccounts } from '../src/sources/import';
import { microsoftToken, readCredentials } from '../src/sources/credentials';
import { refreshGraph, mergeGraphCursor } from '../src/sources/graph';
import * as graph from '../src/sources/graph';
import * as imap from '../src/sources/imap';
import { claimRefreshSlot } from '../src/sources/refresh';
import { app } from '../src/worker';
import { encrypt, sha256 } from '../src/auth/crypto';
import { localCode } from '../src/mail/query';
import { ensureGraphMime } from '../src/sources/graph-mime';
import { archive } from '../src/mail/archive';
import { cleanup } from '../src/mail/cleanup';
import type { Env, Mailbox } from '../src/types';
const bindings = env as unknown as Env;
async function graphBox(email = 'owner@example.com') {
  const id = crypto.randomUUID(), credentialId = crypto.randomUUID();
  const credential = { email, password: 'sensitive password', clientId: 'client-id-123', refreshToken: 'old-refresh-token' };
  await env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)').bind(credentialId, await encrypt(JSON.stringify(credential), bindings.MASTER_KEY, `credential:${credentialId}`), Date.now()).run();
  await env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,credential_id,created_at) VALUES(?,'outlook_graph',?,?,?,?)").bind(id, credential.email, credential.email, credentialId, Date.now()).run();
  return (await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(id).first()) as Mailbox;
}
afterEach(() => vi.restoreAllMocks());
it.each(['outlook_graph', 'imap'])('%s 授权失败时统一刷新入口只调用原协议', async source => {
  const box = await graphBox();
  await env.DB.prepare('UPDATE vv_mailboxes SET source=? WHERE id=?').bind(source, box.id).run();
  const key = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)')
    .bind('isolated', 'isolated', await sha256(key), '["mail:read"]', Date.now()).run();
  const graphCalls = vi.spyOn(graph, 'refreshGraph');
  const imapCalls = vi.spyOn(imap, 'refreshImap');
  const outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ error: 'invalid_grant' }, { status: 400 }));
  const response = await app.request(`https://verify.test/api/v1/mailboxes/${box.id}/refresh`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + key }
  }, bindings);
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ error: { code: 'authorization_expired' } });
  expect(graphCalls).toHaveBeenCalledTimes(source === 'outlook_graph' ? 1 : 0);
  expect(imapCalls).toHaveBeenCalledTimes(source === 'imap' ? 1 : 0);
  expect(outbound).toHaveBeenCalledTimes(1);
  const [url, init] = outbound.mock.calls[0];
  expect(new URL(String(url)).hostname).toBe('login.microsoftonline.com');
  expect(new URLSearchParams(String(init?.body)).get('scope')).toBe(source === 'imap'
    ? 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access'
    : 'https://graph.microsoft.com/.default offline_access');
});

describe('长轮询跨 isolate 共享上游取件', () => {
  it('取件槽：同一 5 秒槽只有一个获胜者；更宽的窗口可接管；下一槽重新竞争', async () => {
    const box = await graphBox(`slot-${crypto.randomUUID()}@example.com`), t = 1_800_000_000_000;
    expect((await claimRefreshSlot(bindings, box.id, t - 300_000, t)).claimed).toBe(true);
    expect((await claimRefreshSlot(bindings, box.id, t - 300_000, t + 1000)).claimed).toBe(false);   // same slot, same window
    expect((await claimRefreshSlot(bindings, box.id, t - 200_000, t + 2000)).claimed).toBe(false);   // narrower window is covered
    expect((await claimRefreshSlot(bindings, box.id, t - 400_000, t + 3000)).claimed).toBe(true);    // wider window needs its own fetch
    expect((await claimRefreshSlot(bindings, box.id, t - 300_000, t + 5000)).claimed).toBe(true);    // next slot
  });
  it('长轮询：首轮必取件；后续轮次若槽已被其他请求占用则不再调用上游', { timeout: 30_000 }, async () => {
    const run = async (preclaim: boolean) => {
      const box = await graphBox(`poll-${crypto.randomUUID()}@example.com`), key = `poll-${crypto.randomUUID()}`;
      await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind(key, 'poll', await sha256(key), '["mail:read"]', Date.now()).run();
      let lists = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        if (String(url).includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
        lists++;
        // Another isolate takes every later slot the moment our first fetch runs.
        if (preclaim) await env.DB.prepare("INSERT INTO vv_refresh_slots(mailbox_id,slot,since) VALUES(?,?,0) ON CONFLICT(mailbox_id) DO UPDATE SET slot=excluded.slot,since=0").bind(box.id, Math.floor(Date.now() / 5000) + 1).run();
        return Response.json({ value: [] });
      });
      const response = await app.request(`https://verify.test/api/v1/mailboxes/${box.id}/code?wait=6`, { headers: { Authorization: `Bearer ${key}` } }, bindings);
      expect((await response.json()).status).toBe('not_found');
      vi.restoreAllMocks();
      return lists;
    };
    const control = await run(false), shared = await run(true);
    expect(control).toBe(4);   // inbox + junk, in each of two poll rounds
    expect(shared).toBe(2);    // only the first round; the second round's slot was taken
  });
});
describe('refresh token 轮换不丢失', () => {
  // Each case mutates the credential row while Microsoft is "answering", which
  // is exactly the window a slow token request opens in production.
  const rotateDuring = (box: Mailbox, during: () => Promise<void>) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    await during();
    return Response.json({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
  });
  it('租约在请求期间自然过期、无人争用：新 refresh token 仍被保存', async () => {
    const box = await graphBox();
    rotateDuring(box, async () => { await env.DB.prepare('UPDATE vv_credentials SET lease_until=? WHERE id=?').bind(Date.now() - 1000, box.credential_id).run(); });
    expect(await microsoftToken(bindings, box.credential_id!, 'graph')).toBe('fresh-access');
    expect((await readCredentials(bindings, box.credential_id!)).refreshToken).toBe('rotated-refresh');
    expect(await env.DB.prepare('SELECT lease_owner FROM vv_credentials WHERE id=?').bind(box.credential_id).first('lease_owner')).toBeNull();
  });
  it('租约被他人接管但对方未轮换：经补救写入保存新 token', async () => {
    const box = await graphBox();
    rotateDuring(box, async () => { await env.DB.prepare("UPDATE vv_credentials SET lease_owner='other',lease_until=? WHERE id=?").bind(Date.now() + 30_000, box.credential_id).run(); });
    expect(await microsoftToken(bindings, box.credential_id!, 'graph')).toBe('fresh-access');
    expect((await readCredentials(bindings, box.credential_id!)).refreshToken).toBe('rotated-refresh');
  });
  it('对方已先轮换出更新的 token：保留对方的，不覆盖；本次仍拿到 access token', async () => {
    const box = await graphBox();
    rotateDuring(box, async () => {
      const theirs = { ...(await readCredentials(bindings, box.credential_id!)), refreshToken: 'their-newer-refresh' };
      await env.DB.prepare('UPDATE vv_credentials SET encrypted=?,version=version+1 WHERE id=?').bind(await encrypt(JSON.stringify(theirs), bindings.MASTER_KEY, `credential:${box.credential_id}`), box.credential_id).run();
    });
    expect(await microsoftToken(bindings, box.credential_id!, 'graph')).toBe('fresh-access');
    expect((await readCredentials(bindings, box.credential_id!)).refreshToken).toBe('their-newer-refresh');
  });
});
describe('Graph 导入和凭据', () => {
  it('token 端点 Retry-After 持久化，后续请求不能绕过', async () => {
    const box = await graphBox();
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }));
    await expect(microsoftToken(bindings, box.credential_id!, 'graph')).rejects.toMatchObject({ code: 'upstream_rate_limited' });
    await expect(microsoftToken(bindings, box.credential_id!, 'graph')).rejects.toMatchObject({ code: 'upstream_rate_limited' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('逐行四字段、CRLF/注释、脱敏且不修改密码内部空格', () => {
    const text = '# comment\r\nowner@example.com---- pass word ----client-id-123----secret-token\r\nbroken\r\n';
    const parsed = parseAccounts(text), preview = previewAccounts(text);
    expect(parsed.accounts[0].password).toBe(' pass word '); expect(parsed.failures[0].line).toBe(3);
    expect(JSON.stringify(preview)).not.toContain('secret-token'); expect(JSON.stringify(preview)).not.toContain('pass word');
    expect(preview.items[0].status).toBe('format_valid');
  });
  it('并发刷新只轮换一次，新 token 加密持久化，按资源隔离', async () => {
    const box = await graphBox();
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      expect(init?.redirect).toBe('manual');
      const scope = String(init?.body);
      return Response.json({ access_token: scope.includes('graph.microsoft') ? 'graph-access' : 'imap-access', refresh_token: 'new-refresh', expires_in: 3600 });
    });
    const tokens = await Promise.all(Array.from({ length: 3 }, () => microsoftToken(bindings, box.credential_id!, 'graph')));
    expect(tokens).toEqual(['graph-access', 'graph-access', 'graph-access']); expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await readCredentials(bindings, box.credential_id!)).refreshToken).toBe('new-refresh');
    expect(await microsoftToken(bindings, box.credential_id!, 'imap')).toBe('imap-access'); expect(fetcher).toHaveBeenCalledTimes(2);
    const stored = await env.DB.prepare('SELECT encrypted,lease_owner FROM vv_credentials WHERE id=?').bind(box.credential_id).first();
    expect(stored.encrypted).not.toContain('new-refresh'); expect(stored.lease_owner).toBeNull();
  });
  it('刷新响应没有新 refresh token 时保留旧值', async () => {
    const box = await graphBox();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ access_token: 'graph-access', expires_in: 3600 }));
    await microsoftToken(bindings, box.credential_id!, 'graph');
    expect((await readCredentials(bindings, box.credential_id!)).refreshToken).toBe('old-refresh-token');
  });
});
describe('Graph 收件时间、分页和失败语义', () => {
  it('401 清除拒绝的缓存令牌并显示失效；下一次请求重新刷新', async () => {
    const box = await graphBox(); let refreshes = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).includes('login.microsoftonline')) { refreshes++; return Response.json({ access_token: `token-${refreshes}`, expires_in: 3600 }); }
      return new Response('{}', { status: 401 });
    });
    await expect(refreshGraph(bindings, box)).rejects.toMatchObject({ code: 'authorization_expired' });
    expect((await readCredentials(bindings, box.credential_id!)).tokens?.graph).toBeUndefined();
    expect((await env.DB.prepare('SELECT auth_status,read_status FROM vv_mailboxes WHERE id=?').bind(box.id).first())).toEqual({ auth_status: 'authorization_expired', read_status: 'authorization_expired' });
    await expect(refreshGraph(bindings, box)).rejects.toMatchObject({ code: 'authorization_expired' });
    expect(refreshes).toBe(2);
  });
  it('MIME 按需保存附件，不改变 received_at/expires_at/提取；重复下载复用原文', async () => {
    const box = await graphBox(), now = Date.now();
    const message = await archive(bindings, box, { upstreamId: 'immutable-id', receivedAt: now - 60000, hasRemoteAttachments: true, parsed: { sender: '', senderAddress: '', subject: 'Original', text: 'code 123456', html: '', headers: [], attachments: [] } });
    const raw = 'Subject: Original\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="x"\r\n\r\n--x\r\nContent-Type: text/plain\r\n\r\ncode 654321\r\n--x\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename="proof.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n--x--';
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('login.microsoftonline') ? Response.json({ access_token: 'token', expires_in: 3600 }) : new Response(raw));
    const saved = await ensureGraphMime(bindings, message);
    expect(saved.raw_key).not.toBeNull(); expect(saved.received_at).toBe(message.received_at); expect(saved.expires_at).toBe(message.expires_at);
    expect(await localCode(bindings, box.id)).toMatchObject({ code: '123456' });
    const objects = await env.DB.prepare("SELECT key FROM vv_objects WHERE message_id=? AND kind='attachment'").bind(message.id).all();
    expect(objects.results).toHaveLength(1); expect(await (await env.BUCKET.get(objects.results[0].key))!.text()).toBe('hello');
    // Same key form as archive.ts, which is what the backup/restore tools accept.
    const keys = (await env.DB.prepare('SELECT key FROM vv_objects WHERE message_id=?').bind(message.id).all<{ key: string }>()).results.map(r => r.key);
    expect(keys.length).toBe(2);
    for (const key of keys) expect(key).toMatch(/^msg_[a-f\d]{64}\/[a-f\d-]{36}\/\d+-(?:raw|body|attachment)$/);
    await ensureGraphMime(bindings, saved); expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[1];
    expect(new URL(String(url)).hostname).toBe('graph.microsoft.com');
    expect(init?.method ?? 'GET').toBe('GET');
  });
  it('inbox+junk 全文、ImmutableId 与 receivedDateTime；历史邮件不返回', async () => {
    const box = await graphBox(), now = Date.now();
    const calls: string[] = [];
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push(String(url));
      if (String(url).includes('login.microsoftonline')) return Response.json({ access_token: 'graph-access', expires_in: 3600 });
      expect(new Headers(init?.headers).get('Prefer')).toContain('IdType="ImmutableId"');
      if (String(url).includes('junkemail')) return Response.json({ value: [] });
      if (String(url).includes('skiptoken')) return Response.json({ value: [{ id: 'fresh', receivedDateTime: new Date(now - 60000).toISOString(), createdDateTime: new Date(now - 999999).toISOString(), subject: 'Code', body: { contentType: 'text', content: 'code 123456' } }] });
      return Response.json({ value: [{ id: 'history', receivedDateTime: new Date(now - 86400000).toISOString(), createdDateTime: new Date(now).toISOString(), subject: 'Code', bodyPreview: 'code 999999', body: { contentType: 'html', content: '<p>code 012345</p>' } }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=2' });
    });
    expect(await refreshGraph(bindings, box)).toEqual({ status: 'ok', archived: 2, pages: 3 });
    expect(await localCode(bindings, box.id, {}, () => now)).toMatchObject({ status: 'ok', code: '123456' });
    expect(calls.some(url => url.includes('junkemail'))).toBe(true);
    expect(calls.every(url => /graph.microsoft.com|login.microsoftonline.com/.test(url))).toBe(true);
    const methods = fetcher.mock.calls.map(([url, init]) => new Request(url, init))
      .filter(req => new URL(req.url).hostname === 'graph.microsoft.com').map(req => req.method);
    expect(methods).toEqual(['GET', 'GET', 'GET']);
    const history = await env.DB.prepare("SELECT received_at FROM vv_messages WHERE upstream_id='history'").first();
    expect(history.received_at).toBe(now - 86400000);
  });
  it.each([403, 429])('A06 Graph %i 明确错误，没有调用其他来源', async status => {
    const box = await graphBox(), calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      calls.push(String(url));
      return String(url).includes('login.microsoftonline') ? Response.json({ access_token: 'graph-access', expires_in: 3600 }) : new Response('{}', { status, headers: { 'Retry-After': '120' } });
    });
    await expect(refreshGraph(bindings, box)).rejects.toMatchObject({ code: status === 403 ? 'permission_denied' : 'upstream_rate_limited' });
    expect(calls).toHaveLength(2);
    if (status === 429) {
      const updated = (await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(box.id).first()) as Mailbox;
      expect(updated.retry_after).toBeGreaterThan(Date.now() + 119_000);
      await expect(refreshGraph(bindings, updated)).rejects.toMatchObject({ code: 'upstream_rate_limited' });
      expect(calls).toHaveLength(2);
    }
  });
  it('恶意 nextLink 不携带 Bearer token 发往第三方', async () => {
    const box = await graphBox();
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('login.microsoftonline') ? Response.json({ access_token: 'token', expires_in: 3600 }) : Response.json({ value: [], '@odata.nextLink': 'https://evil.invalid/steal' }));
    await expect(refreshGraph(bindings, box)).rejects.toMatchObject({ code: 'upstream_invalid_page' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('分页预算耗尽返回 incomplete，不伪装正常未找到', async () => {
    const box = await graphBox();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('login.microsoftonline') ? Response.json({ access_token: 'token', expires_in: 3600 }) : Response.json({ value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=next' }));
    expect(await refreshGraph(bindings, box)).toMatchObject({ status: 'incomplete', pages: 20 });
  });
  it('手动刷新保存 backfill 游标并在遇到已知页后跳到历史位置续拉', async () => {
    const box = await graphBox(), base = Date.parse('2026-10-01T00:00:00Z');
    const mk = (id: string, offsetMs: number) => ({ id, receivedDateTime: new Date(base - offsetMs).toISOString(), subject: id, body: { contentType: 'text', content: 'hi' } });
    // Pre-seed newest item and simulate an unfinished backfill cursor at base - 10h.
    await archive(bindings, box, { upstreamId: 'known-newest', receivedAt: base, parsed: { sender: '', senderAddress: '', subject: 'newest', text: 'hi', html: '', headers: [], attachments: [] } });
    const withCursor = { ...box, config: JSON.stringify({ backfill: { inbox: { graph_before: new Date(base - 36_000_000).toISOString(), complete: false }, junkemail: { complete: true } } }) };
    const seenUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      seenUrls.push(href);
      if (href.includes('junkemail')) return Response.json({ value: [] });
      if (new URL(href).searchParams.get('$filter')?.includes('receivedDateTime le')) return Response.json({ value: [mk('older-history', 40_000_000)] });
      return Response.json({ value: [mk('known-newest', 0)], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=page2' });
    });
    const res = await refreshGraph(bindings, withCursor);
    expect(res).toMatchObject({ status: 'ok', archived: 1 });
    expect(seenUrls.some(u => new URL(u).searchParams.get('$filter')?.includes('receivedDateTime le'))).toBe(true);
    const saved = await env.DB.prepare('SELECT config FROM vv_mailboxes WHERE id=?').bind(box.id).first<{ config: string }>();
    expect(JSON.parse(saved!.config).backfill.inbox.complete).toBe(true);
  });
  it('长轮询跟随方读取 vv_refresh_slots 中已完成的错误或 incomplete 状态', { timeout: 30_000 }, async () => {
    const runFollower = async (target: 'error' | 'incomplete') => {
      const box = await graphBox(`slot-state-${target}-${crypto.randomUUID()}@example.com`), key = `slot-state-${target}-${crypto.randomUUID()}`;
      await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind(key, 'slot', await sha256(key), '["mail:read"]', Date.now()).run();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        if (String(url).includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
        await env.DB.prepare(`INSERT INTO vv_refresh_slots(mailbox_id,slot,since,state,error_code,error_message,error_status,updated_at) VALUES(?,?,0,?,?,?,?,?)
          ON CONFLICT(mailbox_id) DO UPDATE SET slot=excluded.slot,since=0,state=excluded.state,error_code=excluded.error_code,error_message=excluded.error_message,error_status=excluded.error_status,updated_at=excluded.updated_at`)
          .bind(
            box.id, Math.floor(Date.now() / 5000) + 1, target,
            target === 'error' ? 'permission_denied' : null,
            target === 'error' ? 'Graph 未获邮件读取权限' : null,
            target === 'error' ? 502 : null,
            Date.now()
          ).run();
        return Response.json({ value: [] });
      });
      const res = await app.request(`https://verify.test/api/v1/mailboxes/${box.id}/code?wait=6`, { headers: { Authorization: `Bearer ${key}` } }, bindings);
      vi.restoreAllMocks();
      return { status: res.status, body: await res.json() };
    };
    const followerErr = await runFollower('error');
    expect(followerErr.status).toBe(502);
    expect(followerErr.body.error.code).toBe('permission_denied');
    const followerInc = await runFollower('incomplete');
    expect(followerInc.status).toBe(200);
    expect(followerInc.body.status).toBe('incomplete');
  });
  it('首轮 /code?wait=1 仍给予至少 30s 取件预算，不被 wait 参数截断', async () => {
    const box = await graphBox(`budget-${crypto.randomUUID()}@example.com`), key = `budget-${crypto.randomUUID()}`;
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind(key, 'budget', await sha256(key), '["mail:read"]', Date.now()).run();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      await new Promise(r => setTimeout(r, 1200));
      return Response.json({ value: [] });
    });
    const res = await app.request(`https://verify.test/api/v1/mailboxes/${box.id}/code?wait=1`, { headers: { Authorization: `Bearer ${key}` } }, bindings);
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('not_found');
  });
  it('Graph 双水位线：顶部已知页不跳过 /code 空洞，且 Retry-After 钳制在 1 小时上限与空串 60s', async () => {
    const { retryAfter } = await import('../src/sources/http');
    const now = Date.now();
    expect(retryAfter('', now)).toBe(now + 60_000);
    expect(retryAfter('315360000', now)).toBe(now + 3_600_000);

    const box = await graphBox(`hole-${crypto.randomUUID()}@example.com`), base = Date.parse('2026-10-10T00:00:00Z');
    const mk = (id: string, offsetMs: number) => ({ id, receivedDateTime: new Date(base - offsetMs).toISOString(), subject: id, body: { contentType: 'text', content: 'hi' } });
    // Pre-seed newest item (0h) and old synced top (10h); hole lies at 5h.
    await archive(bindings, box, { upstreamId: 'top-known', receivedAt: base, parsed: { sender: '', senderAddress: '', subject: 'top', text: 'hi', html: '', headers: [], attachments: [] } });
    await archive(bindings, box, { upstreamId: 'old-known', receivedAt: base - 36_000_000, parsed: { sender: '', senderAddress: '', subject: 'old', text: 'hi', html: '', headers: [], attachments: [] } });
    const configured = { ...box, config: JSON.stringify({ backfill: { inbox: { graph_synced_top: new Date(base - 36_000_000).toISOString(), complete: true }, junkemail: { complete: true } } }) };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      if (href.includes('junkemail')) return Response.json({ value: [] });
      if (href.includes('page2')) return Response.json({ value: [mk('hole-item', 18_000_000), mk('old-known', 36_000_000)] });
      return Response.json({ value: [mk('top-known', 0)], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=page2' });
    });
    const res = await refreshGraph(bindings, configured);
    expect(res).toMatchObject({ status: 'ok', archived: 1 });
    expect(await env.DB.prepare("SELECT id FROM vv_messages WHERE upstream_id='hole-item'").first()).toBeTruthy();
  });
  it('vv_refresh_slots claim_id 防止窄窗口完成覆盖宽窗口 inflight；抢占者 incomplete 时仍返回本地新鲜有效码', async () => {
    const { claimRefreshSlot, completeRefreshSlot, waitRefreshSlot } = await import('../src/sources/refresh');
    const casBox = await graphBox(`cas-${crypto.randomUUID()}@example.com`);
    const now = 1_700_000_000_000;
    const narrow = await claimRefreshSlot(bindings, casBox.id, now - 10_000, now);
    expect(narrow.claimed).toBe(true);
    const wide = await claimRefreshSlot(bindings, casBox.id, now - 60_000, now + 100);
    expect(wide.claimed).toBe(true);
    expect(wide.claimId).not.toBe(narrow.claimId);
    // Stale narrow completion must NOT overwrite the wider in-flight claim.
    await completeRefreshSlot(bindings, casBox.id, narrow.slot, narrow.claimId, { state: 'ok' });
    const row = await env.DB.prepare('SELECT state FROM vv_refresh_slots WHERE mailbox_id=?').bind(casBox.id).first<{ state: string }>();
    expect(row?.state).toBe('inflight');
    await completeRefreshSlot(bindings, casBox.id, wide.slot, wide.claimId, { state: 'incomplete' });
    const done = await waitRefreshSlot(bindings, casBox.id, wide.slot, Date.now() + 500);
    expect(done?.state).toBe('incomplete');

    // Preemptor /code still returns a fresh valid code even when refresh ends incomplete.
    const box = await graphBox(`inc-code-${crypto.randomUUID()}@example.com`), key = `inc-code-${crypto.randomUUID()}`;
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind(key, 'inc', await sha256(key), '["mail:read"]', Date.now()).run();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      if (href.includes('junkemail')) return Response.json({ value: [] });
      return Response.json({ value: [{ id: 'fresh-inc', receivedDateTime: new Date().toISOString(), subject: 'Code', body: { contentType: 'text', content: 'Your verification code is 642819' } }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=more' });
    });
    // Force incomplete by returning nextLink past 10 pages after archiving the fresh message.
    let inboxCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      if (href.includes('junkemail')) return Response.json({ value: [] });
      inboxCalls++;
      return Response.json({
        value: inboxCalls === 1 ? [{ id: 'fresh-inc', receivedDateTime: new Date().toISOString(), subject: 'Code', body: { contentType: 'text', content: 'Your verification code is 642819' } }] : [],
        '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=p${inboxCalls}`
      });
    });
    const codeRes = await app.request(`https://verify.test/api/v1/mailboxes/${box.id}/code`, { headers: { Authorization: `Bearer ${key}` } }, bindings);
    expect(codeRes.status).toBe(200);
    expect(await codeRes.json()).toMatchObject({ status: 'ok', code: '642819' });
  });
  it('Graph 闭合顶部缺口后不误报 incomplete；/code 第 2 页有效码不因首页全已见而漏检；waitRefreshSlot 忽略更窄窗口', async () => {
    const { claimRefreshSlot, completeRefreshSlot, waitRefreshSlot } = await import('../src/sources/refresh');
    // 1) waitRefreshSlot ignores narrower-window completions.
    const narrowBox = await graphBox(`narrow-${crypto.randomUUID()}@example.com`), now = 1_800_000_000_000;
    const narrow = await claimRefreshSlot(bindings, narrowBox.id, now - 10_000, now);
    await completeRefreshSlot(bindings, narrowBox.id, narrow.slot, narrow.claimId, { state: 'ok' });
    expect(await waitRefreshSlot(bindings, narrowBox.id, narrow.slot, Date.now() + 50, now - 300_000)).toBeNull();

    // 2) Closing top gap when complete:true must converge to ok/ready without false incomplete.
    const box = await graphBox(`gap-close-${crypto.randomUUID()}@example.com`), base = Date.parse('2026-10-10T01:00:00Z');
    const mk = (id: string, offsetMs: number) => ({ id, receivedDateTime: new Date(base - offsetMs).toISOString(), subject: id, body: { contentType: 'text', content: 'hi' } });
    await archive(bindings, box, { upstreamId: 'n1', receivedAt: base, parsed: { sender: '', senderAddress: '', subject: 'n1', text: 'hi', html: '', headers: [], attachments: [] } });
    await archive(bindings, box, { upstreamId: 'm1', receivedAt: base - 10_000, parsed: { sender: '', senderAddress: '', subject: 'm1', text: 'hi', html: '', headers: [], attachments: [] } });
    const configured = { ...box, config: JSON.stringify({ backfill: { inbox: { graph_synced_top: new Date(base - 10_000).toISOString(), graph_gap_top: new Date(base).toISOString(), graph_gap_before: new Date(base - 2_000).toISOString(), complete: true }, junkemail: { complete: true } } }) };
    let inboxPage = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      if (href.includes('junkemail')) return Response.json({ value: [] });
      inboxPage++;
      if (inboxPage === 1) return Response.json({ value: [mk('n1', 0)], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=p2' });
      if (inboxPage === 2) return Response.json({ value: [mk('n2', 5_000), mk('m1', 10_000)], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=p3' });
      return Response.json({ value: [mk('m1', 10_000)], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=p4' });
    });
    const closed = await refreshGraph(bindings, configured);
    expect(closed).toMatchObject({ status: 'ok', archived: 1 });
    expect(inboxPage).toBe(2);

    // 3) /code (since !== undefined) follows nextLink even when page 1 has pageNew === 0.
    vi.restoreAllMocks();
    const pBox = await graphBox(`p2-code-${crypto.randomUUID()}@example.com`), recent = Date.now() - 10_000;
    await archive(bindings, pBox, { upstreamId: 'seen-p1', receivedAt: recent, parsed: { sender: '', senderAddress: '', subject: 'p1', text: 'hi', html: '', headers: [], attachments: [] } });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      if (href.includes('junkemail')) return Response.json({ value: [] });
      if (href.includes('skiptoken=p2')) return Response.json({ value: [{ id: 'fresh-p2', receivedDateTime: new Date(recent - 1000).toISOString(), subject: 'Code', body: { contentType: 'text', content: 'Your verification code is 731942' } }] });
      return Response.json({ value: [{ id: 'seen-p1', receivedDateTime: new Date(recent).toISOString(), subject: 'p1', body: { contentType: 'text', content: 'hi' } }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=p2' });
    });
    const probe = await refreshGraph(bindings, pBox, recent - 60_000);
    expect(probe).toMatchObject({ status: 'ok', archived: 1 });
    expect(await env.DB.prepare("SELECT id FROM vv_messages WHERE upstream_id='fresh-p2'").first()).toBeTruthy();
  });
  it('mergeGraphCursor 不对互不相交区间做凸包；graph_next_link 续页与尾部乱序新信不漏抓；invalid_grant 同步三态错误码', async () => {
    // 1) Disjoint synced intervals keep lower primary and fold upper interval into gap (never complete: true over the hole).
    const t = (m: number) => new Date(Date.parse('2026-10-10T00:00:00Z') + m * 60_000).toISOString();
    const merged = mergeGraphCursor(
      { graph_synced_top: t(10), graph_before: t(0), complete: true },
      { graph_synced_top: t(40), graph_before: t(30), complete: false }
    );
    expect(merged.graph_synced_top).toBe(t(10));
    expect(merged.graph_gap_top).toBe(t(40));
    expect(merged.graph_gap_before).toBe(t(30));

    // 2) Saved graph_next_link is preserved on budget exit instead of regressing to $filter=le.
    const nextBox = await graphBox(`nextlink-${crypto.randomUUID()}@example.com`);
    const base = Date.parse('2026-10-10T01:00:00Z');
    const savedLink = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=saved-p2';
    const nextCfg = { ...nextBox, config: JSON.stringify({ backfill: { inbox: { graph_synced_top: new Date(base).toISOString(), graph_before: new Date(base - 10_000).toISOString(), graph_next_link: savedLink, complete: false }, junkemail: { complete: true } } }) };
    await archive(bindings, nextBox, { upstreamId: 'nl-seen', receivedAt: base, parsed: { sender: '', senderAddress: '', subject: 's', text: 'hi', html: '', headers: [], attachments: [] } });
    let seenSaved = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      if (href.includes('junkemail')) return Response.json({ value: [] });
      if (href === savedLink) {
        seenSaved = true;
        return Response.json({ value: [{ id: 'nl-seen-2', receivedDateTime: new Date(base - 10_000).toISOString(), subject: 's2', body: { contentType: 'text', content: 'hi' } }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=saved-p3' });
      }
      if (href.includes('saved-p')) {
        return Response.json({ value: [], '@odata.nextLink': href.replace(/saved-p\d+/, 'saved-p' + (Number(href.match(/saved-p(\d+)/)![1]) + 1)) });
      }
      return Response.json({ value: [{ id: 'nl-seen', receivedDateTime: new Date(base).toISOString(), subject: 's', body: { contentType: 'text', content: 'hi' } }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=top-p2' });
    });
    const nextRes = await refreshGraph(bindings, nextCfg);
    expect(seenSaved).toBe(true);
    expect(nextRes.status).toBe('incomplete');
    const savedCfg = JSON.parse((await env.DB.prepare('SELECT config FROM vv_mailboxes WHERE id=?').bind(nextBox.id).first<{ config: string }>())!.config);
    expect(savedCfg.backfill.inbox.graph_next_link).toContain('saved-p');

    // 3) Out-of-order new message appearing AFTER an already-seen message on a complete mailbox must NOT be skipped early.
    vi.restoreAllMocks();
    const oooBox = await graphBox(`ooo-${crypto.randomUUID()}@example.com`);
    const oooCfg = { ...oooBox, config: JSON.stringify({ backfill: { inbox: { graph_synced_top: new Date(base).toISOString(), complete: true }, junkemail: { complete: true } } }) };
    await archive(bindings, oooBox, { upstreamId: 'ooo-seen', receivedAt: base, parsed: { sender: '', senderAddress: '', subject: 'seen', text: 'hi', html: '', headers: [], attachments: [] } });
    let oooPage = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      if (href.includes('junkemail')) return Response.json({ value: [] });
      oooPage++;
      if (oooPage === 1) {
        return Response.json({
          value: [
            { id: 'ooo-seen', receivedDateTime: new Date(base).toISOString(), subject: 'seen', body: { contentType: 'text', content: 'hi' } },
            { id: 'ooo-new', receivedDateTime: new Date(base - 1000).toISOString(), subject: 'new', body: { contentType: 'text', content: 'late' } }
          ],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=ooo-p2'
        });
      }
      return Response.json({ value: [] });
    });
    const oooRes = await refreshGraph(bindings, oooCfg);
    expect(oooRes.archived).toBe(1);
    expect(await env.DB.prepare("SELECT id FROM vv_messages WHERE upstream_id='ooo-new'").first()).toBeTruthy();

    // 4) OAuth invalid_grant updates status, auth_status, and read_status all to authorization_expired.
    vi.restoreAllMocks();
    const expBox = await graphBox(`exp-${crypto.randomUUID()}@example.com`);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(refreshGraph(bindings, expBox)).rejects.toMatchObject({ code: 'authorization_expired' });
    const expRow = await env.DB.prepare('SELECT status,auth_status,read_status FROM vv_mailboxes WHERE id=?').bind(expBox.id).first<{ status: string; auth_status: string; read_status: string }>();
    expect(expRow).toEqual({ status: 'authorization_expired', auth_status: 'authorization_expired', read_status: 'authorization_expired' });
  });
  it('mergeGraphCursor 对缺下界未完成上段保留 gap；0 封已检退出不写 graph_synced_top；overwrite 并发删邮箱不留孤儿凭据', async () => {
    const t = (m: number) => new Date(Date.parse('2026-10-10T00:00:00Z') + m * 60_000).toISOString();
    const disjoint = mergeGraphCursor(
      { graph_synced_top: t(10), complete: true },
      { graph_synced_top: t(40), complete: false }
    );
    expect(disjoint.graph_synced_top).toBe(t(10));
    expect(disjoint.graph_gap_top).toBe(t(40));
    expect(disjoint.graph_gap_before).toBe(t(40));

    const zeroBox = await graphBox(`zero-${crypto.randomUUID()}@example.com`);
    const dl = Date.now() + 5000;
    const origNow = Date.now;
    let dateSpy: ReturnType<typeof vi.spyOn> | undefined;
    const expireOnCheckDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('SELECT upstream_id,id,mailbox_folder,deleted_at FROM vv_messages') && !dateSpy) {
              dateSpy = vi.spyOn(Date, 'now').mockReturnValue(dl + 1);
            }
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url);
      if (href.includes('login.microsoftonline')) return Response.json({ access_token: 'token', expires_in: 3600 });
      return Response.json({ value: [{ id: 'z1', receivedDateTime: t(50), subject: 's', body: { contentType: 'text', content: 'hi' } }] });
    });
    let zeroRes;
    try {
      zeroRes = await refreshGraph({ ...bindings, DB: expireOnCheckDb }, zeroBox, undefined, dl);
    } finally {
      dateSpy?.mockRestore();
      expect(Date.now).toBe(origNow);
    }
    expect(zeroRes.status).toBe('incomplete');
    const zeroCfg = JSON.parse((await env.DB.prepare('SELECT config FROM vv_mailboxes WHERE id=?').bind(zeroBox.id).first<{ config: string }>())!.config || '{}');
    expect(zeroCfg.backfill?.inbox?.graph_synced_top).toBeUndefined();

    // Concurrent delete before overwrite flushBatch must report not_found and insert zero orphan vv_credentials rows.
    const impBox = await graphBox(`race-imp-${crypto.randomUUID()}@example.com`);
    const token = `imp-race-${crypto.randomUUID()}`;
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind(token, 'imp', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    let deletedOnce = false;
    const racingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            if (!deletedOnce) {
              deletedOnce = true;
              await target.batch([
                target.prepare('UPDATE vv_mailboxes SET deleted_at=?,credential_id=NULL WHERE id=?').bind(Date.now(), impBox.id),
                target.prepare('DELETE FROM vv_credentials WHERE id=?').bind(impBox.credential_id)
              ]);
            }
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
    const impRes = await app.request('https://verify.test/api/v1/outlook/import', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `${impBox.address}----synthetic-password----client-id-123----synthetic-token`, confirm: true, duplicates: 'overwrite' })
    }, { ...bindings, DB: racingDb });
    expect(impRes.status).toBe(200);
    const impBody = await impRes.json();
    expect(impBody.items[0]).toMatchObject({ status: 'error', error: 'not_found' });
    expect(await env.DB.prepare('SELECT id FROM vv_credentials WHERE id=?').bind(impBox.credential_id).first()).toBeNull();
  });
  it('第八轮回归：credential_id 为空覆盖导入、窄窗口 /code 保留 incomplete 状态、软删邮箱拒写并清理 refresh slot', async () => {
    // 1) Overwriting a live mailbox whose credential_id is NULL must succeed without FK violation.
    const orphanBoxId = `mb_orphan_${crypto.randomUUID()}`;
    const orphanAddr = `orphan-${crypto.randomUUID()}@example.com`;
    await env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,credential_id,status,created_at) VALUES(?,'outlook_graph',?,?,NULL,'unverified',?)")
      .bind(orphanBoxId, orphanAddr, orphanAddr, Date.now()).run();
    const token = `r8-key-${crypto.randomUUID()}`;
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind(token, 'r8', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const owRes = await app.request('https://verify.test/api/v1/outlook/import', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `${orphanAddr}----synthetic-password----client-id-123----synthetic-token`, confirm: true, duplicates: 'overwrite' })
    }, bindings);
    expect(owRes.status).toBe(200);
    expect((await owRes.json()).items[0]).toMatchObject({ status: 'overwritten', mailbox_id: orphanBoxId });
    const fixedBox = await env.DB.prepare('SELECT credential_id FROM vv_mailboxes WHERE id=?').bind(orphanBoxId).first<{ credential_id: string | null }>();
    expect(fixedBox?.credential_id).toBeTruthy();

    // 2) Narrow-window /code (since !== undefined) finishing in 1 page must NOT clear DB incomplete status.
    const incBox = await graphBox(`inc-${crypto.randomUUID()}@example.com`);
    const incCfg = JSON.stringify({ backfill: { inbox: { complete: false, graph_synced_top: '2026-12-25T00:00:00.000Z' }, junkemail: { complete: true } } });
    await env.DB.prepare("UPDATE vv_mailboxes SET status='incomplete',read_status='incomplete',config=? WHERE id=?").bind(incCfg, incBox.id).run();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
      return new Response(JSON.stringify({ value: [] }));
    }));
    const codeRes = await app.request(`https://verify.test/api/v1/mailboxes/${incBox.id}/code`, {
      headers: { Authorization: `Bearer ${token}` }
    }, bindings);
    expect(codeRes.status).toBe(200);
    const incAfter = await env.DB.prepare('SELECT status,read_status FROM vv_mailboxes WHERE id=?').bind(incBox.id).first<{ status: string; read_status: string }>();
    expect(incAfter).toEqual({ status: 'incomplete', read_status: 'incomplete' });

    // 3) Soft-deleted mailbox refuses claimRefreshSlot, and cleanup() deletes any stray refresh slot on soft-deleted rows.
    const delBox = await graphBox(`del-slot-${crypto.randomUUID()}@example.com`);
    await env.DB.prepare('UPDATE vv_mailboxes SET deleted_at=? WHERE id=?').bind(Date.now(), delBox.id).run();
    const deniedClaim = await claimRefreshSlot(bindings, delBox.id, Date.now() - 300_000);
    expect(deniedClaim.claimed).toBe(false);
    expect(await env.DB.prepare('SELECT mailbox_id FROM vv_refresh_slots WHERE mailbox_id=?').bind(delBox.id).first()).toBeNull();
    await env.DB.prepare("INSERT INTO vv_refresh_slots(mailbox_id,slot,since,claim_id,state,updated_at) VALUES(?,1,0,'stray','ok',?)").bind(delBox.id, Date.now()).run();
    await cleanup(bindings);
    expect(await env.DB.prepare('SELECT mailbox_id FROM vv_refresh_slots WHERE mailbox_id=?').bind(delBox.id).first()).toBeNull();
  });
});
