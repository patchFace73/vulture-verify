import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sealArchive, packEntries } from './cloudflare-backup-format.mjs';
import { guardedMigration } from './guarded-migration.mjs';

for (const failure of ['before', 'short', 'after', 'backup', 'signal', 'missing', 'plain', 'changed', 'migration', 'none']) {
  test('离线迁移门禁 ' + failure, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vv-drain-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const destination = join(dir, 'test.vvbk');
    let elapsed = 0, checks = 0;
    const commands = [];
    const task = guardedMigration({ source: 'local', key: 'test-key', destination }, {
      check() {
        if (['before', 'after', 'changed'][checks++] === failure) throw new Error('maintenance lost');
      },
      now: () => elapsed,
      sleep(ms) { assert.equal(checks, 1); assert.ok(ms >= 120000); elapsed = failure === 'short' ? 119999 : ms; },
      execute(script, args) {
        commands.push(script);
        assert.ok(elapsed >= 120000);
        if (script === 'cloudflare-backup.mjs') {
          assert.equal(checks, 2);
          assert.deepEqual(args, ['--source', 'local', '--key-file', 'test-key', '--destination', destination]);
          const plain = packEntries({ 'manifest.json': Buffer.alloc(80) });
          if (failure !== 'missing') writeFileSync(destination, failure === 'plain' ? plain : sealArchive(plain, randomBytes(32)));
          return failure === 'backup' ? 1 : failure === 'signal' ? null : 0;
        }
        assert.equal(checks, 3);
        assert.deepEqual(args, ['--source', 'local']);
        return failure === 'migration' ? 1 : 0;
      }
    });
    if (failure === 'none') await task;
    else await assert.rejects(task, /maintenance lost|Incomplete maintenance drain|Backup failed|ENOENT|Expected encrypted backup|Migration failed/);
    const expected = [];
    if (!['before', 'short', 'after'].includes(failure)) expected.push('cloudflare-backup.mjs');
    if (['migration', 'none'].includes(failure)) expected.push('cloudflare-migrate.mjs');
    assert.deepEqual(commands, expected);
  });
}
