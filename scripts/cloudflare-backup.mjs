// Run from repository root; descriptors and key files contain no CLI secrets.
import { mkdir, mkdtemp, readFile, readdir, link, rm, lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { sealFiles } from './cloudflare-backup-format.mjs';
import { root, databaseFingerprint, descriptor, fileHash, inspectSnapshot, maintenance, runPool, runWrangler, runWranglerAsync, secretKey, withRetry } from './cloudflare-backup-common.mjs';

process.umask(0o077);
const args = process.argv.slice(2), option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
for (const name of ['--source', '--destination', '--key-file']) if (!option(name)) throw new Error(`Missing ${name}`);
const destination = resolve(option('--destination')), key = await secretKey(resolve(option('--key-file'))), source = await descriptor(resolve(option('--source')));
if (!destination.startsWith(join(root, 'artifacts/private') + '/')) throw new Error('Backup destination must be inside artifacts/private/.');
try { await lstat(destination); throw new Error('Backup destination already exists.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
await maintenance(source.origin);
await mkdir(join(root, 'artifacts/private'), { recursive: true, mode: 0o700 });
const work = await mkdtemp(join(root, 'artifacts/private/cf-backup-'));
try {
  const exportDb = name => runWrangler('D1 export', ['d1', 'export', source.database, '--remote', '--config', source.config, '--output', join(work, name), '--skip-confirmation']);
  exportDb('first.sql');
  const snapshot = inspectSnapshot(join(work, 'first.sql'), join(work, 'inspect.sqlite'));
  const initialFingerprint = JSON.stringify(databaseFingerprint(join(work, 'inspect.sqlite')));
  const initialHash = await fileHash(join(work, 'first.sql'));
  for (const item of snapshot.objects) {
    if (!/^msg_[a-f\d]{64}\/[a-f\d-]{36}\/(?:\d+-(?:raw|body|attachment)|raw|attachment-\d+)$/.test(item.key) || !Number.isSafeInteger(item.size) || item.size < 0 || typeof item.mime_type !== 'string' || /[\r\n]/.test(item.mime_type)) {
      throw new Error('Invalid D1 object inventory.');
    }
  }
  const downloaded = await runPool(snapshot.objects, 6, async (item, i) => {
    const name = `objects/${String(i).padStart(8, '0')}.bin`, file = join(work, `${String(i).padStart(8, '0')}.bin`);
    await withRetry(async () => {
      await rm(file, { force: true }).catch(() => {});
      await runWranglerAsync('R2 object download', ['r2', 'object', 'get', `${source.bucket}/${item.key}`, '--remote', '--config', source.config, '--file', file]);
      if ((await lstat(file)).size !== item.size) throw new Error('R2 object size differs from D1 inventory.');
    });
    return {
      archive: { name, path: file },
      inventory: { path: name, key: item.key, size: item.size, mime_type: item.mime_type, sha256: await fileHash(file) }
    };
  });
  const archiveFiles = [{ name: 'database.sql', path: join(work, 'first.sql') }, ...downloaded.map(d => d.archive)];
  const inventory = downloaded.map(d => d.inventory);
  exportDb('second.sql');
  inspectSnapshot(join(work, 'second.sql'), join(work, 'inspect-second.sqlite'));
  if (initialFingerprint !== JSON.stringify(databaseFingerprint(join(work, 'inspect-second.sqlite')))) {
    throw new Error('D1 changed during the snapshot.');
  }
  await maintenance(source.origin);
  const deploymentPath = join(work, 'deployment.toml'); await writeFile(deploymentPath, await readFile(source.config), { mode: 0o600 });
  archiveFiles.push({ name: 'deployment.toml', path: deploymentPath });
  const migrations = [];
  for (const name of (await readdir(join(root, 'db/migrations'))).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort()) {
    const path = join(work, name); await writeFile(path, await readFile(join(root, 'db/migrations', name)), { mode: 0o600 });
    archiveFiles.push({ name: 'migrations/' + name, path }); migrations.push({ name, sha256: await fileHash(path), applied: snapshot.migrations.includes(name) });
  }
  if (snapshot.migrations.some(name => !migrations.some(m => m.name === name))) throw new Error('Applied migration missing from repository.');
  const manifest = { format: 1, created_at: new Date().toISOString(), origin: source.origin, source_database: source.database, source_bucket: source.bucket, d1_sha256: initialHash, deployment_sha256: await fileHash(deploymentPath), migrations, objects: inventory };
  const manifestPath = join(work, 'manifest.json'); await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  archiveFiles.push({ name: 'manifest.json', path: manifestPath });
  const sealed = join(work, 'archive.sealed'); await sealFiles(archiveFiles, sealed, key);
  await link(sealed, destination); // Atomic no-clobber publication on the same filesystem.
  console.log(JSON.stringify({ status: 'ok', bytes: (await lstat(destination)).size, objects: inventory.length, d1_sha256: initialHash }));
} finally { await rm(work, { recursive: true, force: true }); }
