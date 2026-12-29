import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileHash, inspectSnapshot } from './cloudflare-backup-common.mjs';

export async function validateBackup(directory, entries, scratch) {
  const manifest = JSON.parse(await readFile(join(directory,'manifest.json'),'utf8'));
  const hash = value => typeof value==='string' && /^[a-f\d]{64}$/.test(value);
  if (manifest.format!==1 || !hash(manifest.d1_sha256) || !hash(manifest.deployment_sha256) || !Array.isArray(manifest.objects) || !Array.isArray(manifest.migrations)) throw new Error('Invalid backup manifest.');
  if (await fileHash(join(directory,'database.sql'))!==manifest.d1_sha256 || await fileHash(join(directory,'deployment.toml'))!==manifest.deployment_sha256) throw new Error('Backup checksum mismatch.');
  const expected = new Set(['database.sql','deployment.toml','manifest.json']), keys = new Set(), migrationNames = new Set();
  for (const object of manifest.objects) {
    if (!/^objects\/\d{8}\.bin$/.test(object.path) || !/^msg_[a-f\d]{64}\/[a-f\d-]{36}\/(?:\d+-(?:raw|body|attachment)|raw|attachment-\d+)$/.test(object.key) || !hash(object.sha256) || !Number.isSafeInteger(object.size) || object.size<0 || typeof object.mime_type!=='string' || /[\r\n]/.test(object.mime_type) || expected.has(object.path) || keys.has(object.key)) throw new Error('Invalid object manifest.');
    expected.add(object.path); keys.add(object.key);
    const path=join(directory,object.path), info=await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size!==object.size || await fileHash(path)!==object.sha256) throw new Error('Backup object checksum mismatch.');
  }
  for (const migration of manifest.migrations) {
    if (!/^\d+_[a-z0-9_]+\.sql$/.test(migration.name) || !hash(migration.sha256) || typeof migration.applied!=='boolean' || migrationNames.has(migration.name)) throw new Error('Invalid migration manifest.');
    migrationNames.add(migration.name); expected.add('migrations/'+migration.name);
    if(await fileHash(join(directory,'migrations',migration.name))!==migration.sha256) throw new Error('Migration checksum mismatch.');
  }
  if (expected.size!==entries.size || [...expected].some(name=>!entries.has(name))) throw new Error('Backup entry inventory mismatch.');
  const snapshot=inspectSnapshot(join(directory,'database.sql'),scratch);
  const objects=new Map(manifest.objects.map(object=>[object.key,object]));
  if(snapshot.objects.length!==objects.size || snapshot.objects.some(row=>!objects.has(row.key) || objects.get(row.key).size!==row.size || objects.get(row.key).mime_type!==row.mime_type)) throw new Error('D1 and R2 inventories differ.');
  const applied=manifest.migrations.filter(m=>m.applied).map(m=>m.name);
  if(applied.length!==snapshot.migrations.length || snapshot.migrations.some(name=>!applied.includes(name))) throw new Error('D1 migration inventory differs.');
  return manifest;
}
