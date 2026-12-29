import * as OTPAuth from 'otpauth';
import type { Env, Principal } from '../types';
import { blindIndex, encrypt, decrypt, sha256, masterKeys } from '../auth/crypto';
import { audit, requireScope } from '../auth/access';
import { assert, AppError } from '../errors';
import { otpInput, type OtpInput } from './formats';

const OTP_HMAC_CONTEXT = 'otp-secret';
const BATCH_CHUNK = 50;
// Placeholder Base32 used to validate metadata-only PATCH requests without
// decrypting or re-encrypting the stored secret.
const DUMMY_SECRET = 'JBSWY3DPEHPK3PXP';

export interface OtpRow extends OtpInput {
  id: string;
  version: number;
  created_at: number;
  secret_hmac?: string | null;
  is_favorite?: number;
}
export function publicEntry(row: OtpRow) {
  const { secret, secret_hmac, is_favorite, ...metadata } = row;
  void secret;
  void secret_hmac;
  return { ...metadata, is_favorite: Boolean(is_favorite) };
}
export async function entryFor(env: Env, p: Principal, id: string, scope = 'otp:read') {
  requireScope(p, scope);
  const entry = await env.DB.prepare('SELECT * FROM vv_otp_entries WHERE id=?').bind(id).first<OtpRow>();
  assert(entry, 'not_found', 'OTP 条目不存在', 404);
  return entry;
}

export interface DuplicateMatch { id: string; name: string; issuer: string }
export type SecretIndex = Map<string, DuplicateMatch>;
export const entryLabel = (e: { name: string; issuer: string }) => e.issuer ? `${e.issuer} · ${e.name}` : e.name;

async function secretHmac(env: Env, secret: string): Promise<string> {
  return blindIndex(secret, env.MASTER_KEY, OTP_HMAC_CONTEXT);
}
async function secretHmacs(env: Env, secret: string): Promise<string[]> {
  return Promise.all(masterKeys(env).map(key => blindIndex(secret, key, OTP_HMAC_CONTEXT)));
}

// Lazily backfills blind indexes for rows written before migration 0019 so
// duplicate detection runs in O(1) via SQL without decrypting the full table.
// Bounded per request and tolerant of undecryptable legacy rows so a single
// corrupt row can never brick OTP creation or import.
export async function ensureSecretHmacs(env: Env): Promise<void> {
  const keys = masterKeys(env);
  let cursor = '', scanned = 0;
  while (scanned < 10_000) {
    const missing = (await env.DB.prepare('SELECT id,secret FROM vv_otp_entries WHERE secret_hmac IS NULL AND id>? ORDER BY id LIMIT 200').bind(cursor).all<{ id: string; secret: string }>()).results;
    if (!missing.length) break;
    scanned += missing.length;
    const updates: D1PreparedStatement[] = [];
    for (const row of missing) {
      cursor = row.id;
      let plain: string;
      try { plain = await decrypt(row.secret, keys, `otp:${row.id}`); } catch { continue; }
      const hmac = await secretHmac(env, plain);
      updates.push(env.DB.prepare('UPDATE vv_otp_entries SET secret_hmac=? WHERE id=? AND secret_hmac IS NULL').bind(hmac, row.id));
      if (updates.length >= BATCH_CHUNK) await env.DB.batch(updates.splice(0));
    }
    if (updates.length) await env.DB.batch(updates);
    if (missing.length < 200) break;
  }
}

export async function findDuplicateSecret(env: Env, secret: string, excludeId?: string): Promise<DuplicateMatch | null> {
  await ensureSecretHmacs(env);
  const hmacs = await secretHmacs(env, secret);
  const sql = excludeId
    ? 'SELECT id,name,issuer FROM vv_otp_entries WHERE secret_hmac IN (SELECT value FROM json_each(?)) AND id<>? ORDER BY created_at,id LIMIT 1'
    : 'SELECT id,name,issuer FROM vv_otp_entries WHERE secret_hmac IN (SELECT value FROM json_each(?)) ORDER BY created_at,id LIMIT 1';
  const stmt = env.DB.prepare(sql);
  const row = excludeId
    ? await stmt.bind(JSON.stringify(hmacs), excludeId).first<DuplicateMatch>()
    : await stmt.bind(JSON.stringify(hmacs)).first<DuplicateMatch>();
  return row ?? null;
}

