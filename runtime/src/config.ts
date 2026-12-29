import { readFileSync, mkdirSync, lstatSync, statSync, openSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Env } from '../../worker/src/types';
import { installUrlTransport } from '../../worker/src/sources/url-http';
import { SqliteDatabase } from './sqlite';
import { FileBucket } from './objects';
import { nodeUrlTransport } from './url-transport';
import { addressPolicy } from '../../worker/src/mail/domain';
export function secretFile(name: string, required = true, { trimWhitespace = true } = {}) {
  const path = process.env[name]; if (!path) { if (required) throw new Error(`Missing ${name}`); return ''; }
  // Follow symlinks for standard Docker Swarm / Kubernetes Secret mounts.
  const stat = statSync(path); if (!stat.isFile() || stat.size > 4096) throw new Error(`Invalid ${name}`);
  const raw = readFileSync(path, 'utf8');
  return trimWhitespace ? raw.trim() : raw.replace(/\r?\n$/, '');
}
export function dataLock(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink()) throw new Error('Unsafe data directory');
  const path = join(directory, '.runtime.lock');
  try { if (lstatSync(path).isSymbolicLink()) throw new Error('Unsafe lock'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const fd = openSync(path, 'a+', 0o600);
  // Kernel advisory lock survives child exit while this shared descriptor is
  // open, and automatically releases even after SIGKILL. No stale PID files.
  const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (result.error || result.status !== 0) { closeSync(fd); throw new Error('Data directory busy or flock unavailable'); }
  return () => closeSync(fd);
}
export async function loadRuntime({ migrate = true } = {}) {
  const directory = resolve(process.env.DATA_DIR || './data'), release = dataLock(directory);
  let database: SqliteDatabase | undefined;
  try {
    installUrlTransport(nodeUrlTransport);
    const master = secretFile('MASTER_KEY_FILE'); if (!/^[a-f0-9]{64}$/i.test(master)) throw new Error('Invalid master key');
    // Optional, only during rotation: decrypts values not yet rewrapped.
    const previous = secretFile('MASTER_KEY_PREVIOUS_FILE', false);
    if (previous && (!/^[a-f0-9]{64}$/i.test(previous) || previous.toLowerCase() === master.toLowerCase())) throw new Error('Invalid previous master key');
    const maintenanceMode = process.env.MAINTENANCE_MODE === 'true' ? 'true' : 'false';
    const maintenanceToken = secretFile('MAINTENANCE_TOKEN_FILE', false);
    if (maintenanceToken && maintenanceToken.length < 32) throw new Error('Invalid maintenance token');
    const origin = process.env.APP_ORIGIN || '';
    const url = new URL(origin); if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) throw new Error('Invalid APP_ORIGIN');
    const domains = JSON.parse(process.env.DOMAINS || '[]');
    const validDomain = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 253 && value.toLowerCase().split('.').length >= 2 && value.toLowerCase().split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
    if (!Array.isArray(domains) || !domains.every(validDomain)) throw new Error('Invalid DOMAINS');
    const catchAll = process.env.CATCH_ALL || 'reject'; if (!['create', 'reject'].includes(catchAll)) throw new Error('Invalid CATCH_ALL');
    const store = join(directory, 'store'); mkdirSync(store, { recursive: true, mode: 0o700 });
    if (lstatSync(store).isSymbolicLink()) throw new Error('Unsafe store');
    database = new SqliteDatabase(join(store, 'verify.sqlite'));
    if (migrate) database.migrate(resolve(process.env.MIGRATIONS_DIR || '../db/migrations'));
    const bucket = new FileBucket(join(store, 'objects')); await bucket.init();
    const policy = {
      MIN_ADDRESS_LEN: !process.env.MIN_ADDRESS_LEN ? undefined : Number(process.env.MIN_ADDRESS_LEN),
      MAX_ADDRESS_LEN: !process.env.MAX_ADDRESS_LEN ? undefined : Number(process.env.MAX_ADDRESS_LEN),
      ADDRESS_CHARSET: !process.env.ADDRESS_CHARSET ? undefined : process.env.ADDRESS_CHARSET
    };
    addressPolicy(policy);
    const env: Env = {
      DB: database as unknown as D1Database,
      BUCKET: bucket as unknown as R2Bucket,
      MASTER_KEY: master,
      ...(previous ? { MASTER_KEY_PREVIOUS: previous } : {}),
      MAINTENANCE_MODE: maintenanceMode,
      ...(maintenanceToken ? { MAINTENANCE_TOKEN: maintenanceToken } : {}),
      RUNTIME: 'node',
      APP_ORIGIN: origin,
      DOMAINS: domains,
      CATCH_ALL: catchAll as Env['CATCH_ALL'],
      ...policy
    };
    return { env, database, bucket, directory, close() { database!.close(); release(); } };
  } catch (error) { database?.close(); release(); throw error; }
}
