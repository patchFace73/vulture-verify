// RUNBOOK steps 2–4 only. Maintenance is enabled and released separately.
import { spawnSync } from 'node:child_process';
import { lstat, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { descriptor, fileHash, maintenance, root } from './cloudflare-backup-common.mjs';

function run(script, args) {
  const result = spawnSync(process.execPath, [resolve(root, 'scripts', script), ...args], {
    cwd: root, stdio: 'inherit'
  });
  if (result.error) throw result.error;
  return result.status;
}

export async function guardedMigration({ source, key, destination }, {
  check, execute = run, sleep = delay, now = () => performance.now()
}) {
  if (!destination.endsWith('.vvbk')) throw new Error('Expected a .vvbk destination');
  await check();
  const start = now();
  await sleep(120_000);
  if (!(now() - start >= 120_000)) throw new Error('Incomplete maintenance drain');
  await check();
  const args = ['--source', source];
  const status = execute('cloudflare-backup.mjs', [...args, '--key-file', key, '--destination', destination]);
  if (status !== 0) throw new Error('Backup failed, migration blocked');
  const info = await lstat(destination);
  if (!info.isFile() || info.size <= 35) throw new Error('Invalid backup file');
  const archive = await open(destination, 'r');
  try {
    const header = Buffer.alloc(7);
    await archive.read(header);
    if (!header.equals(Buffer.from('VVBKE2\0'))) throw new Error('Expected encrypted backup');
  } finally { await archive.close(); }
  await check();
  if (execute('cloudflare-migrate.mjs', args) !== 0) throw new Error('Migration failed, keep maintenance enabled');
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    source: { type: 'string' }, 'key-file': { type: 'string' }, destination: { type: 'string' }
  } });
  if (!values.source || !values['key-file'] || !values.destination) throw new Error('Required: --source --key-file --destination');
  const source = resolve(values.source);
  const sourceHash = await fileHash(source);
  const { origin, config } = await descriptor(source);
  const configHash = await fileHash(config);
  await guardedMigration({ source, key: resolve(values['key-file']), destination: resolve(values.destination) }, {
    async check() {
      if (await fileHash(source) !== sourceHash || await fileHash(config) !== configHash) throw new Error('Deployment target changed');
      await maintenance(origin);
    }
  });
}
