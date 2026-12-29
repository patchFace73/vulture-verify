import { assert } from '../errors';
import type { Env } from '../types';
import { blindIndex, currentKeyPrefix, decrypt, encrypt, keyId, masterKeys } from './crypto';

// Every long-lived ciphertext column and its AES-GCM context. The 10-minute
// login-TOTP setup draft is omitted: it expires instead of being rewrapped.
// Each write is a CAS on what was read, so a concurrent refresh, HOTP issue or
// edit wins and the row is simply picked up by the next pass.
interface Target {
  name: string;
  // Total remaining rows under an old key (never filters out active leases, so
  // keyStatus / remaining cannot report 0 while a leased row still uses the old key).
  countSelect: string;
  countParams: (like: string, indexLike: string) => unknown[];
  // Rows eligible to rewrap right now, ordered by key so failed rows can be
  // paged past using exact row-value cursors without starving later rows.
  select: string;
  initialCursor: unknown[];
  params: (like: string, indexLike: string, cursor: unknown[]) => unknown[];
  cursorOf: (row: Record<string, unknown>) => unknown[];
  context: (row: Record<string, unknown>) => string;
  write: (env: Env, row: Record<string, unknown>, value: string, plain: string) => Promise<D1PreparedStatement>;
}
const targets: Target[] = [
  { name: 'credentials',
    countSelect: 'SELECT count(*) AS n FROM vv_credentials WHERE encrypted NOT LIKE ?',
    countParams: like => [like],
    select: 'SELECT id,encrypted AS value,version FROM vv_credentials WHERE encrypted NOT LIKE ? AND (lease_until IS NULL OR lease_until<?) AND id>? ORDER BY id',
    initialCursor: [''],
    params: (like, _idx, cursor) => [like, Date.now(), cursor[0]],
    cursorOf: r => [String(r.id)],
    context: r => `credential:${r.id}`,
    write: async (env, r, v) => env.DB.prepare('UPDATE vv_credentials SET encrypted=?,version=version+1 WHERE id=? AND version=? AND (lease_until IS NULL OR lease_until<?)').bind(v, r.id, r.version, Date.now()) },
  { name: 'otp_entries',
    countSelect: 'SELECT count(*) AS n FROM vv_otp_entries WHERE secret NOT LIKE ? OR secret_hmac IS NULL OR secret_hmac NOT LIKE ?',
    countParams: (like, indexLike) => [like, indexLike],
    select: 'SELECT id,secret AS value,version FROM vv_otp_entries WHERE (secret NOT LIKE ? OR secret_hmac IS NULL OR secret_hmac NOT LIKE ?) AND id>? ORDER BY id',
    initialCursor: [''],
    params: (like, indexLike, cursor) => [like, indexLike, cursor[0]],
    cursorOf: r => [String(r.id)],
    context: r => `otp:${r.id}`,
    write: async (env, r, v, plain) => env.DB.prepare('UPDATE vv_otp_entries SET secret=?,secret_hmac=?,version=version+1 WHERE id=? AND version=?').bind(v, await blindIndex(plain, env.MASTER_KEY, 'otp-secret'), r.id, r.version) },
  { name: 'otp_issuances',
    countSelect: 'SELECT count(*) AS n FROM vv_otp_issuances WHERE result IS NOT NULL AND result NOT LIKE ?',
    countParams: like => [like],
    select: 'SELECT entry_id,idempotency_key,result AS value FROM vv_otp_issuances WHERE result IS NOT NULL AND result NOT LIKE ? AND (entry_id,idempotency_key)>(?,?) ORDER BY entry_id,idempotency_key',
    initialCursor: ['', ''],
    params: (like, _idx, cursor) => [like, cursor[0], cursor[1]],
    cursorOf: r => [String(r.entry_id), String(r.idempotency_key)],
    context: r => `otp-issuance:${r.entry_id}:${r.idempotency_key}`,
    write: async (env, r, v) => env.DB.prepare('UPDATE vv_otp_issuances SET result=? WHERE entry_id=? AND idempotency_key=? AND result=?').bind(v, r.entry_id, r.idempotency_key, r.value) },
  { name: 'login_totp',
    countSelect: 'SELECT count(*) AS n FROM vv_owner WHERE id=1 AND login_totp IS NOT NULL AND login_totp NOT LIKE ?',
    countParams: like => [like],
    select: 'SELECT login_totp AS value FROM vv_owner WHERE id=1 AND login_totp IS NOT NULL AND login_totp NOT LIKE ? AND 1>?',
    initialCursor: [0],
    params: (like, _idx, cursor) => [like, cursor[0]],
    cursorOf: () => [1],
    context: () => 'owner:login-totp',
    write: async (env, r, v) => env.DB.prepare('UPDATE vv_owner SET login_totp=? WHERE id=1 AND login_totp=?').bind(v, r.value) }
];
const BATCH = 500, MAX_SCAN = 5000, WRITE_CHUNK = 50;
async function pending(env: Env, like: string, indexLike: string) {
  const counts: Record<string, number> = {};
  for (const t of targets) {
    counts[t.name] = (await env.DB.prepare(t.countSelect).bind(...t.countParams(like, indexLike)).first<{ n: number }>())!.n;
  }
  return counts;
}
// How many values are still under an old key (v1 or another kid). Removing
// MASTER_KEY_PREVIOUS is only safe once every count is zero.
export async function keyStatus(env: Env) {
  const like = `${await currentKeyPrefix(env.MASTER_KEY)}%`, indexLike = `v1.${await keyId(env.MASTER_KEY)}.%`;
  const counts = await pending(env, like, indexLike);
  return { previous_key_configured: masterKeys(env).length > 1, not_current: counts, total_not_current: Object.values(counts).reduce((a, b) => a + b, 0) };
}
// Re-encrypt up to BATCH writable values with the current key. Decryption
// failures do not consume the write budget (bounded separately by MAX_SCAN) and
// cursors can be passed between requests so bad rows never starve later tables.
export async function rewrap(env: Env, initialCursors?: Record<string, unknown[]>) {
  const like = `${await currentKeyPrefix(env.MASTER_KEY)}%`, indexLike = `v1.${await keyId(env.MASTER_KEY)}.%`, keys = masterKeys(env);
  const result: Record<string, { rewrapped: number; failed: number }> = {};
  const cursors: Record<string, unknown[]> = {};
  for (const t of targets) {
    result[t.name] = { rewrapped: 0, failed: 0 };
    const supplied = initialCursors?.[t.name];
    if (supplied !== undefined) {
      assert(
        Array.isArray(supplied) &&
          supplied.length === t.initialCursor.length &&
          supplied.every((v, i) => typeof v === typeof t.initialCursor[i] && (typeof v !== 'number' || Number.isSafeInteger(v))),
        'invalid_cursor',
        '轮换游标无效'
      );
      cursors[t.name] = [...supplied];
    } else {
      cursors[t.name] = [...t.initialCursor];
    }
  }
  let writeBudget = BATCH, scanBudget = MAX_SCAN, failedTotal = 0, rewrappedTotal = 0;
  for (const t of targets) {
    const r = result[t.name];
    let cursor: unknown[] = cursors[t.name];
    while (writeBudget > 0 && scanBudget > 0) {
      const pageLimit = Math.min(writeBudget, scanBudget, WRITE_CHUNK);
      const rows = (await env.DB.prepare(`${t.select} LIMIT ${pageLimit}`).bind(...t.params(like, indexLike, cursor)).all<Record<string, unknown>>()).results;
      if (!rows.length) { cursor = [...t.initialCursor]; break; }
      const statements: D1PreparedStatement[] = [];
      for (const row of rows) {
        cursor = t.cursorOf(row);
        scanBudget--;
        let plain: string;
        try { plain = await decrypt(String(row.value), keys, t.context(row)); } catch { r.failed++; failedTotal++; continue; }
        writeBudget--;
        statements.push(await t.write(env, row, await encrypt(plain, env.MASTER_KEY, t.context(row)), plain));
      }
      if (statements.length) {
        const res = await env.DB.batch(statements);
        for (const item of res) if (item.meta.changes) { r.rewrapped++; rewrappedTotal++; }
      }
      if (rows.length < pageLimit) { cursor = [...t.initialCursor]; break; }
    }
    cursors[t.name] = cursor;
    if (writeBudget <= 0 || scanBudget <= 0) break;
  }
  const status = await keyStatus(env);
  return { ...result, cursors, scan_exhausted: scanBudget <= 0, failed_total: failedTotal, rewrapped_total: rewrappedTotal, remaining: status.total_not_current };
}