export async function findDuplicateSecrets(env: Env, secrets: string[]): Promise<SecretIndex> {
  const index: SecretIndex = new Map();
  const unique = [...new Set(secrets)];
  if (!unique.length) return index;
  await ensureSecretHmacs(env);
  const hmacToSecrets = new Map<string, string[]>();
  const allHmacs: string[] = [];
  for (const secret of unique) {
    for (const hmac of await secretHmacs(env, secret)) {
      allHmacs.push(hmac);
      const list = hmacToSecrets.get(hmac);
      if (list) list.push(secret);
      else hmacToSecrets.set(hmac, [secret]);
    }
  }
  for (let i = 0; i < allHmacs.length; i += 100) {
    const chunk = allHmacs.slice(i, i + 100);
    const rows = (await env.DB.prepare(
      'SELECT id,name,issuer,secret_hmac FROM vv_otp_entries WHERE secret_hmac IN (SELECT value FROM json_each(?)) ORDER BY created_at,id'
    ).bind(JSON.stringify(chunk)).all<DuplicateMatch & { secret_hmac: string }>()).results;
    for (const row of rows) {
      for (const secret of hmacToSecrets.get(row.secret_hmac) ?? []) {
        if (!index.has(secret)) index.set(secret, { id: row.id, name: row.name, issuer: row.issuer });
      }
    }
  }
  return index;
}

function parseFavorite(value: unknown, fallback = 0): number {
  if (value === undefined) return fallback;
  assert(typeof value === 'boolean' || value === 0 || value === 1, 'invalid_otp', '收藏状态无效');
  return Number(Boolean(value));
}

function throwDuplicate(match: DuplicateMatch): never {
  throw new AppError('duplicate_secret', `secret 与已有条目「${entryLabel(match)}」相同`, 409);
}

