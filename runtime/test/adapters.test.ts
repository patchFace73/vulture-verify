import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { SqliteDatabase } from '../src/sqlite';
import { FileBucket } from '../src/objects';
import { dataLock } from '../src/config';
import { createBackup, restoreBackup } from '../src/backup';
import { pinnedAddresses } from '../src/url-transport';
import { encrypt, decrypt } from '../../worker/src/auth/crypto';
import { createEntry, advanceHotp, totpCode } from '../../worker/src/otp/service';
import { ingest } from '../src/ingest';
import { archive, messageBody } from '../../worker/src/mail/archive';
import { cleanup, deleteMailbox } from '../../worker/src/mail/cleanup';
import { createDomainMailbox } from '../../worker/src/mail/domain';
import { localCode } from '../../worker/src/mail/query';
import { rateLimit } from '../../worker/src/auth/access';
import type { Env, Principal } from '../../worker/src/types';
const migrations = resolve('../db/migrations'), key = '1'.repeat(64), secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const owner: Principal = { kind: 'owner', id: 'owner', scopes: ['mail:read','mail:manage','otp:read','otp:manage','otp:advance'], mailboxIds: null };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'vv-runtime-')); const store = join(root, 'store'); await mkdir(store);
  const database = new SqliteDatabase(join(store, 'verify.sqlite')); database.migrate(migrations);
  const bucket = new FileBucket(join(store, 'objects')); await bucket.init();
  const env: Env = { DB: database as unknown as D1Database, BUCKET: bucket as unknown as R2Bucket, MASTER_KEY: key, APP_ORIGIN: 'http://127.0.0.1:3000', DOMAINS: ['example.com'], CATCH_ALL: 'create' };
  return { root, database, bucket, env, async dispose() { database.close(); await rm(root, { recursive: true, force: true }); } };
}
test('rate limiter caps concurrent admissions and rejected attempts make zero SQLite changes', async () => {
  const f = await fixture();
  try {
    // Stay in a long fixed window to avoid wall-clock boundary flakiness.
    const attempt = () => rateLimit(f.env, 'quota-regression', 5, 86400 * 365);
    const results = await Promise.allSettled(Array.from({length: 50}, attempt));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 5);
    const before = f.database.handle.prepare('SELECT total_changes() n').get()!.n;
    for (let i = 0; i < 100; i++) await assert.rejects(attempt(), {code: 'rate_limited'});
    assert.equal(f.database.handle.prepare('SELECT total_changes() n').get()!.n, before);
    assert.equal(await f.database.prepare("SELECT count FROM vv_rate_limits WHERE key='quota-regression'").first('count'), 5);
  } finally { await f.dispose(); }
});
test('SQLite batch rollback, CAS, RETURNING and migration drift', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.database.batch([f.database.prepare("INSERT INTO vv_settings VALUES('transaction','1')"), f.database.prepare("INSERT INTO vv_settings VALUES('transaction','2')")]));
    assert.equal(await f.database.prepare("SELECT value FROM vv_settings WHERE key='transaction'").first(), null);
    const cas = await f.database.prepare("UPDATE vv_settings SET value='180' WHERE key='mail_ttl_seconds' AND value='300' RETURNING value").first<{ value: string }>(); assert.equal(cas?.value, '180');
    assert.equal(await f.database.prepare("UPDATE vv_settings SET value='300' WHERE key='mail_ttl_seconds' AND value='300' RETURNING value").first(), null);
    f.database.migrate(migrations);
    f.database.handle.prepare("UPDATE vv_runtime_migrations SET sha256='changed' WHERE name='0001_verify.sql'").run(); assert.throws(() => f.database.migrate(migrations), /changed/);
  } finally { await f.dispose(); }
});
test('Filesystem object path isolation, persistence and corruption detection', async () => {
  const f = await fixture();
  try {
    const objectKey = '../../outside/秘密'; await f.bucket.put(objectKey, new TextEncoder().encode('complete body'), { httpMetadata: { contentType: 'text/plain' } });
    const reopened = new FileBucket(f.bucket.directory); assert.equal(await (await reopened.get(objectKey))!.text(), 'complete body');
    assert.equal((await reopened.get(objectKey))!.httpMetadata.contentType, 'text/plain');
    const bytes = await readFile(f.bucket.path(objectKey)); bytes[bytes.length - 1] ^= 1; await writeFile(f.bucket.path(objectKey), bytes); await assert.rejects(reopened.get(objectKey), /Corrupt/);
    await reopened.delete(objectKey); await reopened.delete(objectKey); assert.equal(await reopened.get(objectKey), null);
  } finally { await f.dispose(); }
});
test('Kernel data lock refuses a second owner and releases without stale state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vv-lock-')); try { const release = dataLock(root); assert.throws(() => dataLock(root), /busy/); release(); dataLock(root)(); } finally { await rm(root, { recursive: true, force: true }); }
});
test('Pinned DNS rejects mixed public/private records and never substitutes new resolution', async () => {
  let queries = 0;
  const result = await pinnedAddresses('mail.public.org', Date.now() + 1000, async () => { queries++; return [{ address: '1.1.1.1', family: 4 }]; });
  assert.equal(result[0].address, '1.1.1.1'); assert.equal(queries, 1);
  await assert.rejects(pinnedAddresses('mail.public.org', Date.now() + 1000, async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }]), /内网/);
  await assert.rejects(pinnedAddresses('::ffff:127.0.0.1', Date.now() + 1000), /内网/);
});
test('SQLite HOTP atomic concurrent idempotency and independent issuance', async () => {
  const f = await fixture(); try {
    const entry = await createEntry(f.env, owner, { name: 'HOTP', kind: 'hotp', secret });
    const results = await Promise.all(Array.from({ length: 8 }, () => advanceHotp(f.env, owner, entry.id, 'same-request-0001')));
    assert.ok(results.every(result => result.code === '755224' && result.counter === 0));
    const next = await advanceHotp(f.env, owner, entry.id, 'next-request-0002'); assert.equal(next.code, '287082'); assert.equal(next.counter, 1);
  } finally { await f.dispose(); }
});
test('Trusted ingestion authentication, retry receipt and conflict checks', async () => {
  const f = await fixture(); const received = Date.now() - 10000;
  const request = (date: number, body = 'From: sender@example.com\r\nSubject: Test\r\n\r\nYour code is 654321', token = key) => new Request('https://app.example/internal/ingest', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'alice@example.com', 'X-Delivery-Id': 'synthetic-delivery-0001', 'X-Received-At': String(date) }, body });
  try {
    await assert.rejects(ingest(request(received, undefined, 'wrong'), f.env, key), /凭据/);
    const first = await (await ingest(request(received), f.env, key)).json() as any;
    const retry = await (await ingest(request(Date.now()), f.env, key)).json() as any;
    assert.equal(first.message_id, retry.message_id); assert.equal(first.received_at, retry.received_at);
    await assert.rejects(ingest(request(received, 'changed'), f.env, key), /变化/);
    const result = await localCode(f.env, (await f.env.DB.prepare('SELECT id FROM vv_mailboxes').first<{ id: string }>())!.id, {}); assert.equal(result.code, '654321');
  } finally { await f.dispose(); }
});
test('Full offline recovery preserves encrypted credentials, MIME, large body, attachments, OTP and HOTP replay', async () => {
  const f = await fixture(), backupPath = join(f.root, 'backup'), restorePath = join(f.root, 'restored');
  let restored: SqliteDatabase | undefined;
  try {
    const credential = await encrypt('synthetic-refresh-token', key, 'credential:fixture');
    await f.env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)').bind('fixture', credential, Date.now()).run();
    const hotp = await createEntry(f.env, owner, { name: 'HOTP restore', kind: 'hotp', secret });
    // Same RFC test secret for both entries: the duplicate guard must be bypassed explicitly.
    const totp = await createEntry(f.env, owner, { name: 'TOTP restore', kind: 'totp', secret, digits: 8, period: 30 }, { allowDuplicate: true });
    const before = await totpCode(f.env, owner, totp.id, 59000); assert.equal(before.code, '94287082');
    await advanceHotp(f.env, owner, hotp.id, 'restore-request-01');
    const raw = 'From: sender@example.com\r\nSubject: Recovery\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=vv\r\n\r\n--vv\r\nContent-Type: text/plain\r\n\r\nYour code is 654321\r\n' + 'Full retained body '.repeat(5000) + '\r\n--vv\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="test.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAQIDBA==\r\n--vv--';
    const response = await ingest(new Request('https://app.example/internal/ingest', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'restore@example.com', 'X-Delivery-Id': 'synthetic-restore-0001', 'X-Received-At': String(Date.now() - 1000) }, body: raw }), f.env, key);
    const message = await response.json() as any;
    await createBackup(f.database, f.bucket.directory, backupPath, { domains: f.env.DOMAINS, catch_all: f.env.CATCH_ALL });
    await restoreBackup(backupPath, restorePath); restored = new SqliteDatabase(join(restorePath, 'store/verify.sqlite')); restored.migrate(migrations);
    const bucket = new FileBucket(join(restorePath, 'store/objects')); const env = { ...f.env, DB: restored as unknown as D1Database, BUCKET: bucket as unknown as R2Bucket };
    const recovered = await env.DB.prepare('SELECT encrypted FROM vv_credentials WHERE id=?').bind('fixture').first<{ encrypted: string }>(); assert.equal(await decrypt(recovered!.encrypted, key, 'credential:fixture'), 'synthetic-refresh-token');
    const row = await env.DB.prepare('SELECT * FROM vv_messages WHERE id=?').bind(message.message_id).first<any>(); assert.ok(row.body_key); assert.equal(await (await bucket.get(row.raw_key))!.text(), raw);
    assert.ok((await messageBody(env, row)).text.includes('Full retained body '.repeat(5000)));
    const attachment = await env.DB.prepare("SELECT key FROM vv_objects WHERE message_id=? AND kind='attachment'").bind(row.id).first<{ key: string }>(); assert.deepEqual(new Uint8Array(await (await bucket.get(attachment!.key))!.arrayBuffer()), new Uint8Array([1,2,3,4]));
    assert.equal((await totpCode(env, owner, totp.id, 59000)).code, before.code);
    const replay = await advanceHotp(env, owner, hotp.id, 'restore-request-01'); assert.equal(replay.code, '755224'); assert.equal(replay.replayed, true);
    assert.equal((await advanceHotp(env, owner, hotp.id, 'restore-request-02')).code, '287082');
    assert.equal((await localCode(env, row.mailbox_id, {})).code, '654321');
    await assert.rejects(decrypt(recovered!.encrypted, '2'.repeat(64), 'credential:fixture'));
    await assert.rejects(restoreBackup(backupPath, restorePath), /empty/);
  } finally { restored?.close(); await f.dispose(); }
});
test('Restore rejects tampering before installing a database', async () => {
  const f = await fixture(); try {
    const path = join(f.root, 'backup'); await createBackup(f.database, f.bucket.directory, path, { domains: [], catch_all: 'reject' });
    await writeFile(join(path, 'verify.sqlite'), 'corrupt'); await assert.rejects(restoreBackup(path, join(f.root, 'restored')), /Invalid backup/);
  } finally { await f.dispose(); }
});
test('SQLite retention drains successive batches, removes file objects and leaves immutable tombstones without idle rewrites', async () => {
  const f = await fixture();
  try {
    const now = Date.now(), b = await createDomainMailbox(f.env, { prefix: 'retention' });
    await f.env.DB.prepare("UPDATE vv_mailboxes SET retention_mode='days',retention_days=1 WHERE id=?").bind(b.id).run();
    const incoming = { upstreamId: 'expired-file', receivedAt: now - 2 * 86400000,
      raw: new TextEncoder().encode('Synthetic retained MIME'), parsed: { sender: 'sender', senderAddress: 'sender@example.com', subject: 'Retention', text: 'code 001122', html: '', headers: [], attachments: [] } };
    const original = await archive(f.env, b, incoming);
    await f.env.DB.prepare('UPDATE vv_messages SET created_at=? WHERE id=?').bind(now - 2 * 86400000, original.id).run();
    const insert = f.database.handle.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,text_body,parse_status,created_at) VALUES(?,?,?,'domain','sender','sender@example.com','subject','summary',?,300,?,'retained body','ok',?)");
    for (let i = 0; i < 51; i++) insert.run(`retention-${i}`, b.id, `retention-${i}`, incoming.receivedAt, incoming.receivedAt + 300000, incoming.receivedAt);
    f.database.handle.exec('CREATE TABLE test_message_updates(id TEXT); CREATE TRIGGER test_message_update AFTER UPDATE ON vv_messages BEGIN INSERT INTO test_message_updates VALUES(NEW.id); END;');
    const pending = async () => (await f.env.DB.prepare('SELECT count(*) AS n FROM vv_messages WHERE deleted_at IS NULL').first<{ n: number }>())!.n;
    await cleanup(f.env, now); assert.equal(await pending(), 2);
    await cleanup(f.env, now + 1000); assert.equal(await pending(), 0);
    assert.equal(await f.bucket.get(original.raw_key!), null);
    assert.equal((await f.env.DB.prepare('SELECT count(*) AS n FROM vv_objects').first<{ n: number }>())!.n, 0);
    assert.equal((await f.env.DB.prepare('SELECT count(*) AS n FROM vv_cleanup_jobs').first<{ n: number }>())!.n, 0);
    f.database.handle.exec('DELETE FROM test_message_updates');
    await cleanup(f.env, now + 2000);
    assert.equal((await f.env.DB.prepare('SELECT count(*) AS n FROM test_message_updates').first<{ n: number }>())!.n, 0);
    const retry = await archive(f.env, b, { ...incoming, receivedAt: now });
    assert.equal(retry.id, original.id); assert.equal(retry.received_at, original.received_at); assert.equal(retry.expires_at, original.expires_at);
    assert.ok(retry.deleted_at); assert.equal(retry.text_body, null); assert.equal(await pending(), 0);
    assert.equal(await f.bucket.get(original.raw_key!), null);
  } finally { await f.dispose(); }
});
for (const fault of ['message', 'cleanup_job']) test(`SQLite mailbox deletion rolls back on ${fault} failure and retries with file cleanup`, async () => {
  const f = await fixture();
  try {
    const b = await createDomainMailbox(f.env, { prefix: 'deleteatomic' });
    const other = await createDomainMailbox(f.env, { prefix: 'keepother' });
    const incoming = { upstreamId: 'delete-first', receivedAt: Date.now() - 1000,
      raw: new TextEncoder().encode('Synthetic MIME'), parsed: { sender: 'sender', senderAddress: 'sender@example.com', subject: 'Deletion',
        text: 'code 001122 ' + 'Full retained body '.repeat(5000), html: '', headers: [],
        attachments: [{ filename: 'test.bin', mimeType: 'application/octet-stream', disposition: 'attachment', content: new Uint8Array([1, 2, 3, 4]) }] } };
    const first = await archive(f.env, b, incoming);
    const second = await archive(f.env, b, { ...incoming, upstreamId: 'delete-second' });
    const untouched = await archive(f.env, other, { ...incoming, upstreamId: 'keep' });
    assert.ok(first.body_key);
    const snapshot = async () => {
      const result = [];
      for (const table of ['vv_mailboxes', 'vv_messages', 'vv_extractions', 'vv_objects', 'vv_cleanup_jobs']) result.push((await f.env.DB.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()).results);
      return result;
    };
    const before = await snapshot();
    const keys = (await f.env.DB.prepare('SELECT key FROM vv_objects WHERE message_id IN (?,?) ORDER BY key').bind(first.id, second.id).all<{ key: string }>()).results;
    assert.equal(keys.length, 6);
    f.database.handle.exec(fault === 'message'
      ? "CREATE TRIGGER test_delete_failure BEFORE UPDATE OF deleted_at ON vv_messages BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END;"
      : "CREATE TRIGGER test_delete_failure BEFORE INSERT ON vv_cleanup_jobs BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END;");
    await assert.rejects(deleteMailbox(f.env, b.id, 'delete'), /synthetic delete failure/);
    assert.deepEqual(await snapshot(), before);
    for (const k of keys) assert.notEqual(await f.bucket.get(k.key), null);
    f.database.handle.exec('DROP TRIGGER test_delete_failure');
    await deleteMailbox(f.env, b.id, 'delete');
    const tombstone = await f.env.DB.prepare('SELECT enabled,deleted_at FROM vv_mailboxes WHERE id=?').bind(b.id).first<any>();
    assert.equal(tombstone.enabled, 0); assert.ok(tombstone.deleted_at);
    for (const m of [first, second]) {
      const row = await f.env.DB.prepare('SELECT received_at,created_at,ttl_seconds,expires_at,deleted_at FROM vv_messages WHERE id=?').bind(m.id).first<any>();
      assert.equal(row.deleted_at, tombstone.deleted_at);
      for (const field of ['received_at', 'created_at', 'ttl_seconds', 'expires_at'] as const) assert.equal(row[field], m[field]);
      assert.equal(await f.env.DB.prepare('SELECT * FROM vv_extractions WHERE message_id=?').bind(m.id).first(), null);
    }
    assert.deepEqual((await f.env.DB.prepare('SELECT key FROM vv_cleanup_jobs ORDER BY key').all()).results, keys);
    await cleanup(f.env);
    for (const k of keys) assert.equal(await f.bucket.get(k.key), null);
    assert.equal((await f.env.DB.prepare('SELECT count(*) AS n FROM vv_cleanup_jobs').first<any>()).n, 0);
    assert.equal((await f.env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE id=?').bind(untouched.id).first<any>()).deleted_at, null);
    assert.notEqual(await f.bucket.get(untouched.raw_key!), null);
    await deleteMailbox(f.env, other.id, 'keep');
    await cleanup(f.env);
    assert.equal((await f.env.DB.prepare('SELECT deleted_at FROM vv_messages WHERE id=?').bind(untouched.id).first<any>()).deleted_at, null);
    assert.notEqual(await f.bucket.get(untouched.raw_key!), null);
  } finally { await f.dispose(); }
});
test('FileBucket head/list + /internal/ingest returns 422 on permanent rejection without leaking delivery receipts', async () => {
  const f = await fixture();
  try {
    await f.bucket.put('alpha/1', new TextEncoder().encode('hello'), { httpMetadata: { contentType: 'text/plain' } });
    await f.bucket.put('alpha/2', new TextEncoder().encode('world'));
    await f.bucket.put('beta/1', new TextEncoder().encode('other'));
    assert.deepEqual(await f.bucket.head('alpha/1'), { key: 'alpha/1', size: 5, httpMetadata: { contentType: 'text/plain' } });
    assert.equal(await f.bucket.head('missing'), null);
    const listed = await f.bucket.list({ prefix: 'alpha/' });
    assert.deepEqual(listed.objects.map(o => o.key), ['alpha/1', 'alpha/2']);
    assert.equal(listed.truncated, false);
    const token = 'a'.repeat(64);
    const rejectEnv = { ...f.env, CATCH_ALL: 'reject' as const };
    const req = new Request('http://localhost/internal/ingest', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'unknown@example.com', 'X-Envelope-From': 'sender@example.org', 'X-Delivery-Id': 'reject-delivery-0001', 'X-Received-At': String(Date.now()) },
      body: 'From: sender@example.org\r\nSubject: Test\r\n\r\n123456'
    });
    const res = await ingest(req, rejectEnv, token);
    assert.equal(res.status, 422);
    const payload = await res.json() as any;
    assert.equal(payload.status, 'rejected'); assert.equal(payload.permanent, true); assert.equal(payload.code, 'recipient_rejected');
    assert.equal(payload.smtp_reason, 'No such mailbox');
    assert.equal((await f.env.DB.prepare('SELECT count(*) AS n FROM vv_ingest_deliveries').first<any>()).n, 0);
  } finally { await f.dispose(); }
});
test('SqliteStatement.first executes full multi-row RETURNING write and fetchPinned falls back past IPv6 timeout', async () => {
  const f = await fixture();
  try {
    await f.database.prepare('CREATE TABLE t(id TEXT PRIMARY KEY, flag INTEGER)').run();
    await f.database.prepare("INSERT INTO t VALUES('a',0),('b',0),('c',0)").run();
    const first = await f.database.prepare('UPDATE t SET flag=1 WHERE flag=0 RETURNING id').first<{ id: string }>();
    assert.ok(first?.id);
    const remaining = await f.database.prepare('SELECT count(*) AS n FROM t WHERE flag=0').first<{ n: number }>();
    assert.equal(remaining?.n, 0);
    const { fetchPinned } = await import('../src/url-transport');
    const { AppError } = await import('../../worker/src/errors');
    const seen: string[] = [];
    const res = await fetchPinned(
      new URL('https://dual.example.test/mail'),
      new Headers(),
      new AbortController().signal,
      Date.now() + 5000,
      [{ address: '2606:4700::1', family: 6 }, { address: '93.184.215.14', family: 4 }],
      async (_url, target) => {
        seen.push(target.address);
        if (target.family === 6) throw new AppError('upstream_timeout', '上游请求超时', 504);
        return new Response('ok');
      }
    );
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['2606:4700::1', '93.184.215.14']);
  } finally { await f.dispose(); }
});
test('url-transport 304+gzip 不崩溃；FileBucket 并发 ensureIndex 不丢变更；empty batch 抛错与 close 容错；loadRuntime migrate:false 与 IPv6 代理规范化', async () => {
  const http = await import('node:http');
  const { fetchPinned } = await import('../src/url-transport');
  const srv = http.createServer((_req, res) => {
    res.writeHead(304, { 'Content-Encoding': 'gzip' });
    res.end();
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  try {
    const port = (srv.address() as { port: number }).port;
    const res = await fetchPinned(new URL(`http://127.0.0.1:${port}/x`), new Headers(), new AbortController().signal, Date.now() + 5000, [{ address: '127.0.0.1', family: 4 }]);
    assert.equal(res.status, 304);
    assert.equal(res.body, null);
  } finally { srv.close(); }

  const f = await fixture();
  try {
    await f.bucket.put('seed/1', new TextEncoder().encode('seed'));
    await f.bucket.put('seed/del', new TextEncoder().encode('gone'));
    const reopened = new FileBucket(f.bucket.directory);
    const [listed] = await Promise.all([
      reopened.list({ prefix: 'seed/' }),
      reopened.put('seed/2', new TextEncoder().encode('new')),
      reopened.delete('seed/del')
    ]);
    assert.ok(listed);
    const after = await reopened.list({ prefix: 'seed/' });
    const keys = after.objects.map(o => o.key).sort();
    assert.deepEqual(keys, ['seed/1', 'seed/2']);

    await assert.rejects(f.database.batch([]), /empty/i);

    const { loadRuntime } = await import('../src/config');
    const emptyRoot = await mkdtemp(join(tmpdir(), 'vv-nomig-'));
    await writeFile(join(emptyRoot, 'master'), key, { mode: 0o600 });
    const prevEnv = { ...process.env };
    try {
      process.env.DATA_DIR = join(emptyRoot, 'data');
      process.env.MASTER_KEY_FILE = join(emptyRoot, 'master');
      process.env.APP_ORIGIN = 'http://127.0.0.1:3000';
      process.env.DOMAINS = '["example.com"]';
      process.env.MIGRATIONS_DIR = migrations;
      const loaded = await loadRuntime({ migrate: false });
      try {
        const tbl = loaded.database.handle.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vv_runtime_migrations'").get();
        assert.equal(tbl, undefined);
      } finally { loaded.close(); }
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in prevEnv)) delete process.env[k];
      Object.assign(process.env, prevEnv);
      await rm(emptyRoot, { recursive: true, force: true });
    }

    const { normalizeIp } = await import('../../worker/src/sources/url-http');
    assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(normalizeIp('2001:0db8::1'), '2001:db8::1');
    assert.equal(normalizeIp('not-an-ip'), null);
  } finally {
    const origExec = f.database.handle.exec.bind(f.database.handle);
    f.database.handle.exec = (sql: string) => {
      if (sql.includes('wal_checkpoint')) throw new Error('busy');
      return origExec(sql);
    };
    assert.doesNotThrow(() => f.database.close());
    assert.throws(() => f.database.handle.prepare('SELECT 1'), /not open/i);
    await rm(f.root, { recursive: true, force: true });
  }
});

