import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { checkGithubRule } from '../scripts/lib/check-github-rule.mjs';
import { workspace } from './local-runtime.mjs';

const mail = (subject, text = 'Your verification code is 012345') =>
  `From: sender@example.test\r\nSubject: ${subject}\r\n\r\n${text}`;

test('R03 同码分别计时，重投、改策略、已读和重解析均不续期', async t => {
  const { api, deliver } = await workspace(t);
  const id = randomUUID(), first = Date.now() - 297000;
  const old = await deliver('clock', mail('first'), { received: first, id });
  const path = '/messages/' + old.message_id;
  const original = await api(path);
  const box = '/mailboxes/' + original.mailbox_id;
  assert.equal(original.expires_at, first + 300000);
  assert.equal((await api(box + '/code')).code, '012345');
  await api(box, { method: 'PATCH', body: { ttl_seconds: 180 } });
  await api(path, { method: 'PATCH', body: { is_read: true } });
  const second = Date.now();
  const fresh = await deliver('clock', mail('second'), { received: second });
  assert.notEqual(fresh.message_id, old.message_id);
  const duplicate = await deliver('clock', mail('first'), { id });
  assert.equal(duplicate.message_id, old.message_id);
  assert.equal(Date.parse(duplicate.received_at), first);
  const parsed = await api(path + '/reextract', { body: {} });
  assert.equal(parsed.received_at, first);
  assert.equal(parsed.expires_at, original.expires_at);
  assert.equal((await api(box + '/code?subject=first')).message_id, old.message_id);
  await delay(Math.max(0, original.expires_at - Date.now()));
  const expired = await api(box + '/code?subject=first');
  assert.ok(Date.parse(expired.server_time) >= original.expires_at);
  assert.equal(expired.status, 'not_found');
  assert.equal(expired.code, null);
  assert.equal((await api(path)).extraction.code, '012345');
  const current = await api('/code?address=clock@example.test&source=domain');
  assert.equal(current.message_id, fresh.message_id);
  assert.equal(current.code, '012345');
  assert.equal(Date.parse(current.expires_at), second + 180000);
});

test('R03/R09 长轮询交付新信，引用与隐藏码不参与，多候选拒绝出码', async t => {
  const { api, deliver } = await workspace(t);
  const { id } = await api('/mailboxes', { body: { prefix: 'waiting' }, status: 201 });
  const path = '/mailboxes/' + id + '/code';
  assert.equal((await api(path)).status, 'not_found');
  const raw = [
    'From: sender@example.test', 'Subject: HTML', 'Content-Type: text/html', '',
    '<p style="display:none">Your code is 987654</p><p>Your code is 012345</p>',
    '<blockquote>Your code is 456789</blockquote>'
  ].join('\r\n');
  const [result, message] = await Promise.all([
    api(path + '?wait=5'), delay(100).then(() => deliver('waiting', raw))
  ]);
  assert.equal(result.message_id, message.message_id);
  assert.equal(result.code, '012345');
  await deliver('waiting', mail('conflict', 'Your code is 111222. Your code is 333444.'));
  const ambiguous = await api(path + '?subject=conflict');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.code, null);
  assert.equal(ambiguous.link, null);
});

test('R01/R05/R06/R12 清理保留撤销窗口，清空与删箱不可复活，拒收给出永久状态', async t => {
  const { api, deliver, password } = await workspace(t);
  const raw = mail('undo'), id = randomUUID();
  const item = await deliver('undo', raw, { id });
  const path = '/messages/' + item.message_id;
  const box = '/mailboxes/' + (await api(path)).mailbox_id;
  const restore = () => api(box + '/messages/restore', { body: { ids: [item.message_id] } });
  assert.equal((await api(path, { method: 'DELETE' })).undo_ms, 60000);
  await api(path, { status: 404 });
  await api('/auth/reauth', { body: { password } });
  const cleanup = () => api('/admin/cleanup', { body: { action: 'scheduled' } });
  assert.equal((await cleanup()).status, 'ok');
  assert.equal((await restore()).restored, 1);
  assert.equal((await api(path)).extraction.code, '012345');
  await api(box + '/messages/delete', { body: { ids: [item.message_id] } });
  await api(box + '/messages?confirm=clear', { method: 'DELETE' });
  assert.equal((await restore()).restored, 0);
  await deliver('undo', raw, { id });
  await deliver('undo', raw);
  await cleanup();
  assert.deepEqual((await api(box + '/messages')).items, []);
  assert.equal((await api('/admin/database')).messages_live, 0);
  await deliver('undo', mail('new'));
  assert.equal((await api(box + '/messages')).items.length, 1);
  await api(box + '?history=delete', { method: 'DELETE' });
  const rejected = await deliver('undo', mail('after'), { status: 422 });
  assert.equal(rejected.permanent, true);
  assert.equal(rejected.code, 'recipient_rejected');
  assert.deepEqual((await api('/mailboxes')).items, []);
});

