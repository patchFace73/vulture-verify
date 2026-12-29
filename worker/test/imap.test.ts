import { env } from 'cloudflare:workers';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ImapClient, internalDate, parseImap, type ImapSocket } from '../src/sources/imap-client';
import { refreshImap, mergeImapCursor } from '../src/sources/imap';
import { encrypt, sha256 } from '../src/auth/crypto';
import { localCode } from '../src/mail/query';
import { app } from '../src/worker';
import type { Env, Mailbox } from '../src/types';
const bindings = env as unknown as Env, encode = (v: string) => new TextEncoder().encode(v);
afterEach(() => vi.restoreAllMocks());
function server(options: { empty?: boolean; authFail?: boolean; noIr?: boolean; disconnect?: string; hang?: string; date?: string; validity?: number; literalTooLarge?: boolean; raw?: string } = {}) {
  let controller: ReadableStreamDefaultController<Uint8Array>, closed = false, authTag = '', folder = '', awaiting = false;
  const commands: string[] = [];
  const emit = (value: string | Uint8Array) => {
    const bytes = typeof value === 'string' ? encode(value) : value;
    // Deliberately split CRLF, UTF-8 and literal payload at arbitrary boundaries.
    for (let pos = 0; pos < bytes.length; pos += 7) controller.enqueue(bytes.slice(pos, pos + 7));
  };
  const socket: ImapSocket = {
    readable: new ReadableStream({ start(c) { controller = c; emit('* OK Outlook fixture\r\n'); }, cancel() { closed = true; } }),
    writable: new WritableStream({ write(bytes) {
      const line = new TextDecoder().decode(bytes).slice(0, -2); commands.push(line);
      if (awaiting) { awaiting = false; emit(`${authTag} ${options.authFail ? 'NO authentication failed' : 'OK authenticated'}\r\n`); return; }
      const split = line.indexOf(' '), tag = line.slice(0, split), command = line.slice(split + 1);
      if (options.disconnect && command.startsWith(options.disconnect)) { controller.close(); closed = true; return; }
      if (options.hang && command.startsWith(options.hang)) return;
      if (command === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2${options.noIr ? '' : ' SASL-IR'}\r\n${tag} OK capabilities\r\n`);
      else if (command.startsWith('AUTHENTICATE')) {
        authTag = tag;
        if (options.authFail || options.noIr) { awaiting = true; emit('+ challenge\r\n'); }
        else emit(`${tag} OK authenticated\r\n`);
      } else if (command.startsWith('LIST')) emit(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\Junk) "/" {11}\r\nJunk E-mail\r\n${tag} OK list\r\n`);
      else if (command.startsWith('EXAMINE')) { folder = command; emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY ${options.validity || 7}] UIDs valid\r\n${tag} OK [READ-ONLY] examined\r\n`); }
      else if (command.startsWith('UID SEARCH')) emit(`* SEARCH${options.empty || !folder.includes('INBOX') ? '' : ' 42'}\r\n${tag} OK search\r\n`);
      else if (command.startsWith('UID FETCH')) {
        const raw = encode(options.raw || 'Date: Wed, 01 Jan 2020 00:00:00 +0000\r\nSubject: Code\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n验证码 012345\r\nV99 OK fake tag (test)');
        emit(`* 1 FETCH (INTERNALDATE "${options.date || '12-Oct-2026 12:00:00 +0900'}" UID 42 BODY[] {${options.literalTooLarge ? 999999999 : raw.length}}\r\n`);
        if (!options.literalTooLarge) { emit(raw); emit(`)\r\n${tag} OK fetched\r\n`); }
      } else if (command === 'LOGOUT') emit(`* BYE logout\r\n${tag} OK logout\r\n`);
      else throw new Error('unexpected fixture command');
    } }),
    opened: Promise.resolve({}), closed: Promise.resolve(), async close() { if (!closed) { closed = true; controller.close(); } }
  };
  return { socket, commands, isClosed: () => closed };
}
async function box() {
  const id = crypto.randomUUID(), cid = crypto.randomUUID();
  const credentials = { email: 'owner@example.com', password: 'synthetic-password', clientId: 'client-id-123', refreshToken: 'synthetic-refresh' };
  await env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)').bind(cid, await encrypt(JSON.stringify(credentials), bindings.MASTER_KEY, `credential:${cid}`), Date.now()).run();
  await env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,credential_id,created_at) VALUES(?,'imap',?,?,?,?)").bind(id, credentials.email, credentials.email, cid, Date.now()).run();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toContain('login.microsoftonline.com'); expect(String(init?.body)).toContain('IMAP.AccessAsUser.All');
    return Response.json({ access_token: 'imap-token', expires_in: 3600 });
  });
  return (await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(id).first()) as Mailbox;
}
describe('IMAP 字节协议', () => {
  it.each([false, true])('分片 literal、服务器垃圾箱、只读正文、SASL-IR=%s', async noIr => {
    const fixture = server({ noIr }), client = new ImapClient(fixture.socket, Date.now() + 5000);
    try {
      await client.greet(); await client.authenticate('owner@example.com', 'imap-token');
      expect(await client.folders()).toEqual([{ name: 'INBOX', label: 'inbox' }, { name: 'Junk E-mail', label: 'junkemail' }]);
      expect(await client.examine('INBOX')).toBe(7); expect(await client.search()).toEqual([42]);
      const mail = await client.fetch(42);
      expect(mail?.receivedAt).toBe(Date.parse('2026-10-12T03:00:00Z'));
      expect(new TextDecoder().decode(mail!.raw)).toContain('验证码 012345\r\nV99 OK fake tag (test)');
      await client.command('LOGOUT');
    } finally { await client.close(); }
    expect(fixture.isClosed()).toBe(true);
    expect(fixture.commands.some(v => v.includes('BODY.PEEK[]'))).toBe(true);
    expect(fixture.commands.some(v => /\b(STORE|MOVE|DELETE|SELECT)\b/.test(v))).toBe(false);
  });
  it('INTERNALDATE 校验日历和时区，不接受滚动日期；解析深度受限', () => {
    expect(internalDate(' 1-Jan-2026 00:00:00 -0530')).toBe(Date.parse('2026-01-01T05:30:00Z'));
    expect(() => internalDate('31-Feb-2026 00:00:00 +0000')).toThrow();
    expect(() => internalDate('12-Oct-2026 00:00:00 +9900')).toThrow();
    expect(() => parseImap(['('.repeat(30) + ')'.repeat(30)])).toThrow();
  });
});
describe('A07 IMAP 独立归档及生命周期', () => {
  it('空箱正常结束，连接测试不读取邮件，均释放连接', async () => {
    const mailbox = await box(), empty = server({ empty: true });
    expect(await refreshImap(bindings, mailbox, undefined, Date.now() + 5000, () => empty.socket)).toMatchObject({ status: 'ok', archived: 0, folders: 2 });
    expect(empty.isClosed()).toBe(true);
    const probe = server();
    expect(await refreshImap(bindings, mailbox, undefined, Date.now() + 5000, () => probe.socket, true)).toMatchObject({ verification: 'tls_xoauth2_folders', archived: 0 });
    expect(probe.commands.some(v => v.includes('UID FETCH'))).toBe(false); expect(probe.isClosed()).toBe(true);
  });
  it.each(['authorization', 'disconnect', 'timeout', 'oversize'])('故障 %s 有界返回且关闭，不调用 Graph', async kind => {
    const mailbox = await box();
    const fixture = server({ authFail: kind === 'authorization', disconnect: kind === 'disconnect' ? 'UID SEARCH' : undefined, hang: kind === 'timeout' ? 'UID SEARCH' : undefined, literalTooLarge: kind === 'oversize' });
    await expect(refreshImap(bindings, mailbox, undefined, Date.now() + (kind === 'timeout' ? 100 : 5000), () => fixture.socket)).rejects.toMatchObject({ code: ({ authorization: 'imap_authorization', disconnect: 'imap_disconnected', timeout: 'upstream_timeout', oversize: 'imap_message_too_large' })[kind] });
    expect(fixture.isClosed()).toBe(true);
    if (kind === 'authorization') expect(fixture.commands.at(-1)).toBe('');
  });
  it('INTERNALDATE 保留原时间、重复 UID 不重取；UIDVALIDITY 改变是新身份', async () => {
    const mailbox = await box(), initial = server();
    await refreshImap(bindings, mailbox, undefined, Date.now() + 5000, () => initial.socket);
    const first = await env.DB.prepare('SELECT received_at,expires_at,upstream_id,raw_key FROM vv_messages').first();
    expect(first.received_at).toBe(Date.parse('2026-10-12T03:00:00Z')); expect(first.upstream_id).toBe('["INBOX",7,42]');
    expect(await localCode(bindings, mailbox.id, {}, () => Date.parse('2026-10-12T03:06:00Z'))).toMatchObject({ status: 'not_found' });
    expect(await env.BUCKET.get(first.raw_key)).toBeTruthy();
    const again = server(); await refreshImap(bindings, mailbox, undefined, Date.now() + 5000, () => again.socket);
    expect(again.commands.some(c => c.includes('UID FETCH'))).toBe(false);
    expect(await env.DB.prepare('SELECT received_at,expires_at,upstream_id,raw_key FROM vv_messages').first()).toEqual(first);
    const changed = server({ validity: 8 }); await refreshImap(bindings, mailbox, undefined, Date.now() + 5000, () => changed.socket);
    expect((await env.DB.prepare('SELECT id FROM vv_messages').all()).results).toHaveLength(2);
  });
  it('新鲜度窗口按 INTERNALDATE 过滤，不使用正文 Date；归档 < since 邮件避免重复下载风暴', async () => {
    const mailbox = await box(), fixture = server();
    const since = Date.parse('2026-10-12T03:02:00Z');
    expect(await refreshImap(bindings, mailbox, since, Date.now() + 5000, () => fixture.socket)).toMatchObject({ archived: 1 });
    expect(fixture.commands.some(c => c.includes('UID SEARCH SINCE 11-Oct-2026'))).toBe(true);
    expect(await localCode(bindings, mailbox.id, { since }, () => Date.parse('2026-10-12T03:03:00Z'))).toMatchObject({ status: 'not_found' });
    const again = server();
    expect(await refreshImap(bindings, mailbox, since, Date.now() + 5000, () => again.socket)).toMatchObject({ archived: 0, fetched: 0 });
    expect(again.commands.some(c => c.includes('UID FETCH'))).toBe(false);
  });
  it('IMAP 兼容分片 FETCH 与引号空正文 BODY[] ""', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>, closed = false;
    const emit = (value: string) => controller.enqueue(encode(value));
    const socket: ImapSocket = {
      readable: new ReadableStream({ start(c) { controller = c; emit('* OK Outlook\r\n'); }, cancel() { closed = true; } }),
      writable: new WritableStream({ write(bytes) {
        const line = new TextDecoder().decode(bytes).slice(0, -2);
        const split = line.indexOf(' '), tag = line.slice(0, split), cmd = line.slice(split + 1);
        if (cmd === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('AUTHENTICATE')) emit(`${tag} OK\r\n`);
        else if (cmd.startsWith('LIST')) emit(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('EXAMINE')) emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 9] valid\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('UID SEARCH')) emit(`* SEARCH 77\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('UID FETCH')) {
          // Split FETCH across two untagged lines and return quoted empty body.
          emit(`* 1 FETCH (UID 77 INTERNALDATE "12-Oct-2026 12:00:00 +0900")\r\n* 1 FETCH (UID 77 BODY[] "")\r\n${tag} OK\r\n`);
        } else if (cmd === 'LOGOUT') emit(`${tag} OK\r\n`);
      } }),
      opened: Promise.resolve({}), closed: Promise.resolve(), async close() { if (!closed) { closed = true; controller.close(); } }
    };
    const client = new ImapClient(socket, Date.now() + 5000);
    try {
      await client.greet(); await client.authenticate('owner@example.com', 'tok');
      expect(await client.examine('INBOX')).toBe(9);
      const fetched = await client.fetch(77);
      expect(fetched?.receivedAt).toBe(Date.parse('2026-10-12T03:00:00Z'));
      expect(fetched?.raw.byteLength).toBe(0);
    } finally { await client.close(); }
  });
  it('A08 同地址独立导入、凭据和列表；歧义查询不选任一来源', async () => {
    const token = 'vv_fixture_imap';
    await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,created_at) VALUES(?,?,?,?,?)').bind('imap-key', 'IMAP', await sha256(token), '["mail:read","mail:manage"]', Date.now()).run();
    const req = (path: string, body?: unknown) => app.request(`https://verify.test/api/v1${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, bindings);
    const text = 'owner@example.com----synthetic-password----client-id-123----synthetic-token';
    for (const source of ['imap', 'outlook']) {
      const preview = await req(`/${source}/import`, { text }); expect(await preview.text()).not.toContain('synthetic-token');
      expect((await req(`/${source}/import`, { text, confirm: true })).status).toBe(200);
      expect((await (await req(`/${source}/accounts`)).json()).items).toHaveLength(1);
    }
    const rows = (await env.DB.prepare('SELECT source,credential_id FROM vv_mailboxes').all()).results;
    expect(rows).toHaveLength(2); expect(rows[0].credential_id).not.toBe(rows[1].credential_id);
    expect((await req('/code?address=owner%40example.com')).status).toBe(409);
    await env.DB.prepare("UPDATE vv_api_keys SET mailbox_ids='[]' WHERE id='imap-key'").run();
    expect((await (await req('/imap/accounts')).json()).items).toHaveLength(0);
    expect((await req('/imap/import', { text, confirm: true })).status).toBe(403);
  });
  it('IMAP BODY[] NIL 返回 null 不误归档 "NIL"；双水位线防 /code 顶部空洞漏信与触顶跳信', async () => {
    // 1) BODY[] NIL must return null.
    let c1!: ReadableStreamDefaultController<Uint8Array>, closed1 = false;
    const emit1 = (v: string) => c1.enqueue(encode(v));
    const nilSock: ImapSocket = {
      readable: new ReadableStream({ start(c) { c1 = c; emit1('* OK Outlook\r\n'); }, cancel() { closed1 = true; } }),
      writable: new WritableStream({ write(bytes) {
        const line = new TextDecoder().decode(bytes).slice(0, -2);
        const [tag, ...rest] = line.split(' '), cmd = rest.join(' ');
        if (cmd === 'CAPABILITY') emit1(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('AUTHENTICATE')) emit1(`${tag} OK\r\n`);
        else if (cmd.startsWith('UID FETCH')) emit1(`* 1 FETCH (UID 88 INTERNALDATE "12-Oct-2026 12:00:00 +0900" BODY[] NIL)\r\n${tag} OK\r\n`);
        else if (cmd === 'LOGOUT') emit1(`${tag} OK\r\n`);
      } }),
      opened: Promise.resolve({}), closed: Promise.resolve(), async close() { if (!closed1) { closed1 = true; c1.close(); } }
    };
    const nilClient = new ImapClient(nilSock, Date.now() + 5000);
    try {
      await nilClient.greet(); await nilClient.authenticate('owner@example.com', 'tok');
      expect(await nilClient.fetch(88)).toBeNull();
    } finally { await nilClient.close(); }

    // 2) Dual-watermark: after /code archives top 100 UIDs leaving UIDs 101..110 unarchived, manual refresh must still fetch UIDs 101..110.
    const mailbox = await box();
    const allUids = Array.from({ length: 120 }, (_, i) => 120 - i); // 120..1
    // Pre-seed synced top at UID 10 (already completed older history 10..1).
    const seededUids = allUids.filter(u => u >= 21 || u <= 10); // Hole: 20..11 (10 messages!)
    const seedStmts = seededUids.map(u => env.DB.prepare(
      "INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,parse_status,created_at) VALUES(?,?,?,'imap','','','s','',1700000000000,300,1700000300000,'ok',1700000000000)"
    ).bind(`imap-seed-${u}`, mailbox.id, JSON.stringify(['INBOX', 7, u])));
    for (let i = 0; i < seedStmts.length; i += 60) await env.DB.batch(seedStmts.slice(i, i + 60));
    const configured = { ...mailbox, config: JSON.stringify({ backfill: { inbox: { imap_validity: 7, imap_synced_top_uid: 10, complete: true } } }) };
    const fetchedUids: number[] = [];
    let c2!: ReadableStreamDefaultController<Uint8Array>, closed2 = false, currentFolder = 'INBOX';
    const emit2 = (v: string) => c2.enqueue(encode(v));
    const holeSock: ImapSocket = {
      readable: new ReadableStream({ start(c) { c2 = c; emit2('* OK Outlook\r\n'); }, cancel() { closed2 = true; } }),
      writable: new WritableStream({ write(bytes) {
        const line = new TextDecoder().decode(bytes).slice(0, -2);
        const [tag, ...rest] = line.split(' '), cmd = rest.join(' ');
        if (cmd === 'CAPABILITY') emit2(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('AUTHENTICATE')) emit2(`${tag} OK\r\n`);
        else if (cmd.startsWith('LIST')) emit2(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\Junk) "/" "Junk"\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('EXAMINE')) {
          currentFolder = cmd.includes('"Junk"') ? 'Junk' : 'INBOX';
          emit2(`* ${currentFolder === 'INBOX' ? 120 : 0} EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n${tag} OK\r\n`);
        } else if (cmd.startsWith('UID SEARCH')) emit2(`* SEARCH${currentFolder === 'INBOX' ? ' ' + allUids.join(' ') : ''}\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('UID FETCH')) {
          const id = Number(cmd.split(' ')[2]);
          fetchedUids.push(id);
          const body = `From: a@example.com\r\nSubject: m${id}\r\n\r\nhi ${id}`;
          emit2(`* 1 FETCH (UID ${id} INTERNALDATE "12-Oct-2026 12:00:00 +0900" BODY[] {${body.length}}\r\n${body})\r\n${tag} OK\r\n`);
        } else if (cmd === 'LOGOUT') emit2(`${tag} OK\r\n`);
      } }),
      opened: Promise.resolve({}), closed: Promise.resolve(), async close() { if (!closed2) { closed2 = true; c2.close(); } }
    };
    const res = await refreshImap(bindings, configured, undefined, Date.now() + 10_000, () => holeSock);
    expect(res.archived).toBe(10);
    expect(fetchedUids.sort((a, b) => a - b)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });
  it('mergeImapCursor 不对互不相交 UID 做凸包；LOGOUT 临近超时不丢游标；bridgedTop 清理 gap；testOnly 保留 read_status；parseImap 不计空白', async () => {
    // 1) Disjoint UID intervals keep gap instead of collapsing to complete:true.
    const merged = mergeImapCursor(
      { imap_folder: 'INBOX', imap_validity: 7, imap_synced_top_uid: 100, imap_max_uid: 1, complete: true },
      { imap_folder: 'INBOX', imap_validity: 7, imap_synced_top_uid: 200, imap_max_uid: 150, complete: false }
    );
    expect(merged.imap_synced_top_uid).toBe(100);
    expect(merged.imap_gap_top_uid).toBe(200);
    expect(merged.imap_gap_uid).toBe(150);

    // 2) parseImap ignores whitespace in token budget (over old 250k cap).
    const parsedWs = parseImap([`* SEARCH${' '.repeat(260_000)}42\r\n`]);
    expect(parsedWs).toEqual(['*', 'SEARCH', '42']);

    // 3) LOGOUT hang near deadline does not throw 504 or lose cursor; testOnly preserves read_status='ready'; bridgedTop clears gap.
    const mailbox = await box();
    await env.DB.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,parse_status,created_at) VALUES(?,?,?,'imap','','','s','',1700000000000,300,1700000300000,'ok',1700000000000)")
      .bind(`imap-gap-seen-${crypto.randomUUID()}`, mailbox.id, JSON.stringify(['INBOX', 7, 10])).run();
    const configured = { ...mailbox, config: JSON.stringify({ backfill: { inbox: { imap_folder: 'INBOX', imap_validity: 7, imap_synced_top_uid: 10, imap_gap_top_uid: 20, imap_gap_uid: 15, complete: true }, junk: { imap_folder: 'Junk', imap_validity: 7, complete: true } } }) };
    let logoutCalled = false;
    const sock = () => {
      let c!: ReadableStreamDefaultController<Uint8Array>, closed = false, cur = 'INBOX';
      const emit = (v: string) => c.enqueue(encode(v));
      return {
        readable: new ReadableStream({ start(ctrl) { c = ctrl; emit('* OK Outlook\r\n'); }, cancel() { closed = true; } }),
        writable: new WritableStream({ write(bytes) {
          const line = new TextDecoder().decode(bytes).slice(0, -2);
          const [tag, ...rest] = line.split(' '), cmd = rest.join(' ');
          if (cmd === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK\r\n`);
          else if (cmd.startsWith('AUTHENTICATE')) emit(`${tag} OK\r\n`);
          else if (cmd.startsWith('LIST')) emit(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\Junk) "/" "Junk"\r\n${tag} OK\r\n`);
          else if (cmd.startsWith('EXAMINE')) { cur = cmd.includes('"Junk"') ? 'Junk' : 'INBOX'; emit(`* ${cur === 'INBOX' ? 1 : 0} EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n${tag} OK\r\n`); }
          else if (cmd.startsWith('UID SEARCH')) emit(`* SEARCH${cur === 'INBOX' ? ' 10' : ''}\r\n${tag} OK\r\n`);
          else if (cmd === 'LOGOUT') { logoutCalled = true; /* intentionally hang to ensure skipped/tolerated */ }
        } }),
        opened: Promise.resolve({}), closed: Promise.resolve(), async close() { if (!closed) { closed = true; c.close(); } }
      } as ImapSocket;
    };
    const res = await refreshImap(bindings, configured, undefined, Date.now() + 400, sock);
    expect(res.status).toBe('ok');
    expect(logoutCalled).toBe(false);
    const updated = await env.DB.prepare('SELECT status,read_status,config FROM vv_mailboxes WHERE id=?').bind(mailbox.id).first<{ status: string; read_status: string; config: string }>();
    expect(updated?.status).toBe('ready');
    expect(updated?.read_status).toBe('ready');
    const savedBackfill = JSON.parse(updated!.config).backfill.inbox;
    expect(savedBackfill.imap_gap_uid).toBeUndefined();
    expect(savedBackfill.imap_gap_top_uid).toBeUndefined();

    const verified = await refreshImap(bindings, { ...mailbox, status: 'ready', read_status: 'ready' }, undefined, Date.now() + 5000, () => server().socket, true);
    expect(verified.status).toBe('ok');
    const afterTest = await env.DB.prepare('SELECT status,read_status FROM vv_mailboxes WHERE id=?').bind(mailbox.id).first<{ status: string; read_status: string }>();
    expect(afterTest).toEqual({ status: 'ready', read_status: 'ready' });
  });
  it('0 封已检触发预算退出不写入未核验 imap_synced_top_uid；缺失下界的上段游标合并时保留 gap', async () => {
    const disjoint = mergeImapCursor(
      { imap_folder: 'INBOX', imap_validity: 7, imap_synced_top_uid: 400, complete: true },
      { imap_folder: 'INBOX', imap_validity: 7, imap_synced_top_uid: 500, complete: false }
    );
    expect(disjoint.imap_synced_top_uid).toBe(400);
    expect(disjoint.imap_gap_top_uid).toBe(500);
    expect(disjoint.imap_gap_uid).toBe(500);

    const mb = await box();
    const dl = Date.now() + 5000;
    let dateSpy: ReturnType<typeof vi.spyOn> | undefined;
    const expireOnCheckDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('SELECT upstream_id FROM vv_messages') && !dateSpy) {
              dateSpy = vi.spyOn(Date, 'now').mockReturnValue(dl + 1);
            }
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
    const zeroSock = () => {
      let c!: ReadableStreamDefaultController<Uint8Array>, closed = false;
      const emit = (v: string) => c.enqueue(encode(v));
      return {
        readable: new ReadableStream({ start(ctrl) { c = ctrl; emit('* OK Outlook\r\n'); }, cancel() { closed = true; } }),
        writable: new WritableStream({ write(bytes) {
          const line = new TextDecoder().decode(bytes).slice(0, -2);
          const [tag, ...rest] = line.split(' '), cmd = rest.join(' ');
          if (cmd === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK\r\n`);
          else if (cmd.startsWith('AUTHENTICATE')) emit(`${tag} OK\r\n`);
          else if (cmd.startsWith('LIST')) emit(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\Junk) "/" "Junk"\r\n${tag} OK\r\n`);
          else if (cmd.startsWith('EXAMINE')) emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n${tag} OK\r\n`);
          else if (cmd.startsWith('UID SEARCH')) emit(`* SEARCH 500\r\n${tag} OK\r\n`);
          else if (cmd === 'LOGOUT') emit(`${tag} OK\r\n`);
        } }),
        opened: Promise.resolve({}), closed: Promise.resolve(), async close() { if (!closed) { closed = true; c.close(); } }
      } as ImapSocket;
    };
    let r;
    try {
      r = await refreshImap({ ...bindings, DB: expireOnCheckDb }, mb, undefined, dl, zeroSock);
    } finally {
      dateSpy?.mockRestore();
    }
    expect(r.status).toBe('incomplete');
    const saved = await env.DB.prepare('SELECT config FROM vv_mailboxes WHERE id=?').bind(mb.id).first<{ config: string }>();
    expect(JSON.parse(saved!.config || '{}').backfill?.inbox?.imap_synced_top_uid).toBeUndefined();
  });
});