export interface CreateOptions { allowDuplicate?: boolean; index?: SecretIndex }
export async function createEntry(env: Env, p: Principal, value: unknown, options: CreateOptions = {}) {
  requireScope(p, 'otp:manage');
  const input = otpInput(value);
  const isFavorite = parseFavorite((value as { is_favorite?: unknown })?.is_favorite, 0);
  if (!options.allowDuplicate) {
    const match = options.index ? options.index.get(input.secret) ?? null : await findDuplicateSecret(env, input.secret);
    if (match) throwDuplicate(match);
  }
  const id = `otp_${crypto.randomUUID()}`;
  const [secret, hmac] = await Promise.all([encrypt(input.secret, env.MASTER_KEY, `otp:${id}`), secretHmac(env, input.secret)]);
  await env.DB.prepare(`INSERT INTO vv_otp_entries(id,name,issuer,kind,secret,secret_hmac,algorithm,digits,period,counter,group_id,mailbox_id,icon,notes,is_favorite,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, input.name, input.issuer, input.kind, secret, hmac, input.algorithm, input.digits, input.period, input.counter, input.group_id, input.mailbox_id, input.icon, input.notes, isFavorite, Date.now()).run();
  if (options.index && !options.index.has(input.secret)) options.index.set(input.secret, { id, name: input.name, issuer: input.issuer });
  await audit(env, p, 'otp.create', id);
  return publicEntry((await env.DB.prepare('SELECT * FROM vv_otp_entries WHERE id=?').bind(id).first<OtpRow>())!);
}

export async function createEntriesBatch(
  env: Env,
  p: Principal,
  entries: { index: number; entry: OtpInput; duplicateOf?: string }[]
): Promise<{ index: number; id: string; status: 'imported'; duplicate_of?: string }[]> {
  requireScope(p, 'otp:manage');
  if (!entries.length) return [];
  const now = Date.now();
  const results: { index: number; id: string; status: 'imported'; duplicate_of?: string }[] = [];
  const prepared: Record<string, unknown>[] = [];
  for (const item of entries) {
    const id = `otp_${crypto.randomUUID()}`;
    const [secret, hmac] = await Promise.all([encrypt(item.entry.secret, env.MASTER_KEY, `otp:${id}`), secretHmac(env, item.entry.secret)]);
    prepared.push({
      id, name: item.entry.name, issuer: item.entry.issuer, kind: item.entry.kind,
      secret, hmac, algorithm: item.entry.algorithm, digits: item.entry.digits,
      period: item.entry.period, counter: item.entry.counter, group_id: item.entry.group_id,
      mailbox_id: item.entry.mailbox_id, icon: item.entry.icon, notes: item.entry.notes, created_at: now
    });
    results.push({ index: item.index, id, status: 'imported', ...(item.duplicateOf ? { duplicate_of: item.duplicateOf } : {}) });
  }
  // Pack up to 250 entries per json_each INSERT inside a single atomic DB.batch
  // so importing 1000 entries uses 4 statements instead of 1000 (D1 Paid cap).
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < prepared.length; i += 250) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO vv_otp_entries(id,name,issuer,kind,secret,secret_hmac,algorithm,digits,period,counter,group_id,mailbox_id,icon,notes,is_favorite,created_at)
        SELECT json_extract(value,'$.id'),json_extract(value,'$.name'),json_extract(value,'$.issuer'),json_extract(value,'$.kind'),
          json_extract(value,'$.secret'),json_extract(value,'$.hmac'),json_extract(value,'$.algorithm'),json_extract(value,'$.digits'),
          json_extract(value,'$.period'),json_extract(value,'$.counter'),json_extract(value,'$.group_id'),json_extract(value,'$.mailbox_id'),
          json_extract(value,'$.icon'),json_extract(value,'$.notes'),0,json_extract(value,'$.created_at')
        FROM json_each(?)`
      ).bind(JSON.stringify(prepared.slice(i, i + 250)))
    );
  }
  await env.DB.batch(statements);
  await audit(env, p, 'otp.import', String(results.length));
  return results;
}

