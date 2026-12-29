import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { extractPlainFile, unsealToFile } from './cloudflare-backup-format.mjs';
import { root, databaseFingerprint, descriptor, fileHash, inspectSnapshot, maintenance, runPool, runWrangler, runWranglerAsync, secretKey, secretToken, withRetry } from './cloudflare-backup-common.mjs';
import { validateBackup } from './cloudflare-backup-validate.mjs';

process.umask(0o077);
const args = process.argv.slice(2), option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
for (const name of ['--archive', '--key-file', '--target', '--maintenance-token-file']) if (!option(name)) throw new Error(`Missing ${name}`);
const key = await secretKey(resolve(option('--key-file'))), token = await secretToken(resolve(option('--maintenance-token-file')));
const target = await descriptor(resolve(option('--target')));
await mkdir(join(root, 'artifacts/private'), { recursive: true, mode: 0o700 });
const work = await mkdtemp(join(root, 'artifacts/private/cf-restore-'));
try {
  await unsealToFile(resolve(option('--archive')), join(work, 'plain'), key);
  const directory = join(work, 'entries'), entries = await extractPlainFile(join(work, 'plain'), directory);
  const manifest = await validateBackup(directory, entries, join(work, 'inspect.sqlite'));
  const originalConfig = await readFile(join(directory, 'deployment.toml'), 'utf8'), targetConfig = await readFile(target.config, 'utf8');
  const id = text => /^\s*database_id\s*=\s*"([^"]+)"(?:\s*#.*)?\s*$/m.exec(text)?.[1];
  if (!id(originalConfig) || !id(targetConfig) || id(originalConfig) === id(targetConfig) || target.bucket === manifest.source_bucket || target.origin === manifest.origin) throw new Error('Restore requires independent destination resources.');
  await maintenance(target.origin);
  const response = await fetch(target.origin + '/_maintenance/storage-state', { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (response.status !== 200 || (await response.json()).empty !== true) throw new Error('Restore target is not empty or maintenance authentication failed.');
  // Validate every byte before the first remote mutation. Destination stays in
  // maintenance on failure; partial restores must be discarded, never served.
  await runPool(manifest.objects, 6, async (object, i) => {
    const probe = join(work, `object-check-${i}`);
    try {
      await withRetry(async () => {
        await runWranglerAsync('R2 restore', ['r2', 'object', 'put', `${target.bucket}/${object.key}`, '--remote', '--config', target.config, '--file', join(directory, object.path), `--content-type=${object.mime_type}`]);
        await runWranglerAsync('R2 restore verification', ['r2', 'object', 'get', `${target.bucket}/${object.key}`, '--remote', '--config', target.config, '--file', probe]);
        if (await fileHash(probe) !== object.sha256) throw new Error('Remote R2 object differs after restore.');
      });
    } finally {
      await rm(probe, { force: true }).catch(() => {});
    }
  });
  runWrangler('D1 restore', ['d1', 'execute', target.database, '--remote', '--config', target.config, '--file', join(directory, 'database.sql'), '--yes']);
  runWrangler('D1 restore verification', ['d1', 'export', target.database, '--remote', '--config', target.config, '--output', join(work, 'restored.sql'), '--skip-confirmation']);
  inspectSnapshot(join(work, 'restored.sql'), join(work, 'restored.sqlite'));
  if (JSON.stringify(databaseFingerprint(join(work, 'inspect.sqlite'))) !== JSON.stringify(databaseFingerprint(join(work, 'restored.sqlite')))) throw new Error('Restored D1 schema or table contents differ.');
  await maintenance(target.origin);
  console.log(JSON.stringify({ status: 'restored_pending_application_verification', objects: manifest.objects.length, d1_sha256: manifest.d1_sha256, d1_full_comparison: true }));
} finally { await rm(work, { recursive: true, force: true }); }
