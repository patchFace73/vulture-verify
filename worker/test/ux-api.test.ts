import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { app } from '../src/worker';
import { sha256 } from '../src/auth/crypto';
import { createDomainMailbox } from '../src/mail/domain';
import { archive } from '../src/mail/archive';
import type { Env, Mailbox } from '../src/types';
const bindings = env as unknown as Env;
const prefix = () => crypto.randomUUID().replaceAll('-', '').slice(0, 20);
async function client(scopes = ['mail:read'], mailboxIds: string[] | null = null) {
  const token = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,mailbox_ids,created_at) VALUES(?,?,?,?,?,?)')
    .bind(crypto.randomUUID(), 'ux', await sha256(token), JSON.stringify(scopes), mailboxIds == null ? null : JSON.stringify(mailboxIds), Date.now()).run();
  return async (path: string) => { const r = await app.request(`https://verify.test/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } }, bindings); return { status: r.status, data: await r.json() as any }; };
}
const mail = (box: Mailbox, id: string, text: string, receivedAt = Date.now()) => archive(bindings, box, { upstreamId: id, receivedAt, raw: new TextEncoder().encode(id),
  parsed: { sender: 'Acme <no-reply@acme.example>', senderAddress: 'no-reply@acme.example', subject: 'code', text, html: '', attachments: [], headers: [] } });
describe('列表行直接取码', () => {
  it('有效期内返回码；过期、无码、停用邮箱都不返回', async () => {
    const box = await createDomainMailbox(bindings, { prefix: prefix() }), request = await client();
    const fresh = await mail(box, 'fresh', 'Your verification code is 482913.');
    const old = await mail(box, 'old', 'Your verification code is 111111.', Date.now() - 600_000);
    const none = await mail(box, 'none', 'Welcome aboard, no code here.');
    const items = (await request(`/mailboxes/${box.id}/messages`)).data.items as any[];
    const byId = Object.fromEntries(items.map(i => [i.id, i]));
    expect(byId[fresh.id]).toMatchObject({ has_valid_code: 1, valid_code: '482913', valid_type: 'numeric' });
    expect(byId[old.id]).toMatchObject({ has_valid_code: 0, valid_code: null });
    expect(byId[none.id]).toMatchObject({ valid_code: null, valid_link: null });
    await env.DB.prepare('UPDATE vv_mailboxes SET enabled=0 WHERE id=?').bind(box.id).run();
    expect(((await request(`/mailboxes/${box.id}/messages`)).data.items as any[]).find(i => i.id === fresh.id).valid_code).toBeNull();
  });
  it('越权的 Key 看不到其他邮箱的列表与码', async () => {
    const box = await createDomainMailbox(bindings, { prefix: prefix() }), other = await createDomainMailbox(bindings, { prefix: prefix() });
    await mail(box, 'scoped', 'Your verification code is 482913.');
    const limited = await client(['mail:read'], [other.id]);
    expect((await limited(`/mailboxes/${box.id}/messages`)).status).toBe(404);
    expect((await limited(`/mailboxes/${box.id}/latest`)).status).toBe(404);
  });
});
describe('新邮件探测与侧栏', () => {
  it('/latest 返回最新邮件 ID 与未读数；新邮件到达后变化；已读后未读数下降', async () => {
    const box = await createDomainMailbox(bindings, { prefix: prefix() }), request = await client(['mail:read', 'mail:manage']);
    expect((await request(`/mailboxes/${box.id}/latest`)).data).toMatchObject({ latest_id: null, latest_received_at: null, unread: 0, server_time: expect.any(String) });
    const first = await mail(box, 'first', 'hello', Date.now() - 1000);
    expect((await request(`/mailboxes/${box.id}/latest`)).data).toMatchObject({ latest_id: first.id, unread: 1 });
    const second = await mail(box, 'second', 'hello again');
    expect((await request(`/mailboxes/${box.id}/latest`)).data).toMatchObject({ latest_id: second.id, unread: 2 });
    await env.DB.prepare('UPDATE vv_messages SET is_read=1 WHERE id=?').bind(first.id).run();
    expect((await request(`/mailboxes/${box.id}/latest`)).data.unread).toBe(1);
  });
  it('邮箱列表带未读数与最近来信时间；删除的邮件不计入', async () => {
    const box = await createDomainMailbox(bindings, { prefix: prefix() }), idle = await createDomainMailbox(bindings, { prefix: prefix() }), request = await client();
    const t = Date.now() - 5000, a = await mail(box, 'a', 'x', t), b = await mail(box, 'b', 'y', t + 1000);
    await env.DB.prepare('UPDATE vv_messages SET deleted_at=? WHERE id=?').bind(Date.now(), b.id).run();
    const items = (await request('/mailboxes?source=domain')).data.items as any[];
    expect(items.find(i => i.id === box.id)).toMatchObject({ unread: 1, last_received_at: a.received_at });
    expect(items.find(i => i.id === idle.id)).toMatchObject({ unread: 0, last_received_at: null });
  });
});