export async function updateEntry(env: Env, p: Principal, id: string, patch: any, options: CreateOptions = {}) {
  const row = await entryFor(env, p, id, 'otp:manage');
  assert(patch && typeof patch === 'object', 'invalid_otp', '条目更新无效');
  assert(patch.kind === undefined || patch.kind === row.kind, 'otp_type_immutable', '条目类型不能更改，请新建条目', 409);
  assert(patch.secret === undefined || typeof patch.secret === 'string', 'invalid_otp', '密钥格式无效');
  const replacingSecret = typeof patch.secret === 'string' && patch.secret.length > 0;
  const input = otpInput({ ...row, ...patch, secret: replacingSecret ? patch.secret : DUMMY_SECRET });
  assert(input.counter >= row.counter, 'counter_rollback', 'HOTP 计数器不能倒退', 409);
  const isFavorite = parseFavorite(patch.is_favorite, Number(row.is_favorite ?? 0));
  let storedSecret = row.secret;
  let storedHmac = row.secret_hmac ?? null;
  if (replacingSecret) {
    if (!options.allowDuplicate) {
      const match = await findDuplicateSecret(env, input.secret, id);
      if (match) throwDuplicate(match);
    }
    [storedSecret, storedHmac] = await Promise.all([encrypt(input.secret, env.MASTER_KEY, `otp:${id}`), secretHmac(env, input.secret)]);
  }
  const result = await env.DB.prepare(
    `UPDATE vv_otp_entries SET name=?,issuer=?,secret=?,secret_hmac=?,algorithm=?,digits=?,period=?,counter=?,group_id=?,mailbox_id=?,icon=?,notes=?,is_favorite=?,version=version+1
      WHERE id=? AND version=? AND counter=? RETURNING id`
  )
    .bind(input.name, input.issuer, storedSecret, storedHmac, input.algorithm, input.digits, input.period, input.counter, input.group_id, input.mailbox_id, input.icon, input.notes, isFavorite, id, row.version, row.counter)
    .first();
  assert(result, 'otp_changed', '条目在更新期间发生变化，请刷新后重试', 409);
  await audit(env, p, 'otp.update', id);
  return publicEntry((await env.DB.prepare('SELECT * FROM vv_otp_entries WHERE id=?').bind(id).first<OtpRow>())!);
}
export async function totpCode(env: Env, p: Principal, id: string, timestamp?: number) {
  const entry = await entryFor(env, p, id); assert(entry.kind === 'totp', 'hotp_requires_post', 'HOTP 必须显式 POST 生成，GET 不推进计数器', 409);
  const secret = OTPAuth.Secret.fromBase32(await decrypt(entry.secret, masterKeys(env), `otp:${id}`));
  timestamp ??= Date.now();
  const code = OTPAuth.TOTP.generate({ secret, algorithm: entry.algorithm, digits: entry.digits, period: entry.period, timestamp });
  await audit(env, p, 'otp.read', id);
  return { status: 'ok', id, type: 'totp', code, server_time: new Date(timestamp).toISOString(), remaining_seconds: entry.period - Math.floor(timestamp / 1000) % entry.period, expires_at: new Date((Math.floor(timestamp / 1000 / entry.period) + 1) * entry.period * 1000).toISOString() };
}
export async function advanceHotp(env: Env, p: Principal, id: string, idempotencyKey: string) {
  requireScope(p, 'otp:advance');
  assert(typeof idempotencyKey === 'string' && /^[\x21-\x7e]{8,200}$/.test(idempotencyKey), 'idempotency_required', '请提供 8–200 字符的 Idempotency-Key');
  const key = await sha256(idempotencyKey), context = `otp-issuance:${id}:${key}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const entry = await entryFor(env, p, id, 'otp:advance'); assert(entry.kind === 'hotp', 'not_hotp', '此条目不是 HOTP', 409);
    const existing = await env.DB.prepare('SELECT counter,result FROM vv_otp_issuances WHERE entry_id=? AND idempotency_key=?').bind(id, key).first<{ counter: number; result: string }>();
    if (existing) {
      assert(existing.result, 'issuance_unavailable', '发行记录缺少可恢复结果', 409);
      await audit(env, p, 'otp.hotp.replay', id);
      return { status: 'ok', id, type: 'hotp', code: await decrypt(existing.result, masterKeys(env), context), counter: existing.counter, replayed: true, server_time: new Date().toISOString() };
    }
    assert(entry.counter < Number.MAX_SAFE_INTEGER - 1, 'counter_exhausted', 'HOTP 计数器已达到支持上限', 409);
    const secret = OTPAuth.Secret.fromBase32(await decrypt(entry.secret, masterKeys(env), `otp:${id}`));
    const code = OTPAuth.HOTP.generate({ secret, algorithm: entry.algorithm, digits: entry.digits, counter: entry.counter });
    const result = await encrypt(code, env.MASTER_KEY, context);
    const batch = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO vv_otp_issuances(entry_id,idempotency_key,counter,created_at,result)
        SELECT id,?,counter,?,? FROM vv_otp_entries WHERE id=? AND counter=? AND version=?`).bind(key, Date.now(), result, id, entry.counter, entry.version),
      env.DB.prepare(`UPDATE vv_otp_entries SET counter=counter+1 WHERE id=? AND counter=? AND version=? AND EXISTS
        (SELECT 1 FROM vv_otp_issuances WHERE entry_id=? AND idempotency_key=? AND counter=?)`).bind(id, entry.counter, entry.version, id, key, entry.counter)
    ]);
    if (batch[0].meta.changes === 1) {
      assert(batch[1].meta.changes === 1, 'issuance_conflict', 'HOTP 状态冲突，请用同一幂等键重试', 409);
      await audit(env, p, 'otp.hotp.advance', id);
      return { status: 'ok', id, type: 'hotp', code, counter: entry.counter, replayed: false, server_time: new Date().toISOString() };
    }
  }
  assert(false, 'otp_busy', 'HOTP 并发操作繁忙，请用同一幂等键重试', 503);
}
