import type { Env } from './types';

// The newest migration this code depends on (e.g. 0012's indexes are named in
// `INDEXED BY`). A test keeps it equal to the last file in db/migrations, so a
// new migration cannot ship without raising it. Deploying code before running
// its migrations then shows up as schema_behind instead of runtime SQL errors.
export const REQUIRED_MIGRATION = '0024_custom_ext_retention_index.sql';
let verified = false;
export async function schemaStatus(env: Pick<Env, 'DB'>) {
  if (verified) return { ok: true as const, required: REQUIRED_MIGRATION };
  // D1 records migrations in d1_migrations; the Node runtime in vv_runtime_migrations.
  const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('d1_migrations','vv_runtime_migrations')").all<{ name: string }>()).results.map(r => r.name);
  let applied: string | null = null;
  for (const table of tables) {
    const row = await env.DB.prepare(`SELECT max(name) AS name FROM ${table}`).first<{ name: string | null }>();
    if (row?.name && (!applied || row.name > applied)) applied = row.name;
  }
  // Names are zero-padded, so string order is migration order.
  const ok = applied !== null && applied >= REQUIRED_MIGRATION;
  // Schema only moves forward while this isolate lives; cache a pass, never a failure.
  if (ok) verified = true;
  return { ok, required: REQUIRED_MIGRATION, applied };
}
