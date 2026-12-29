import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractPlainFile, sealFiles, unsealToFile } from '../scripts/cloudflare-backup-format.mjs';
import { localRuntime, workspace } from './local-runtime.mjs';

test('R02 旧库健康检查拒绝就绪，补齐本地迁移后才通过', async t => {
  const { root, env, start, stop, request } = await localRuntime(t);
  const directory = join(root, 'previous');
  const files = (await readdir(env.MIGRATIONS_DIR)).filter(name => name.endsWith('.sql')).sort();
  const required = files.pop();
  await mkdir(directory);
  for (const name of files) await copyFile(join(env.MIGRATIONS_DIR, name), join(directory, name));
  const data = join(root, 'upgrade');
  await start({ DATA_DIR: data, MIGRATIONS_DIR: directory });
  const behind = await (await request('/health', {}, 503)).json();
  assert.equal(behind.status, 'schema_behind');
  assert.equal(behind.required, required);
  assert.equal(behind.applied, files.at(-1));
  await stop();
  await start({ DATA_DIR: data });
  assert.equal((await (await request('/health', {})).json()).status, 'ok');
});

test('R02/R08/R12 本地维护、加密快照、空实例恢复后原文与 HOTP 发行记录一致', async t => {
  const { api, root, env, login, start, stop, deliver, cli, request } = await workspace(t);
  const raw = 'From: sender@example.test\r\nSubject: Recovery\r\n\r\nYour code is 001122';
  const message = await deliver('backup', raw);
  const { id } = await api('/otp/entries', {
    body: { name: 'recover', kind: 'hotp', secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' }, status: 201
  });
  const issue = (client, key) => client('/otp/' + id + '/next', { body: {}, headers: { 'Idempotency-Key': key } });
  assert.equal((await issue(api, 'before-backup')).code, '755224');
  await stop();
  await start({ MAINTENANCE_MODE: 'true' });
  assert.equal((await (await request('/health', {})).json()).status, 'maintenance');
  assert.equal((await deliver('offline', raw, { status: 503 })).error.code, 'maintenance');
  await stop();

  // Use the project's authenticated archive format around the Node CLI snapshot.
  // No Cloudflare descriptors, credentials or production data enter this test.
  const snapshot = join(root, 'snapshot'), archive = join(root, 'local.vvbk');
  const key = randomBytes(32), plain = join(root, 'plain'), restored = join(root, 'restored');
  cli('backup', snapshot);
  const manifest = JSON.parse(await readFile(join(snapshot, 'manifest.json'), 'utf8'));
  const names = ['manifest.json', ...manifest.files.map(file => file.path)];
  await sealFiles(names.map(name => ({ name, path: join(snapshot, name) })), archive, key);
  await rm(snapshot, { recursive: true });
  await assert.rejects(unsealToFile(archive, plain, randomBytes(32)));
  await unsealToFile(archive, plain, key);
  await extractPlainFile(plain, restored);
  assert.throws(() => cli('restore', restored), /Restore destination must be empty/);
  env.DATA_DIR = join(root, 'empty');
  const database = join(restored, 'verify.sqlite');
  const bytes = await readFile(database);
  const corrupt = Buffer.from(bytes);
  corrupt[0] ^= 1;
  await writeFile(database, corrupt);
  assert.throws(() => cli('restore', restored), /Backup checksum mismatch/);
  await writeFile(database, bytes);
  cli('restore', restored);
  await start();
  const recovered = await login();
  const { items } = await recovered('/mailboxes');
  assert.deepEqual(items.map(item => item.address), ['backup@example.test']);
  assert.equal((await recovered('/mailboxes/' + items[0].id + '/code')).message_id, message.message_id);
  const original = await recovered('/messages/' + message.message_id + '/raw', { raw: true });
  assert.equal(original, raw);
  const replay = await issue(recovered, 'before-backup');
  assert.equal(replay.replayed, true);
  assert.equal(replay.code, '755224');
  assert.equal((await issue(recovered, 'after-restore')).code, '287082');
});
