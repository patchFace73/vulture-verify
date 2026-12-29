import { backup, DatabaseSync } from 'node:sqlite';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, copyFile, readFile, writeFile, lstat, rename, rm, open, chmod } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';
import { dataLock } from './config';
import type { SqliteDatabase } from './sqlite';
import { FileBucket } from './objects';

async function digestFile(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const buf = chunk as Buffer;
    size += buf.length;
    hash.update(buf);
  }
  return { size, sha256: hash.digest('hex') };
}

interface Manifest { version: 1; created_at: string; configuration: { domains: string[]; catch_all: string; address_policy?: { min: number; max: number; alphabet: string } }; files: { path: string; size: number; sha256: string }[] }
function checkDatabase(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = database.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Invalid backup database');
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    if (!tables.some(row => row.name === 'vv_owner') || !tables.some(row => row.name === 'vv_runtime_migrations')) throw new Error('Invalid backup schema');
  } finally { database.close(); }
}
async function checkObjects(databaseFile: string, directory: string) {
  const database = new DatabaseSync(databaseFile, { readOnly: true }), bucket = new FileBucket(directory);
  try {
    const rows = database.prepare('SELECT o.key,o.size FROM vv_objects o JOIN vv_messages m ON m.id=o.message_id WHERE m.deleted_at IS NULL').all();
    for (const row of rows) { const object = await bucket.get(String(row.key)); if (!object || object.size !== row.size) throw new Error('Backup missing or corrupt mail object'); }
    const missingRefs = database.prepare(`SELECT count(*) AS n FROM vv_messages m WHERE m.deleted_at IS NULL AND
      ((m.raw_key IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vv_objects o WHERE o.key=m.raw_key AND o.message_id=m.id)) OR
       (m.body_key IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vv_objects o WHERE o.key=m.body_key AND o.message_id=m.id)))`).get();
    if (Number(missingRefs?.n || 0) > 0) throw new Error('Backup mail object references are incomplete');
  } finally { database.close(); }
}
async function syncPath(path: string) {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function createBackup(database: SqliteDatabase, objects: string, destination: string, configuration: Manifest['configuration']) {
  destination = resolve(destination);
  try { await mkdir(destination, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Backup destination already exists');
    throw error;
  }
  try {
    await mkdir(join(destination, 'objects'), { mode: 0o700 });
    await backup(database.handle, join(destination, 'verify.sqlite'));
    await chmod(join(destination, 'verify.sqlite'), 0o600);
    checkDatabase(join(destination, 'verify.sqlite'));
    await syncPath(join(destination, 'verify.sqlite'));
    const paths = ['verify.sqlite'];
    for (const name of await readdir(objects)) {
      if (name.startsWith('.tmp-') || name === 'lost+found') continue;
      if (!/^[a-f0-9]{64}\.vvo$/.test(name)) throw new Error('Unexpected object file');
      const stat = await lstat(join(objects, name)); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe object file');
      const target = join(destination, 'objects', name);
      await copyFile(join(objects, name), target);
      await syncPath(target);
      paths.push('objects/' + name);
    }
    await checkObjects(join(destination, 'verify.sqlite'), join(destination, 'objects'));
    const files: Manifest['files'] = [];
    for (const path of paths.sort()) {
      const info = await digestFile(join(destination, path));
      files.push({ path, size: info.size, sha256: info.sha256 });
    }
    const manifestPath = join(destination, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify({ version: 1, created_at: new Date().toISOString(), configuration, files }, null, 2), { mode: 0o600 });
    await syncPath(manifestPath);
    await syncPath(join(destination, 'objects'));
    await syncPath(destination);
  } catch (error) { await rm(destination, { recursive: true, force: true }); throw error; }
}
export async function restoreBackup(source: string, destination: string) {
  source = resolve(source); destination = resolve(destination); const release = dataLock(destination);
  const staging = join(destination, '.restore-' + randomUUID());
  try {
    if ((await readdir(destination)).some(name => name !== '.runtime.lock')) throw new Error('Restore destination must be empty');
    for (const path of [source, join(source, 'objects')]) { const stat = await lstat(path); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe backup directory'); }
    const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8')) as Manifest;
    if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length < 1 || !manifest.files.some(file => file.path === 'verify.sqlite')) throw new Error('Invalid backup manifest');
    const seen = new Set<string>(); await mkdir(staging, { mode: 0o700 }); await mkdir(join(staging, 'objects'), { mode: 0o700 });
    for (const file of manifest.files) {
      if (!/^(?:verify\.sqlite|objects\/[a-f0-9]{64}\.vvo)$/.test(file.path) || seen.has(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error('Unsafe backup manifest');
      seen.add(file.path); const path = join(source, file.path), stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.size) throw new Error('Invalid backup file');
      const target = join(staging, file.path);
      await copyFile(path, target);
      await chmod(target, 0o600);
      const info = await digestFile(target);
      if (info.size !== file.size || info.sha256 !== file.sha256) throw new Error('Backup checksum mismatch');
      const handle = await open(target, 'r'); try { await handle.sync(); } finally { await handle.close(); }
    }
    checkDatabase(join(staging, 'verify.sqlite'));
    await checkObjects(join(staging, 'verify.sqlite'), join(staging, 'objects'));
    const objectDirectory = await open(join(staging, 'objects'), 'r'); try { await objectDirectory.sync(); } finally { await objectDirectory.close(); }
    const stagingDirectory = await open(staging, 'r'); try { await stagingDirectory.sync(); } finally { await stagingDirectory.close(); }
    await rename(staging, join(destination, 'store'));
    const directory = await open(destination, 'r'); try { await directory.sync(); } finally { await directory.close(); }
    return manifest.configuration;
  } finally { await rm(staging, { recursive: true, force: true }); release(); }
}