test('url-transport 正文读取超时返回 504 upstream_timeout 且 secretFile 支持符号链接 Secret 文件', async () => {
  const http = await import('node:http');
  const { symlink } = await import('node:fs/promises');
  const { fetchPinned } = await import('../src/url-transport');
  const { secretFile } = await import('../src/config');
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial');
    // Hold response body open until client timeout fires.
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  try {
    const port = (srv.address() as { port: number }).port;
    const response = await fetchPinned(new URL(`http://127.0.0.1:${port}/slow`), new Headers(), new AbortController().signal, Date.now() + 200, [{ address: '127.0.0.1', family: 4 }]);
    await assert.rejects(response.text(), (err: any) => err?.code === 'upstream_timeout' && err?.status === 504);
  } finally { srv.closeAllConnections?.(); srv.close(); }

  const cancelSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('chunk-1');
    setTimeout(() => {
      if (!res.destroyed) { res.write('late-chunk'); res.end(); }
    }, 30);
  });
  cancelSrv.listen(0, '127.0.0.1');
  await once(cancelSrv, 'listening');
  try {
    const port = (cancelSrv.address() as { port: number }).port;
    const response = await fetchPinned(new URL(`http://127.0.0.1:${port}/stream`), new Headers(), new AbortController().signal, Date.now() + 2000, [{ address: '127.0.0.1', family: 4 }]);
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, 60));
  } finally { cancelSrv.closeAllConnections?.(); cancelSrv.close(); }

  const dir = await mkdtemp(join(tmpdir(), 'vv-symlink-secret-'));
  try {
    const real = join(dir, 'real_secret'), link = join(dir, 'mounted_secret');
    await writeFile(real, 'a'.repeat(64), { mode: 0o600 });
    await symlink(real, link);
    process.env.VV_TEST_SECRET_LINK = link;
    assert.equal(secretFile('VV_TEST_SECRET_LINK'), 'a'.repeat(64));
  } finally {
    delete process.env.VV_TEST_SECRET_LINK;
    await rm(dir, { recursive: true, force: true });
  }
});