test('R07 登录后独立重验，受限密钥仅可读授权邮箱，撤销即时生效', async t => {
  const { api, deliver, password, client } = await workspace(t);
  const allowed = await deliver('allowed', mail('allowed'));
  const other = await deliver('other', mail('other'));
  const box = (await api('/messages/' + allowed.message_id)).mailbox_id;
  const body = { name: 'one mailbox', scopes: ['mail:read'], mailbox_ids: [box] };
  assert.equal((await api('/api-keys', { body, status: 403 })).error.code, 'reauth_required');
  await api('/auth/reauth', { body: { password } });
  const { id, key } = await api('/api-keys', { body, status: 201 });
  const script = client({ Authorization: 'Bearer ' + key });
  assert.deepEqual((await script('/mailboxes')).items.map(row => row.id), [box]);
  assert.equal((await script('/mailboxes/' + box + '/code')).message_id, allowed.message_id);
  await script('/code?address=other@example.test', { status: 404 });
  await script('/messages/' + other.message_id, { status: 404 });
  await script('/messages/' + allowed.message_id, { method: 'DELETE', status: 403 });
  await api('/api-keys/' + id, { method: 'DELETE' });
  await script('/mailboxes', { status: 401 });
});

test('R01 同毫秒来信按 50 封有界分页，跨页无重复或遗漏', async t => {
  const { api, deliver } = await workspace(t);
  const received = Date.now() - 1000, ids = [];
  for (let i = 0; i < 51; i++) {
    const item = await deliver('paged', mail('page-' + i), { received });
    ids.push(item.message_id);
  }
  const { mailbox_id } = await api('/messages/' + ids[0]);
  const path = '/mailboxes/' + mailbox_id + '/messages';
  const first = await api(path);
  assert.equal(first.items.length, 50);
  assert.ok(first.next_cursor);
  const second = await api(path + '?cursor=' + encodeURIComponent(first.next_cursor));
  assert.equal(second.items.length, 1);
  assert.equal(second.next_cursor, null);
  assert.deepEqual([...first.items, ...second.items].map(row => row.id).sort(), ids.sort());
});

test('R11 预置和自建规则同列，优先级决定命中，草稿不改变已归档结果', async t => {
  const { api, deliver } = await workspace(t);
  const raw = 'From: no-reply@accounts.google.com\r\nSubject: Login\r\n\r\nG-012345 PIN: ABC123';
  const { message_id } = await deliver('rules', raw);
  const path = '/messages/' + message_id;
  assert.equal((await api(path)).extraction.rule, 'builtin:google');
  const rule = { name: 'PIN', sender: '@accounts.google.com', pattern: 'PIN: ([A-Z0-9]{6})', kind: 'code', priority: 1 };
  const draft = await api('/rules/test', { body: { message_id, rule } });
  assert.equal(draft.saved, false);
  assert.equal(draft.code, 'ABC123');
  assert.equal((await api(path)).extraction.code, '012345');
  const created = await api('/rules', { body: rule, status: 201 });
  const ids = (await api('/rules')).items.map(row => row.id);
  assert.ok(ids.includes(created.id) && ids.includes('builtin:google'));
  const parse = () => api(path + '/reextract', { body: {} });
  assert.equal((await parse()).rule, created.id);
  await api('/rules/builtin:google', { method: 'PATCH', body: { priority: 2 } });
  assert.equal((await parse()).rule, 'builtin:google');
});

test('本地已归档取码 P95 小于 300ms（含回环 HTTP、鉴权与响应解析）', async t => {
  const { api, deliver } = await workspace(t);
  const { message_id } = await deliver('latency', mail('latency'));
  const { mailbox_id } = await api('/messages/' + message_id);
  const samples = [];
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    const result = await api('/mailboxes/' + mailbox_id + '/code');
    samples.push(performance.now() - start);
    assert.equal(result.message_id, message_id);
    assert.equal(result.code, '012345');
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
  t.diagnostic('P95 (' + samples.length + ' reads): ' + p95.toFixed(2) + ' ms');
  assert.ok(p95 < 300, 'P95 = ' + p95 + ' ms');
});

test('容器规则探针在真实 HTTP 上停用再启用 GitHub 规则，保留其他规则', async t => {
  const { api } = await workspace(t);
  const before = await api('/rules');
  const writes = [];
  await checkGithubRule(async (path, options) => {
    if (options) writes.push([options.method, decodeURIComponent(path), options.body.enabled]);
    return { data: await api(path.slice('/api/v1'.length), options) };
  });
  assert.deepEqual(writes, [0, 1].map(value => ['PATCH', '/api/v1/rules/builtin:github', value]));
  assert.deepEqual(await api('/rules'), before);
});
