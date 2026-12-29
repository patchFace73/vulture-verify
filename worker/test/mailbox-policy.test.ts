import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { app } from '../src/worker';
import { sha256 } from '../src/auth/crypto';
import { createDomainMailbox } from '../src/mail/domain';
import { archive } from '../src/mail/archive';
import { DELETE_GRACE_MS, cleanup } from '../src/mail/cleanup';
import type { Env } from '../src/types';
const bindings = env as unknown as Env;
async function client(scopes = ['mail:read', 'mail:manage'], mailboxIds: string[] | null = null) {
  const token = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,mailbox_ids,created_at) VALUES(?,?,?,?,?,?)')
    .bind(crypto.randomUUID(), 'policy', await sha256(token), JSON.stringify(scopes), mailboxIds == null ? null : JSON.stringify(mailboxIds), Date.now()).run();
  return (path: string, method = 'GET', body?: unknown) => app.request(`https://verify.test/api/v1${path}`, { method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, bindings);
}
const box = () => createDomainMailbox(bindings, { prefix: crypto.randomUUID().replaceAll('-', '').slice(0,28) });
async function message(b: Awaited<ReturnType<typeof box>>, id: string) {
  return archive(bindings, b, { upstreamId: id, receivedAt: Date.now(), raw: new TextEncoder().encode(id), parsed: {
    sender: '', senderAddress: '', subject: '', text: 'code 001122', html: '', attachments: [], headers: []
  } });
}
// Sums D1 rows_read for every statement issued through the wrapped binding.
const RAW = Symbol('raw');
function meteredBindings() {
  const meter = { read: 0 };
  const add = (result: { meta?: { rows_read?: number } } | null) => { meter.read += result?.meta?.rows_read ?? 0; return result; };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(target, key) {
    if (key === RAW) return target;
    if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
    if (key === 'run' || key === 'all') return async () => add(await target[key]());
    if (key === 'first') return async () => (await target.all()).results[0] ?? null;
    return Reflect.get(target, key);
  } }) as D1PreparedStatement;
  const DB = new Proxy(env.DB, { get(target, key) {
    if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql));
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
      const results = await target.batch(statements.map(s => (s as unknown as Record<symbol, D1PreparedStatement>)[RAW] ?? s));
      results.forEach(add); return results;
    };
    return Reflect.get(target, key);
  } });
  return { meter, env: { ...bindings, DB } as Env };
}
describe('邮件删除', () => {
  it('单封删除只删本地副本：列表/详情/取码立即不再返回；宽限期内保留内容可撤销，到期后擦除明文、删对象，重投不复活', async () => {
    const b = await box(), m = await message(b, 'delete-one'), keep = await message(b, 'keep-one'), request = await client();
    const deleted = await request(`/messages/${m.id}`, 'DELETE');
    expect(deleted.status).toBe(200); expect(await deleted.json()).toMatchObject({ undo_ms: DELETE_GRACE_MS });
    expect((await request(`/messages/${m.id}`)).status).toBe(404);
    expect((await (await request(`/mailboxes/${b.id}/messages`)).json()).items.map((x: any) => x.id)).toEqual([keep.id]);
    expect(await (await request(`/mailboxes/${b.id}/code`)).json()).toMatchObject({ status: 'ok', message_id: keep.id });
    // Inside the undo window the row is hidden but intact; the object job is deferred, not due.
    expect(await env.DB.prepare('SELECT text_body,subject FROM vv_messages WHERE id=?').bind(m.id).first()).toEqual({ text_body: 'code 001122', subject: '' });
    expect(await env.DB.prepare('SELECT 1 FROM vv_extractions WHERE message_id=?').bind(m.id).first()).not.toBeNull();
    expect(await env.DB.prepare('SELECT next_attempt FROM vv_cleanup_jobs WHERE key=?').bind(m.raw_key).first<{ next_attempt: number }>()).toMatchObject({ next_attempt: expect.any(Number) });
    const again = await message(b, 'delete-one');
    expect(again.id).toBe(m.id); expect(again.deleted_at).not.toBeNull();
    expect((await request(`/messages/${m.id}`, 'DELETE')).status).toBe(404);
    // An hourly run inside the window leaves the content and the object alone.
    await cleanup(bindings);
    expect(await env.BUCKET.get(m.raw_key!)).not.toBeNull();
    expect((await env.DB.prepare('SELECT text_body FROM vv_messages WHERE id=?').bind(m.id).first<{ text_body: string | null }>())!.text_body).toBe('code 001122');
    // After the window: scrubbed, extraction gone, object removed.
    await cleanup(bindings, Date.now() + DELETE_GRACE_MS + 1000);
    expect(await env.DB.prepare('SELECT text_body,subject,sender_address FROM vv_messages WHERE id=?').bind(m.id).first()).toEqual({ text_body: null, subject: '', sender_address: '' });
    expect(await env.DB.prepare('SELECT 1 FROM vv_extractions WHERE message_id=?').bind(m.id).first()).toBeNull();
    expect(await env.BUCKET.get(m.raw_key!)).toBeNull();
    expect(await env.BUCKET.get(keep.raw_key!)).not.toBeNull();
  });
  it('删除、撤销、清空、删除邮箱都写日志：只记邮箱与数量，不记邮件 ID；/audit?category=mail 能筛出', async () => {
    const b = await box(), m1 = await message(b, 'log-1'), m2 = await message(b, 'log-2'), request = await client();
    await request(`/messages/${m1.id}`, 'DELETE');
    await request(`/mailboxes/${b.id}/messages/delete`, 'POST', { ids: [m2.id] });
    await request(`/mailboxes/${b.id}/messages/restore`, 'POST', { ids: [m1.id, m2.id] });
    await request(`/mailboxes/${b.id}/messages/restore`, 'POST', { ids: [m1.id] }); // nothing restored: no log row
    await request(`/mailboxes/${b.id}/messages?confirm=clear`, 'DELETE');
    await request(`/mailboxes/${b.id}?history=keep`, 'DELETE');
    const rows = (await env.DB.prepare("SELECT action,resource FROM vv_audit_events WHERE action LIKE 'mail.%' OR action LIKE 'mailbox.%' ORDER BY created_at,rowid").all<{ action: string; resource: string }>()).results;
    expect(rows).toEqual([
      { action: 'mail.delete', resource: `${b.id}:1` }, { action: 'mail.delete', resource: `${b.id}:1` },
      { action: 'mail.restore', resource: `${b.id}:2` }, { action: 'mail.clear', resource: b.id }, { action: 'mailbox.delete', resource: `${b.id}:keep` }
    ]);
    expect(JSON.stringify(rows)).not.toContain(m1.id);
  });
  it('撤销删除：宽限期内恢复，撤回对象清理；已擦除的墓碑、其他邮箱的 ID 不恢复', async () => {
    const b = await box(), other = await box(), request = await client();
    const m1 = await message(b, 'undo-1'), m2 = await message(b, 'undo-2'), foreign = await message(other, 'undo-foreign');
    expect(await (await request(`/mailboxes/${b.id}/messages/delete`, 'POST', { ids: [m1.id, m2.id] })).json()).toMatchObject({ deleted: 2, undo_ms: DELETE_GRACE_MS });
    await request(`/messages/${foreign.id}`, 'DELETE');
    expect((await (await request(`/mailboxes/${b.id}/messages`)).json()).items).toHaveLength(0);
    // Restore one of them (a foreign id in the list is ignored, not revealed).
    expect(await (await request(`/mailboxes/${b.id}/messages/restore`, 'POST', { ids: [m1.id, foreign.id] })).json()).toMatchObject({ restored: 1 });
    expect((await (await request(`/mailboxes/${b.id}/messages`)).json()).items.map((x: any) => x.id)).toEqual([m1.id]);
    expect((await request(`/messages/${m1.id}`)).status).toBe(200);
    expect((await request(`/messages/${foreign.id}`)).status).toBe(404);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM vv_cleanup_jobs WHERE key=?').bind(m1.raw_key).first('n')).toBe(0);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM vv_cleanup_jobs WHERE key=?').bind(m2.raw_key).first('n')).toBe(1);
    // The restored mail is a live message again: it can be deleted a second time.
    expect((await request(`/messages/${m1.id}`, 'DELETE')).status).toBe(200);
    // Once the window has passed and the tombstone is scrubbed, restore is refused.
    await cleanup(bindings, Date.now() + DELETE_GRACE_MS + 1000);
    expect(await (await request(`/mailboxes/${b.id}/messages/restore`, 'POST', { ids: [m1.id, m2.id] })).json()).toMatchObject({ restored: 0 });
    expect((await (await request(`/mailboxes/${b.id}/messages`)).json()).items).toHaveLength(0);
    expect(await env.BUCKET.get(m2.raw_key!)).toBeNull();
    // Permission and scope follow the delete endpoints.
    const readOnly = await client(['mail:read']), outside = await client(['mail:read', 'mail:manage'], []);
    expect((await readOnly(`/mailboxes/${b.id}/messages/restore`, 'POST', { ids: [m1.id] })).status).toBe(403);
    expect((await outside(`/mailboxes/${b.id}/messages/restore`, 'POST', { ids: [m1.id] })).status).toBe(404);
  });
  it('批量删除/标已读限定本邮箱、最多 50 个；其他邮箱的 ID 被忽略；权限与范围', async () => {
    const a = await box(), other = await box(), request = await client();
    const m1 = await message(a, 'bulk-1'), m2 = await message(a, 'bulk-2'), foreign = await message(other, 'bulk-foreign');
    expect(await (await request(`/mailboxes/${a.id}/messages/read`, 'POST', { ids: [m1.id, m2.id, foreign.id] })).json()).toMatchObject({ updated: 2 });
    expect(await (await request(`/mailboxes/${a.id}/messages/delete`, 'POST', { ids: [m1.id, m1.id, foreign.id] })).json()).toMatchObject({ deleted: 1 });
    expect((await request(`/messages/${foreign.id}`)).status).toBe(200);
    expect((await request(`/messages/${m2.id}`)).status).toBe(200);
    for (const ids of [[], ['bad'], Array.from({ length: 51 }, (_, i) => `msg_${String(i).padStart(64, '0')}`)])
      expect((await request(`/mailboxes/${a.id}/messages/delete`, 'POST', { ids })).status).toBe(400);
    const readOnly = await client(['mail:read']), outside = await client(['mail:read', 'mail:manage'], []);
    expect((await readOnly(`/mailboxes/${a.id}/messages/delete`, 'POST', { ids: [m2.id] })).status).toBe(403);
    expect((await outside(`/mailboxes/${a.id}/messages/delete`, 'POST', { ids: [m2.id] })).status).toBe(404);
    expect((await readOnly(`/messages/${m2.id}`, 'DELETE')).status).toBe(403);
    expect((await outside(`/messages/${m2.id}`, 'DELETE')).status).toBe(404);
    expect((await outside(`/mailboxes/${a.id}/messages?confirm=clear`, 'DELETE')).status).toBe(404);
    expect((await request(`/messages/${m2.id}`)).status).toBe(200);
  });
  it('清空历史需确认，保留连接与地址；清空后重投同一封不复活，新邮件照常收', async () => {
    const b = await box(), m = await message(b, 'clear-1'), request = await client();
    expect((await request(`/mailboxes/${b.id}/messages`, 'DELETE')).status).toBe(400);
    expect((await request(`/messages/${m.id}`)).status).toBe(200);
    expect((await request(`/mailboxes/${b.id}/messages?confirm=clear`, 'DELETE')).status).toBe(200);
    expect((await (await request(`/mailboxes/${b.id}/messages`)).json()).items).toHaveLength(0);
    expect((await (await request('/mailboxes')).json()).items.map((x: any) => x.id)).toContain(b.id);
    expect((await message(b, 'clear-1')).deleted_at).not.toBeNull();
    const fresh = await message(b, 'clear-2');
    expect((await request(`/messages/${fresh.id}`)).status).toBe(200);
  });
});
describe('逐邮箱策略与历史连接', () => {
  it('空闲清理读行不随历史邮件和墓碑数量增长', async () => {
    const permanent = await box(), now = Date.now();
    await env.DB.prepare("UPDATE vv_mailboxes SET retention_mode='permanent' WHERE id=?").bind(permanent.id).run();
    const idle = async () => { await cleanup(bindings, now); const m = meteredBindings(); await cleanup(m.env, now + 1000); return m.meter.read; };
    const baseline = await idle();
    // 200 live historical mails in a permanent mailbox plus 200 scrubbed tombstones.
    const statements: D1PreparedStatement[] = [];
    for (let i = 0; i < 400; i++) {
      const id = `history-${i}`;
      statements.push(env.DB.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,parse_status,created_at,deleted_at) VALUES(?,?,?,'domain','','','','',?,300,?,'ok',?,?)")
        .bind(id, permanent.id, id, now - 400 * 86400000, now - 400 * 86400000 + 300000, now - 400 * 86400000, i < 200 ? null : now - 86400000));
    }
    for (let i = 0; i < statements.length; i += 80) await env.DB.batch(statements.slice(i, i + 80));
    expect(await idle()).toBeLessThanOrEqual(baseline + 10);
  });
  it('重复标记已读不产生重复邮件更新', async () => {
    const b = await box(), m = await message(b, 'read-once'), request = await client();
    await env.DB.exec('CREATE TABLE test_read_updates(id TEXT); CREATE TRIGGER test_read_update AFTER UPDATE OF is_read ON vv_messages BEGIN INSERT INTO test_read_updates VALUES(NEW.id); END;');
    try {
      expect((await request(`/messages/${m.id}`, 'PATCH', { is_read: true })).status).toBe(200);
      expect((await request(`/messages/${m.id}`, 'PATCH', { is_read: true })).status).toBe(200);
      expect((await env.DB.prepare('SELECT count(*) AS n FROM test_read_updates').first<{ n: number }>())!.n).toBe(1);
    } finally { await env.DB.exec('DROP TRIGGER test_read_update; DROP TABLE test_read_updates;'); }
  });
  it('PATCH 验证、旧合同、权限与固定历史 TTL', async () => {
    const b = await box(), m = await message(b, 'first'), request = await client();
    expect((await request(`/mailboxes/${b.id}`, 'PATCH', { retention_days: 2 })).status).toBe(200);
    expect(await env.DB.prepare('SELECT retention_mode,retention_days FROM vv_mailboxes WHERE id=?').bind(b.id).first()).toEqual({ retention_mode: 'days', retention_days: 2 });
    expect((await request(`/mailboxes/${b.id}`, 'PATCH', { retention_mode: 'permanent', retention_days: null, ttl_seconds: 180, extraction_retention_seconds: 600, delete_extracted_mail: false, expires_at: Date.now() + 3600000 })).status).toBe(200);
    expect(await env.DB.prepare('SELECT expires_at,ttl_seconds FROM vv_messages WHERE id=?').bind(m.id).first()).toEqual({ expires_at: m.expires_at, ttl_seconds: 300 });
    for (const invalid of [{ retention_mode: 'days' }, { retention_mode: 'invalid' }, { retention_days: -1 }, { extraction_retention_seconds: 299 }, { delete_extracted_mail: 'false' }, { expires_at: Date.now() - 1 }, []]) {
      expect((await request(`/mailboxes/${b.id}`, 'PATCH', invalid)).status).toBe(400);
    }
    const readOnly = await client(['mail:read']), outside = await client(['mail:manage'], []);
    expect((await readOnly(`/mailboxes/${b.id}`, 'PATCH', { enabled: false })).status).toBe(403);
    expect((await outside(`/mailboxes/${b.id}`, 'PATCH', { enabled: false })).status).toBe(404);
    expect((await request(`/mailboxes/${b.id}`, 'PATCH', { retention_days: null, extraction_retention_seconds: null, delete_extracted_mail: null })).status).toBe(200);
    expect(await env.DB.prepare('SELECT retention_mode,extraction_retention_seconds,delete_extracted_mail FROM vv_mailboxes WHERE id=?').bind(b.id).first()).toEqual({ retention_mode: 'inherit', extraction_retention_seconds: null, delete_extracted_mail: null });
  });
  it('永久覆盖全局天数；逐邮箱提取时长与联动删除优先于全局', async () => {
    const request = await client(), now = Date.now();
    await env.DB.prepare("UPDATE vv_settings SET value='1' WHERE key='mail_retention_days'").run();
    await env.DB.prepare("UPDATE vv_settings SET value='true' WHERE key='delete_extracted_mail'").run();
    const permanent = await box(), linked = await box(), inherited = await box(), timed = await box();
    for (const b of [permanent, linked, inherited, timed]) await message(b, b.id);
    await request(`/mailboxes/${permanent.id}`, 'PATCH', { retention_mode: 'permanent', delete_extracted_mail: false, extraction_retention_seconds: 600 });
    await request(`/mailboxes/${linked.id}`, 'PATCH', { retention_mode: 'permanent', delete_extracted_mail: true, extraction_retention_seconds: 300 });
    await request(`/mailboxes/${timed.id}`, 'PATCH', { retention_mode: 'days', retention_days: 3, delete_extracted_mail: false, extraction_retention_seconds: 200000 });
    await cleanup(bindings, now + 301000);
    expect((await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE mailbox_id=?').bind(linked.id).first()).deleted_at).not.toBeNull();
    expect((await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE mailbox_id=?').bind(permanent.id).first()).deleted_at).toBeNull();
    expect(await env.DB.prepare('SELECT message_id FROM vv_extractions WHERE message_id IN(SELECT id FROM vv_messages WHERE mailbox_id=?)').bind(permanent.id).first()).not.toBeNull();
    await cleanup(bindings, now + 86401000);
    expect((await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE mailbox_id=?').bind(inherited.id).first()).deleted_at).not.toBeNull();
    expect((await env.DB.prepare('SELECT deleted_at,text_body FROM vv_messages WHERE mailbox_id=?').bind(permanent.id).first())).toMatchObject({ deleted_at: null, text_body: 'code 001122' });
    expect((await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE mailbox_id=?').bind(timed.id).first()).deleted_at).toBeNull();
    expect(await env.DB.prepare('SELECT message_id FROM vv_extractions WHERE message_id IN(SELECT id FROM vv_messages WHERE mailbox_id=?)').bind(permanent.id).first()).toBeNull();
    await cleanup(bindings, now + 3 * 86400000 + 1000);
    expect((await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE mailbox_id=?').bind(timed.id).first()).deleted_at).not.toBeNull();
  });
  it('超过单轮 50 封联动删除不丢失待处理依据', async () => {
    const b = await box(), now = Date.now();
    await env.DB.prepare('UPDATE vv_mailboxes SET extraction_retention_seconds=300,delete_extracted_mail=1 WHERE id=?').bind(b.id).run();
    const statements: D1PreparedStatement[] = [];
    for (let i=0; i<52; i++) {
      const id = `batch-${i}`;
      statements.push(env.DB.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,parse_status,created_at) VALUES(?,?,?,'domain','','','','',?,300,?,'ok',?)").bind(id,b.id,id,now,now+300000,now));
      statements.push(env.DB.prepare("INSERT INTO vv_extractions(message_id,status,code,candidates,created_at) VALUES(?,'ok','001122','[]',?)").bind(id,now));
    }
    for (let i=0; i<statements.length; i+=80) await env.DB.batch(statements.slice(i,i+80));
    await cleanup(bindings, now + 301000);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_messages WHERE deleted_at IS NULL').first()).n).toBe(2);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_extractions').first()).n).toBe(2);
    await cleanup(bindings, now + 302000);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_messages WHERE deleted_at IS NULL').first()).n).toBe(0);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM vv_extractions').first()).n).toBe(0);
  });
  it.each(['inherit', 'days'])('按天保留 %s 连续批次排空；墓碑不阻塞且空轮次不重写', async mode => {
    const b = await box(), permanent = await box(), now = Date.now();
    await env.DB.prepare("UPDATE vv_settings SET value='1' WHERE key='mail_retention_days'").run();
    await env.DB.prepare('UPDATE vv_mailboxes SET retention_mode=?,retention_days=? WHERE id=?').bind(mode, mode === 'days' ? 1 : null, b.id).run();
    await env.DB.prepare("UPDATE vv_mailboxes SET retention_mode='permanent' WHERE id=?").bind(permanent.id).run();
    // A trigger observes real writes without depending on the cleanup SQL text.
    await env.DB.exec('CREATE TABLE test_message_updates(id TEXT); CREATE TRIGGER test_message_update AFTER UPDATE ON vv_messages BEGIN INSERT INTO test_message_updates VALUES(NEW.id); END;');
    const statements: D1PreparedStatement[] = [];
    for (let i = 0; i < 52; i++) {
      const id = `retention-${String(i).padStart(3, '0')}`;
      statements.push(env.DB.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,text_body,parse_status,created_at) VALUES(?,?,?,'domain','sender','sender@example.test','subject','summary',?,300,?,'retained body','ok',?)").bind(id, b.id, id, now - 2 * 86400000, now - 2 * 86400000 + 300000, now - 2 * 86400000));
    }
    for (let i = 0; i < statements.length; i += 80) await env.DB.batch(statements.slice(i, i + 80));
    const recent = await message(b, 'recent'), retained = await message(permanent, 'permanent');
    await env.DB.prepare('UPDATE vv_messages SET created_at=? WHERE id=?').bind(now - 2 * 86400000, retained.id).run();
    const pending = async () => (await env.DB.prepare("SELECT count(*) AS n FROM vv_messages WHERE mailbox_id=? AND upstream_id LIKE 'retention-%' AND deleted_at IS NULL").bind(b.id).first<{ n: number }>())!.n;
    await cleanup(bindings, now);
    expect(await pending()).toBe(2);
    await cleanup(bindings, now + 1000);
    expect(await pending()).toBe(0);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM vv_messages WHERE deleted_at IS NOT NULL AND (text_body IS NOT NULL OR summary<>'' OR subject<>'' OR sender<>'' OR sender_address<>'')").first<{ n: number }>())!.n).toBe(0);
    await env.DB.prepare('DELETE FROM test_message_updates').run();
    await cleanup(bindings, now + 2000);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM test_message_updates').first<{ n: number }>())!.n).toBe(0);
    for (const m of [recent, retained]) {
      expect((await env.DB.prepare('SELECT deleted_at,text_body FROM vv_messages WHERE id=?').bind(m.id).first())).toEqual({ deleted_at: null, text_body: 'code 001122' });
      expect(await env.BUCKET.head(m.raw_key!)).not.toBeNull();
    }
    const original = await env.DB.prepare("SELECT received_at,expires_at,deleted_at FROM vv_messages WHERE id='retention-000'").first();
    await message(b, 'retention-000');
    expect(await env.DB.prepare("SELECT received_at,expires_at,deleted_at FROM vv_messages WHERE id='retention-000'").first()).toEqual(original);
    expect(await pending()).toBe(0);
  });
  it.each(['keep', 'delete'])('删除必须明确历史选择；%s 停止取码并保持资源过滤', async history => {
    const b = await box(), m = await message(b, 'history'), request = await client();
    expect((await request(`/mailboxes/${b.id}`, 'DELETE')).status).toBe(400);
    expect((await request(`/mailboxes/${b.id}?history=${history}`, 'DELETE')).status).toBe(200);
    expect((await request(`/mailboxes/${b.id}/code`)).status).toBe(404);
    expect((await request(`/mailboxes/${b.id}`, 'PATCH', { enabled: true })).status).toBe(404);
    expect((await (await request('/mailboxes')).json()).items).toHaveLength(0);
    expect((await (await request('/mailboxes?include_deleted=1')).json()).items[0].deleted_at).not.toBeNull();
    expect((await (await request(`/mailboxes/${b.id}/messages`)).json()).items).toHaveLength(history === 'keep' ? 1 : 0);
    expect((await request(`/messages/${m.id}`)).status).toBe(history === 'keep' ? 200 : 404);
    const restricted = await client(['mail:read'], []);
    expect((await (await restricted('/mailboxes?include_deleted=1')).json()).items).toHaveLength(0);
    await cleanup(bindings);
    if (history === 'delete') expect(await env.BUCKET.get(m.raw_key!)).toBeNull();
    else expect(await env.BUCKET.get(m.raw_key!)).not.toBeNull();
  });
  it.each(['keep', 'delete'])('批量删除邮箱（history=%s）：跨来源一次完成，未选中的不受影响，每个邮箱各记一条日志', async history => {
    const a = await box(), b = await box(), untouched = await box(), request = await client();
    await env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,status,created_at) VALUES('bulk-graph','outlook_graph','bulk@outlook.example','bulk','ready',?)").bind(Date.now()).run();
    const ma = await message(a, 'bulk-box-a'), mb = await message(b, 'bulk-box-b'), other = await message(untouched, 'bulk-box-other');
    // A repeated id counts once.
    const response = await request('/mailboxes/delete', 'POST', { ids: [a.id, b.id, 'bulk-graph', a.id], history });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', deleted: 3 });
    expect((await (await request('/mailboxes')).json()).items.map((x: any) => x.id)).toEqual([untouched.id]);
    for (const m of [ma, mb]) expect((await request(`/messages/${m.id}`)).status).toBe(history === 'keep' ? 200 : 404);
    expect((await request(`/messages/${other.id}`)).status).toBe(200);
    for (const id of [a.id, b.id]) expect((await request(`/mailboxes/${id}/code`)).status).toBe(404);
    const logs = (await env.DB.prepare("SELECT resource FROM vv_audit_events WHERE action='mailbox.delete' ORDER BY resource").all<{ resource: string }>()).results.map(r => r.resource);
    expect(logs).toEqual([a.id, b.id, 'bulk-graph'].map(id => `${id}:${history}`).sort());
    await cleanup(bindings);
    for (const m of [ma, mb]) expect(Boolean(await env.BUCKET.head(m.raw_key!))).toBe(history === 'keep');
    expect(await env.BUCKET.head(other.raw_key!)).not.toBeNull();
  });
  it('批量删除邮箱：任一 ID 无效、越权或已删除则全部不改；必须明确历史处理；数量与权限校验', async () => {
    const a = await box(), b = await box(), gone = await box(), request = await client();
    await request(`/mailboxes/${gone.id}?history=keep`, 'DELETE');
    for (const [body, status] of [
      [{ ids: [a.id, 'missing'], history: 'delete' }, 404], [{ ids: [a.id, gone.id], history: 'keep' }, 404],
      [{ ids: [a.id] }, 400], [{ ids: [a.id], history: 'purge' }, 400], [{ ids: [], history: 'keep' }, 400], [{ history: 'keep' }, 400],
      [{ ids: [a.id, 7], history: 'keep' }, 400], [{ ids: Array.from({ length: 201 }, (_, i) => `x${i}`), history: 'keep' }, 400], [null, 400]
    ] as const) expect((await request('/mailboxes/delete', 'POST', body)).status, JSON.stringify(body)?.slice(0, 80)).toBe(status);
    expect((await (await client(['mail:read']))('/mailboxes/delete', 'POST', { ids: [a.id], history: 'keep' })).status).toBe(403);
    // A key limited to `a` learns nothing about `b`, and `a` is left alone too.
    expect((await (await client(['mail:manage'], [a.id]))('/mailboxes/delete', 'POST', { ids: [a.id, b.id], history: 'keep' })).status).toBe(404);
    expect((await (await request('/mailboxes')).json()).items.map((x: any) => x.id).sort()).toEqual([a.id, b.id].sort());
  });
  it('批量删除邮箱中途写入失败时全部回滚（含日志），重试后成功；200 个邮箱的语句数不随数量增长', async () => {
    const boxes = [await box(), await box()], request = await client(), ids = boxes.map(b => b.id);
    for (const b of boxes) await message(b, `rollback-${b.id}`);
    const live = async () => (await env.DB.prepare('SELECT count(*) AS n FROM vv_mailboxes WHERE deleted_at IS NULL AND enabled=1').first<{ n: number }>())!.n;
    await env.DB.exec("CREATE TRIGGER test_bulk_failure BEFORE INSERT ON vv_cleanup_jobs BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END;");
    try {
      expect((await request('/mailboxes/delete', 'POST', { ids, history: 'delete' })).status).toBe(500);
      expect(await live()).toBe(2);
      expect((await env.DB.prepare("SELECT count(*) AS n FROM vv_audit_events WHERE action='mailbox.delete'").first<{ n: number }>())!.n).toBe(0);
    } finally { await env.DB.exec('DROP TRIGGER test_bulk_failure'); }
    expect((await request('/mailboxes/delete', 'POST', { ids, history: 'delete' })).status).toBe(200);
    expect(await live()).toBe(0);
    // D1 caps queries per invocation (50 on Free): the request must stay set-based.
    const now = Date.now(), many = Array.from({ length: 200 }, (_, i) => `many-${i}`);
    await env.DB.batch(many.map(id => env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,status,created_at) VALUES(?,'imap',?,?,'ready',?)").bind(id, `${id}@example.com`, id, now)));
    let statements = 0;
    const DB = new Proxy(env.DB, { get(target, key) {
      if (key === 'prepare') return (sql: string) => { statements++; return target.prepare(sql); };
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const { deleteMailboxes } = await import('../src/mail/cleanup');
    await deleteMailboxes({ ...bindings, DB } as Env, many, 'delete', 'test');
    expect(await live()).toBe(0);
    expect(statements).toBeLessThanOrEqual(8);
  });
  it.each(['message', 'cleanup_job'])('删除历史在 %s 写入失败时全部回滚，原请求可重试', async fault => {
    const b = await box(), other = await box(), request = await client();
    const messages = [await message(b, 'first-delete'), await message(b, 'second-delete')];
    const untouched = await message(other, 'untouched');
    const mailboxBefore = await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(b.id).first();
    const rows = () => env.DB.prepare('SELECT * FROM vv_messages WHERE mailbox_id=? ORDER BY id').bind(b.id).all();
    const before = (await rows()).results;
    const extractions = () => env.DB.prepare('SELECT * FROM vv_extractions WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id=?) ORDER BY message_id').bind(b.id).all();
    const extractionBefore = (await extractions()).results;
    const keys = (await env.DB.prepare('SELECT key FROM vv_objects WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id=?) ORDER BY key').bind(b.id).all<{ key: string }>()).results;
    const jobs = () => env.DB.prepare('SELECT key FROM vv_cleanup_jobs WHERE key IN (SELECT key FROM vv_objects WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id=?)) ORDER BY key').bind(b.id).all();
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(extractionBefore).toHaveLength(2);
    expect((await jobs()).results).toHaveLength(0);
    await env.DB.exec(fault === 'message'
      ? "CREATE TRIGGER test_delete_failure BEFORE UPDATE OF deleted_at ON vv_messages BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END;"
      : "CREATE TRIGGER test_delete_failure BEFORE INSERT ON vv_cleanup_jobs BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END;");
    try {
      expect((await request(`/mailboxes/${b.id}?history=delete`, 'DELETE')).status).toBe(500);
      expect(await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(b.id).first()).toEqual(mailboxBefore);
      expect((await rows()).results).toEqual(before);
      expect((await extractions()).results).toEqual(extractionBefore);
      expect((await jobs()).results).toHaveLength(0);
      for (const m of messages) {
        expect((await request(`/messages/${m.id}`)).status).toBe(200);
        expect(await env.BUCKET.head(m.raw_key!)).not.toBeNull();
      }
    } finally { await env.DB.exec('DROP TRIGGER test_delete_failure'); }
    expect((await request(`/mailboxes/${b.id}?history=delete`, 'DELETE')).status).toBe(200);
    expect((await request(`/mailboxes/${b.id}/code`)).status).toBe(404);
    expect((await (await request(`/mailboxes/${b.id}/messages`)).json()).items).toHaveLength(0);
    expect((await extractions()).results).toHaveLength(0);
    expect((await jobs()).results).toEqual(keys);
    for (const m of messages) {
      expect((await request(`/messages/${m.id}`)).status).toBe(404);
      expect((await request(`/messages/${m.id}/raw`)).status).toBe(404);
    }
    const after = (await rows()).results;
    for (const previous of before) {
      const current = after.find(row => row.id === previous.id)!;
      expect(current.deleted_at).not.toBeNull();
      for (const field of ['received_at', 'created_at', 'ttl_seconds', 'expires_at']) expect(current[field]).toEqual(previous[field]);
    }
    await cleanup(bindings);
    for (const k of keys) expect(await env.BUCKET.head(k.key)).toBeNull();
    expect((await jobs()).results).toHaveLength(0);
    expect((await request(`/messages/${untouched.id}`)).status).toBe(200);
    expect(await env.BUCKET.head(untouched.raw_key!)).not.toBeNull();
  });
  it('删除外部来源邮箱时在外键约束下同步擦除 vv_credentials 与刷新槽', async () => {
    const now = Date.now(), credId = `cred_${crypto.randomUUID()}`, boxId = `mb_${crypto.randomUUID()}`;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)').bind(credId, 'v2.cipher', now),
      env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,credential_id,created_at) VALUES(?,'outlook_graph','ext@example.test','ext@example.test',?,?)").bind(boxId, credId, now),
      env.DB.prepare('INSERT INTO vv_refresh_slots(mailbox_id,slot,since) VALUES(?,1,?)').bind(boxId, now)
    ]);
    const { deleteMailboxes } = await import('../src/mail/cleanup');
    await deleteMailboxes(bindings, [boxId], 'keep', 'owner');
    const mb = await env.DB.prepare('SELECT deleted_at,credential_id FROM vv_mailboxes WHERE id=?').bind(boxId).first<{ deleted_at: number | null; credential_id: string | null }>();
    expect(mb?.deleted_at).not.toBeNull(); expect(mb?.credential_id).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM vv_credentials WHERE id=?').bind(credId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT mailbox_id FROM vv_refresh_slots WHERE mailbox_id=?').bind(boxId).first()).toBeNull();
  });
  it('宽限删除后立即清空或带历史删邮箱：内容立即擦除且恢复不能复活，cleanup 使用 vv_mailboxes_credential 索引', async () => {
    const b = await box(), request = await client();
    const m = await message(b, 'grace-then-clear');
    expect((await request(`/mailboxes/${b.id}/messages/delete`, 'POST', { ids: [m.id] })).status).toBe(200);
    // Clear history immediately while the message is still inside the 60s grace window.
    expect((await request(`/mailboxes/${b.id}/messages?confirm=clear`, 'DELETE')).status).toBe(200);
    const scrubbed = await env.DB.prepare('SELECT text_body,html_body,raw_key,deleted_at FROM vv_messages WHERE id=?').bind(m.id).first<{ text_body: string | null; html_body: string | null; raw_key: string | null; deleted_at: number | null }>();
    expect(scrubbed?.deleted_at).not.toBeNull();
    expect(scrubbed?.text_body).toBeNull();
    expect(scrubbed?.html_body).toBeNull();
    expect(await env.DB.prepare('SELECT * FROM vv_extractions WHERE message_id=?').bind(m.id).first()).toBeNull();
    // Attempted restore after permanent clear cannot bring the message back.
    await request(`/mailboxes/${b.id}/messages/restore`, 'POST', { ids: [m.id] });
    expect((await request(`/messages/${m.id}`)).status).toBe(404);
    const plan = await env.DB.prepare('EXPLAIN QUERY PLAN SELECT id FROM vv_mailboxes WHERE credential_id=?').bind('cred_x').all<{ detail: string }>();
    expect(plan.results.map(r => r.detail).join(' ')).toContain('vv_mailboxes_credential');
    await cleanup(bindings);
  });
  it('cleanup 与同毫秒 grace 软删不碰撞（撤销期完好）；软删邮箱 300s 保留期不拉低全局 minRetention', async () => {
    const { deleteMessageIds, restoreMessageIds } = await import('../src/mail/cleanup');
    const b = await box(), deletedBox = await box();
    const m = await message(b, 'same-ms');
    await env.DB.prepare('UPDATE vv_mailboxes SET extraction_retention_seconds=300 WHERE id=?').bind(deletedBox.id).run();
    await env.DB.prepare('UPDATE vv_mailboxes SET deleted_at=? WHERE id=?').bind(Date.now(), deletedBox.id).run();
    const now = Date.now();
    await deleteMessageIds(bindings, b.id, [m.id], { grace: true });
    const tomb = await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE id=?').bind(m.id).first<{ deleted_at: number }>();
    await cleanup(bindings, tomb!.deleted_at);
    const stillThere = await env.DB.prepare('SELECT text_body FROM vv_messages WHERE id=?').bind(m.id).first<{ text_body: string | null }>();
    expect(stillThere?.text_body).toBe('code 001122');
    expect(await env.DB.prepare('SELECT message_id FROM vv_extractions WHERE message_id=?').bind(m.id).first()).not.toBeNull();
    expect(await restoreMessageIds(bindings, b.id, [m.id])).toBe(1);
    await cleanup(bindings, now + 301_000);
    expect(await env.DB.prepare('SELECT message_id FROM vv_extractions WHERE message_id=?').bind(m.id).first()).not.toBeNull();
  });
  it('60s 宽限边界 cleanup 先原子擦除再删对象（restore 返回 0 不恢复残缺邮件）；>30d 外部死邮箱及其邮件墓碑被回收且命中 vv_otp_entries_mailbox', async () => {
    const { deleteMessageIds, restoreMessageIds, DELETE_GRACE_MS } = await import('../src/mail/cleanup');
    const b = await box(), m = await message(b, 'boundary-60s');
    await deleteMessageIds(bindings, b.id, [m.id], { grace: true });
    const tomb = await env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE id=?').bind(m.id).first<{ deleted_at: number }>();
    await cleanup(bindings, tomb!.deleted_at + DELETE_GRACE_MS);
    expect(await restoreMessageIds(bindings, b.id, [m.id])).toBe(0);
    expect((await env.DB.prepare('SELECT text_body FROM vv_messages WHERE id=?').bind(m.id).first<{ text_body: string | null }>())?.text_body).toBeNull();

    // Dead external mailbox >30d with scrubbed tombstone is pruned together with its message row.
    const old = Date.now() - 31 * 86400_000, extId = `mb_${crypto.randomUUID()}`, msgId = `msg_${'a'.repeat(64)}`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,deleted_at,created_at) VALUES(?,'outlook_graph','dead@ext.example','dead@ext.example',?,?)").bind(extId, old, old),
      env.DB.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,ttl_seconds,parse_status,created_at,deleted_at) VALUES(?,?, 'u1','outlook_graph','','','','',300,'ok',?,?)").bind(msgId, extId, old, old)
    ]);
    await cleanup(bindings);
    expect(await env.DB.prepare('SELECT id FROM vv_messages WHERE id=?').bind(msgId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM vv_mailboxes WHERE id=?').bind(extId).first()).toBeNull();

    const otpPlan = await env.DB.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM vv_otp_entries WHERE mailbox_id=?').bind(extId).all<{ detail: string }>();
    expect(otpPlan.results.map(r => r.detail).join(' ')).toContain('vv_otp_entries_mailbox');

    // POST /mailboxes rejects falsy non-string prefix/domain with 400 (not 500 TypeError).
    const request = await client();
    expect((await request('/mailboxes', 'POST', { prefix: false })).status).toBe(400);
    expect((await request('/mailboxes', 'POST', { prefix: 0 })).status).toBe(400);
  });
  it('>30d history=keep 外部邮箱删除最后一封信在 60s 宽限期内可撤销；history=keep 自定义短提取保留期到期生效并清空覆写', async () => {
    const { deleteMessageIds, restoreMessageIds } = await import('../src/mail/cleanup');
    const old = Date.now() - 31 * 86400_000, extId = `mb_${crypto.randomUUID()}`;
    await env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,extraction_retention_seconds,created_at) VALUES(?,'outlook_graph','keep30@ext.example','keep30@ext.example',300,?)").bind(extId, old).run();
    const extBox = (await env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=?').bind(extId).first<any>())!;
    const msg = await message(extBox, 'keep-last-msg');
    await env.DB.prepare('UPDATE vv_mailboxes SET deleted_at=? WHERE id=?').bind(old, extId).run();
    await env.DB.prepare('UPDATE vv_messages SET created_at=? WHERE id=?').bind(old, msg.id).run();
    await env.DB.prepare('UPDATE vv_extractions SET created_at=? WHERE message_id=?').bind(old, msg.id).run();

    // 1) Before extraction cleanup expires, grace-deleted last message stays restorable even if cleanup runs.
    await env.DB.prepare('UPDATE vv_extractions SET created_at=? WHERE message_id=?').bind(Date.now(), msg.id).run();
    await deleteMessageIds(bindings, extId, [msg.id], { grace: true });
    await cleanup(bindings, Date.now());
    expect(await restoreMessageIds(bindings, extId, [msg.id])).toBe(1);
    expect((await env.DB.prepare('SELECT text_body FROM vv_messages WHERE id=?').bind(msg.id).first<{ text_body: string | null }>())?.text_body).toBe('code 001122');

    // 2) Once the custom 300s retention expires, cleanup drops the extraction and nulls the soft-deleted override.
    await env.DB.prepare('UPDATE vv_extractions SET created_at=? WHERE message_id=?').bind(Date.now() - 400_000, msg.id).run();
    await cleanup(bindings, Date.now());
    expect(await env.DB.prepare('SELECT message_id FROM vv_extractions WHERE message_id=?').bind(msg.id).first()).toBeNull();
    const afterMb = await env.DB.prepare('SELECT extraction_retention_seconds FROM vv_mailboxes WHERE id=?').bind(extId).first<{ extraction_retention_seconds: number | null }>();
    expect(afterMb?.extraction_retention_seconds).toBeNull();

    // 3) Migration 0024: vv_mailboxes_custom_ext_retention covers both active and soft-deleted mailboxes.
    for (const pred of ['deleted_at IS NULL', 'deleted_at IS NOT NULL']) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT MIN(extraction_retention_seconds) FROM vv_mailboxes WHERE ${pred} AND extraction_retention_seconds IS NOT NULL`).all<{ detail: string }>();
      expect(plan.results.map(r => r.detail).join(' ')).toContain('vv_mailboxes_custom_ext_retention');
    }
  });
});
