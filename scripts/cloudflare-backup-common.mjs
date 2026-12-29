import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, closeSync, openSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
export async function fileHash(path) {
  const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex');
}
export function runWrangler(label, args) {
  const result = spawnSync('pnpm', ['--silent', '--dir', 'worker', 'exec', 'wrangler', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000
  });
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || '')
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/https?:\/\/\S+/gi, '<url>')
      .replace(/\b[a-f0-9]{32,}\b/gi, '<hex>')
      .trim()
      .slice(0, 600);
    throw new Error(`${label} failed (exit ${result.status ?? 'spawn'})${detail ? `: ${detail}` : '.'}`);
  }
  // Export output may contain a signed URL. Never log it or include it in errors.
  return result.stdout;
}
export function runWranglerAsync(label, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('pnpm', ['--silent', '--dir', 'worker', 'exec', 'wrangler', ...args], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe']
    });
    const chunks = [];
    let total = 0, timedOut = false, overflowed = false, settled = false;
    let killTimer;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (err) reject(err);
      else resolvePromise(value);
    };
    const terminate = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => { if (!settled) child.kill('SIGKILL'); }, 5_000);
      killTimer.unref?.();
    };
    // Wait for `close` before rejecting on timeout/overflow so retries cannot
    // race with a still-exiting wrangler process writing to the same temp file.
    const timer = setTimeout(() => { timedOut = true; terminate(); }, 600_000);
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total > 64 * 1024 * 1024) { overflowed = true; terminate(); return; }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once('error', () => finish(new Error(`${label} failed (spawn).`)));
    child.once('close', code => {
      if (timedOut) finish(new Error(`${label} timed out.`));
      else if (overflowed) finish(new Error(`${label} stdout exceeded 64 MiB limit.`));
      else if (code !== 0) finish(new Error(`${label} failed (exit ${code}).`));
      else finish(null, Buffer.concat(chunks).toString('utf8'));
    });
  });
}
export async function withRetry(fn, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (error) {
      lastError = error;
      if (i + 1 < attempts) await new Promise(r => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw lastError;
}
export async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}
export async function descriptor(path) {
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value !== 'object' || !/^[a-z][a-z0-9-]{2,63}$/.test(value.database) || !/^[a-z][a-z0-9-]{2,63}$/.test(value.bucket) || typeof value.config !== 'string' || typeof value.origin !== 'string') throw new Error('Invalid resource descriptor.');
  const origin = new URL(value.origin);
  if (origin.origin !== value.origin || origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Invalid resource origin.');
  const config = resolve(root, value.config);
  if (!config.startsWith(join(root, 'worker') + '/')) throw new Error('Resource config must be under worker/.');
  const text = await readFile(config, 'utf8');
  for (const [name, expected] of [['database_name', value.database], ['bucket_name', value.bucket], ['APP_ORIGIN', value.origin]]) {
    const values = [...text.matchAll(new RegExp(`^\\s*${name}\\s*=\\s*"([^"]+)"(?:\\s*#.*)?\\s*$`, 'gm'))].map(match => match[1]);
    if (values.length !== 1 || values[0] !== expected) throw new Error('Resource descriptor differs from Wrangler bindings.');
  }
  return { ...value, config };
}
export async function secretToken(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077)) throw new Error('Token must be a private regular file (0600).');
  const text = (await readFile(path, 'utf8')).trim();
  if (text.length < 32 || text.length > 512 || /\s/.test(text)) throw new Error('Token must be 32–512 non-whitespace characters.');
  return text;
}
export async function secretKey(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077)) throw new Error('Key must be a private regular file (0600).');
  const text = (await readFile(path, 'utf8')).trim();
  if (!/^[a-f\d]{64}$/i.test(text)) throw new Error('Key must be 32 random bytes encoded as 64 hex characters.');
  return Buffer.from(text, 'hex');
}
export async function maintenance(origin) {
  const response = await fetch(origin + '/health', { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (response.status !== 200 || (await response.json()).status !== 'maintenance') throw new Error('Worker must report maintenance.');
}
export function inspectSnapshot(sql, scratch) {
  // sqlite3 -safe streams SQL into a disk DB and disables filesystem/extension/
  // shell commands. Do not import a multi-year database into a JS string.
  const fd = openSync(sql, 'r');
  try {
    const result = spawnSync('sqlite3', ['-safe', '-bail', scratch], { stdin: undefined, stdio: [fd, 'ignore', 'pipe'], encoding: 'utf8', timeout: 600_000 });
    if (result.error || result.status !== 0) throw new Error('D1 snapshot import validation failed (sqlite3 required).');
  } finally { closeSync(fd); }
  const database = new DatabaseSync(scratch);
  try {
    if (database.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Invalid D1 snapshot.');
    for (const name of ['vv_owner', 'vv_credentials', 'vv_messages', 'vv_receipts', 'vv_extractions', 'vv_otp_entries', 'vv_objects', 'd1_migrations']) {
      if (!database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)) throw new Error('Incomplete D1 schema.');
    }
    const bad = database.prepare(`SELECT count(*) AS n FROM vv_messages m WHERE deleted_at IS NULL AND
      ((raw_key IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vv_objects o WHERE o.key=m.raw_key AND o.message_id=m.id)) OR
       (body_key IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vv_objects o WHERE o.key=m.body_key AND o.message_id=m.id)))`).get().n;
    if (bad) throw new Error('Mail object references are incomplete.');
    return {
      objects: database.prepare('SELECT o.key,o.size,o.mime_type FROM vv_objects o JOIN vv_messages m ON m.id=o.message_id WHERE m.deleted_at IS NULL ORDER BY o.key').all(),
      migrations: database.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map(row => row.name)
    };
  } finally { database.close(); }
}

export function databaseFingerprint(path) {
  const database = new DatabaseSync(path, { readOnly: true });
  const quote = name => '"' + name.replaceAll('"', '""') + '"';
  try {
    const schema = database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*' ORDER BY type,name").all();
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*' ORDER BY name").all();
    const fingerprints = [];
    for (const { name } of tables) {
      const columns = database.prepare(`PRAGMA table_info(${quote(name)})`).all();
      const primary = columns.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name);
      const sort = (primary.length ? primary : columns.map(c => c.name)).map(quote).join(',');
      const hash = createHash('sha256'); let rows = 0;
      for (const row of database.prepare(`SELECT * FROM ${quote(name)} ORDER BY ${sort}`).iterate()) {
        hash.update(JSON.stringify(row) + '\n'); rows++;
      }
      fingerprints.push({ name, rows, sha256: hash.digest('hex') });
    }
    return { schema, tables: fingerprints };
  } finally { database.close(); }
}
