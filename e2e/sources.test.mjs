import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspace } from './local-runtime.mjs';

test('R04/R05 同址双源不自动选择，覆盖、导出与删除按协议隔离', async t => {
  const { api, password } = await workspace(t);
  const address = 'shared@example.com';
  const account = name => [address, name + '-password', 'client-id-123', name + '-refresh'].join('----');
  async function importAccount(source, name) {
    const text = account(name);
    const preview = await api('/' + source + '/import', { body: { text } });
    assert.equal(preview.items[0].status, 'format_valid');
    assert.doesNotMatch(JSON.stringify(preview), /-password|-refresh/);
    const { items } = await api('/' + source + '/import', {
      body: { text, confirm: true, duplicates: 'overwrite' }
    });
    assert.equal(items.length, 1);
    assert.ok(items[0].mailbox_id);
    return items[0].mailbox_id;
  }
  const graph = await importAccount('outlook', 'graph');
  const imap = await importAccount('imap', 'imap');
  assert.notEqual(graph, imap);
  const ambiguous = await api('/code?address=' + address, { status: 409 });
  assert.equal(ambiguous.error.code, 'ambiguous_resource');
  assert.equal(await importAccount('outlook', 'replacement'), graph);
  await api('/auth/reauth', { body: { password } });
  const exportOne = (source, id, status = 200) => api('/' + source + '/export', { body: { ids: [id] }, status });
  await exportOne('imap', graph, 404);
  await exportOne('outlook', imap, 404);
  assert.equal((await exportOne('outlook', graph)).text, account('replacement'));
  await api('/mailboxes/' + graph + '?history=delete', { method: 'DELETE' });
  await exportOne('outlook', graph, 404);
  assert.deepEqual((await api('/outlook/accounts')).items, []);
  assert.equal((await exportOne('imap', imap)).text, account('imap'));
});

test('R03/R10 URL 仅解析本地样本，时间须显式信任，保留地址与跨源凭据受阻', async t => {
  const { api } = await workspace(t);
  const url = 'https://mail.example.com/input';
  const date = new Date(Date.now() - 1000).toISOString();
  const sample = JSON.stringify({ id: 'receipt', date, text: 'Your code is 012345' });
  const preview = body => api('/url-sources/preview', { body: { url, sample, ...body } });
  const untrusted = await preview({});
  assert.equal(untrusted.time_state, 'unknown');
  assert.equal(untrusted.received_at, null);
  const mapping = { mapping: { received_at: 'date' }, trusted_received_at: true };
  const trusted = await preview(mapping);
  assert.equal(trusted.time_state, 'known');
  assert.equal(trusted.received_at, Date.parse(date));
  assert.equal(trusted.extraction.code, '012345');
  const future = await preview({ ...mapping, sample: JSON.stringify({ date: '2099-01-01T00:00:00Z', text: 'code 123456' }) });
  assert.equal(future.time_state, 'future');
  for (const host of ['127.0.0.1', '[::1]', '[3fff::1]', '[5f00::1]', '[::ffff:127.0.0.1]']) {
    const denied = await api('/url-sources/preview', { body: { url: 'https://' + host, sample }, status: 400 });
    assert.equal(denied.error.code, 'url_private_target');
  }
  const created = await api('/url-sources', {
    body: { name: 'Source', url, headers: { Authorization: 'synthetic-header' } }, status: 201
  });
  const path = '/url-sources/' + created.id;
  assert.doesNotMatch(JSON.stringify(await api(path)), /synthetic-header/);
  const change = url => api(path, { method: 'PATCH', body: { url } });
  assert.deepEqual((await change(url + '/two')).config.headers, ['Authorization']);
  await change('https://other.example.com/input');
  assert.deepEqual((await api(path)).config.headers, []);
});

test('R07/R08 HOTP 同键并发仅推进一次，拒绝重复密钥和有损导出', async t => {
  const { api, password } = await workspace(t);
  // RFC 4226 test vector, counters 0 and 1.
  const body = { name: 'account:one', kind: 'hotp', secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' };
  const { id } = await api('/otp/entries', { body, status: 201 });
  assert.equal((await api('/otp/entries', { body, status: 409 })).error.code, 'duplicate_secret');
  const path = '/otp/' + id;
  assert.equal((await api(path, { status: 409 })).error.code, 'hotp_requires_post');
  assert.equal((await api(path + '/next', { body: {}, status: 400 })).error.code, 'idempotency_required');
  const issue = key => api(path + '/next', { body: {}, headers: { 'Idempotency-Key': key } });
  const pair = await Promise.all([issue('operation-one'), issue('operation-one')]);
  assert.deepEqual(pair.map(row => row.replayed).sort(), [false, true]);
  for (const row of pair) {
    assert.equal(row.code, '755224');
    assert.equal(row.counter, 0);
  }
  const list = await api('/otp/entries');
  assert.equal(list.items[0].counter, 1);
  assert.ok(!JSON.stringify(list).includes(body.secret));
  assert.equal((await issue('operation-two')).code, '287082');
  assert.equal((await issue('operation-one')).code, '755224');
  assert.equal((await api('/otp/entries')).items[0].counter, 2);
  const exportBody = { ids: [id], format: '2fauth' };
  assert.equal((await api('/otp/export', { body: exportBody, status: 403 })).error.code, 'reauth_required');
  await api('/auth/reauth', { body: { password } });
  assert.equal((await api('/otp/export', { body: exportBody, status: 400 })).error.code, '2fauth_incompatible_label');
});