test('withinDeadline 到期调用 cancel 并吞掉迟到拒绝；握手后恢复完整正文预算；createBackup 已存在目录报错；ingest 并发重投幂等', async () => {
  const { withinDeadline } = await import('../../worker/src/sources/http');
  const { createBackup } = await import('../src/backup');
  const { fetchPinned } = await import('../src/url-transport');
  const { ingest } = await import('../src/ingest');
  const http = await import('node:http');

  // 1) withinDeadline remaining <= 0 calls cancel and suppresses late rejection.
  let cancelled = false, lateReject!: (e: Error) => void;
  const late = new Promise<string>((_res, rej) => { lateReject = rej; });
  await assert.rejects(withinDeadline(late, Date.now() - 1, () => { cancelled = true; }), (err: any) => err?.code === 'upstream_timeout');
  assert.equal(cancelled, true);
  lateReject(new Error('late rejection must not crash process'));
  await new Promise(resolve => setImmediate(resolve));

  // 2) After TCP connect, body transfer gets fullDeadline (not 1/N attempt deadline).
  const bodySrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    setTimeout(() => { res.end('completed-with-full-deadline'); }, 220);
  });
  bodySrv.listen(0, '127.0.0.1');
  await once(bodySrv, 'listening');
  try {
    const port = (bodySrv.address() as { port: number }).port;
    const response = await fetchPinned(
      new URL(`http://127.0.0.1:${port}/ok`),
      new Headers(),
      new AbortController().signal,
      Date.now() + 380,
      [{ address: '127.0.0.1', family: 4 }, { address: '127.0.0.2', family: 4 }]
    );
    assert.equal(await response.text(), 'completed-with-full-deadline');
  } finally { bodySrv.closeAllConnections?.(); bodySrv.close(); }

  // 3) createBackup refuses an existing directory.
  const f = await fixture();
  try {
    const existing = join(f.root, 'exists');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(existing);
    await assert.rejects(createBackup(f.database, f.bucket.directory, existing, { domains: ['example.com'], catch_all: 'create' }), /Backup destination already exists/);

    // 4) Concurrent duplicate X-Delivery-Id on a now-disabled mailbox returns idempotent 200 ok.
    const raw = new TextEncoder().encode('From: a@example.com\r\nSubject: Idem\r\n\r\ncode 123456');
    const reqInit = () => new Request('http://127.0.0.1/internal/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + '2'.repeat(64), 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'race@example.com', 'X-Delivery-Id': 'ingest-race-0001', 'X-Received-At': String(Date.now()) },
      body: raw
    });
    const first = await ingest(reqInit(), f.env, '2'.repeat(64));
    assert.equal(first.status, 200);
    await f.database.prepare("UPDATE vv_mailboxes SET enabled=0 WHERE address='race@example.com'").run();
    const racedDb = new Proxy(f.database, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (sql.includes('SELECT * FROM vv_ingest_deliveries')) {
              return new Proxy(stmt, { get(s, k) { if (k === 'first') return async () => null; return Reflect.get(s, k); } });
            }
            return stmt;
          };
        }
        return Reflect.get(target, prop);
      }
    });
    const dup = await ingest(reqInit(), { ...f.env, DB: racedDb as unknown as D1Database }, '2'.repeat(64));
    assert.equal(dup.status, 200);
    const firstJson = await first.json() as any;
    const dupJson = await dup.json() as any;
    assert.equal(dupJson.status, 'ok');
    assert.equal(dupJson.message_id, firstJson.message_id);
    assert.equal(dupJson.received_at, firstJson.received_at);

    // 5) Bridge dead revival (T2 > T1) against Node ingest holding T1 returns deduplicated: true so Bridge marks delivered.
    const t1 = Date.now() - 120_000, t2 = Date.now() - 10_000;
    const reqAt = (ts: number) => new Request('http://127.0.0.1/internal/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + '2'.repeat(64), 'Content-Type': 'message/rfc822', 'X-Envelope-To': 'revive@example.com', 'X-Delivery-Id': 'ingest-revive-001', 'X-Received-At': String(ts) },
      body: raw
    });
    const firstRev = await ingest(reqAt(t1), f.env, '2'.repeat(64));
    assert.equal(firstRev.status, 200);
    const secondRev = await ingest(reqAt(t2), f.env, '2'.repeat(64));
    assert.equal(secondRev.status, 200);
    const secondRevJson = await secondRev.json() as any;
    assert.equal(secondRevJson.deduplicated, true);
    assert.equal(secondRevJson.received_at, new Date(t1).toISOString());
  } finally { await f.dispose(); }
});
