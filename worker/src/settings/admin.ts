import { Hono } from 'hono';
import type { App, Env } from '../types';
import { assert, readJsonObject } from '../errors';
import { audit, requireOwner } from '../auth/access';
import { schemaStatus, REQUIRED_MIGRATION } from '../schema';
import { cleanup, credentialIdsFor, mailboxDeletionStatements } from '../mail/cleanup';

// Settings → 数据库 / Worker 配置 / 立即清理. Modelled on cloudflare_temp_email's
// DatabaseManager, WorkerConfig and Maintenance pages, minus what this project
// must not do from a browser: migrations need maintenance mode and an encrypted
// backup first (docs/runbooks/cloudflare.md), and there is no custom SQL.
export const adminRoutes = new Hono<App>();
adminRoutes.use('*', async (c, next) => { requireOwner(c.get('principal')); await next(); });

const TABLES = ['vv_mailboxes', 'vv_messages', 'vv_extractions', 'vv_otp_entries', 'vv_rules', 'vv_api_keys', 'vv_audit_events', 'vv_sessions', 'vv_sender_filters'] as const;
const runtimeOf = (env: Env) => env.RUNTIME || (env.ASSETS ? 'cloudflare' : 'node');
adminRoutes.get('/admin/database', async c => {
  const schema = await schemaStatus(c.env);
  const counts = await c.env.DB.batch(TABLES.map(t => c.env.DB.prepare(`SELECT count(*) AS n FROM ${t}`)));
  // Reuse object and cleanup_job counts from their aggregate queries so neither table is scanned twice.
  const [live, objects, jobs, last] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT count(*) AS n FROM vv_messages WHERE deleted_at IS NULL'),
    c.env.DB.prepare('SELECT count(*) AS n,COALESCE(sum(size),0) AS bytes FROM vv_objects'),
    c.env.DB.prepare('SELECT count(*) AS n,COALESCE(sum(attempts>0),0) AS retrying FROM vv_cleanup_jobs'),
    c.env.DB.prepare("SELECT value FROM vv_settings WHERE key='cleanup_last_run'")
  ]);
  const objRow = objects.results[0] as { n: number; bytes: number };
  const jobRow = jobs.results[0] as { n: number; retrying: number };
  const tableMap: Record<string, number> = Object.fromEntries(TABLES.map((t, i) => [t, (counts[i].results[0] as { n: number }).n]));
  tableMap.vv_objects = objRow.n;
  tableMap.vv_cleanup_jobs = jobRow.n;
  const rawSize = (counts[0].meta as { size_after?: number }).size_after;
  return c.json({
    runtime: runtimeOf(c.env),
    schema: { ok: schema.ok, required: REQUIRED_MIGRATION, applied: 'applied' in schema ? schema.applied : REQUIRED_MIGRATION },
    size_bytes: typeof rawSize === 'number' && rawSize > 0 ? rawSize : null,
    tables: tableMap,
    messages_live: (live.results[0] as { n: number }).n,
    objects: objRow, cleanup_jobs: jobRow,
    cleanup_last_run: last.results[0] ? JSON.parse((last.results[0] as { value: string }).value) : null,
    migrate_command: runtimeOf(c.env) === 'node' ? '重启容器或运行迁移脚本（Node 启动时自动应用迁移）' : 'node scripts/cloudflare-migrate.mjs --source artifacts/private/source.json'
  });
});
// Non-secret variables only; secrets are reported as configured or not, never returned.
adminRoutes.get('/admin/config', c => {
  const e = c.env;
  return c.json({
    runtime: runtimeOf(e),
    vars: { APP_ORIGIN: e.APP_ORIGIN, DOMAINS: e.DOMAINS, CATCH_ALL: e.CATCH_ALL, MAINTENANCE_MODE: e.MAINTENANCE_MODE === 'true',
      MIN_ADDRESS_LEN: e.MIN_ADDRESS_LEN ?? null, MAX_ADDRESS_LEN: e.MAX_ADDRESS_LEN ?? null, ADDRESS_CHARSET: e.ADDRESS_CHARSET ?? null },
    secrets: { MASTER_KEY: Boolean(e.MASTER_KEY), MASTER_KEY_PREVIOUS: Boolean(e.MASTER_KEY_PREVIOUS), MAINTENANCE_TOKEN: Boolean(e.MAINTENANCE_TOKEN) },
    bindings: { DB: Boolean(e.DB), BUCKET: Boolean(e.BUCKET), ASSETS: Boolean(e.ASSETS) },
    schedule: 'hourly'
  });
});

const BATCH = 500;
async function oldMail(env: Env, days: number) {
  const before = Date.now() - days * 86_400_000;
  // Drive from vv_mailboxes so SQLite uses vv_messages_retention(mailbox_id, created_at).
  const rows = (await env.DB.prepare('SELECT m.id FROM vv_mailboxes b CROSS JOIN vv_messages m WHERE m.mailbox_id=b.id AND m.deleted_at IS NULL AND m.created_at<=? LIMIT ?').bind(before, BATCH).all<{ id: string }>()).results;
  let processed = 0;
  if (rows.length) {
    const now = Date.now();
    const idsJson = JSON.stringify(rows.map(r => r.id));
    // Set-based json_each executes in 3 statements regardless of how many mailboxes
    // the 500 messages span, staying well within D1 Free's 50-query invocation cap.
    const batchRes = await env.DB.batch([
      env.DB.prepare(`UPDATE vv_messages SET deleted_at=COALESCE(deleted_at,?),text_body=NULL,html_body=NULL,summary='',subject='',sender='',sender_address=''
        WHERE id IN (SELECT value FROM json_each(?)) AND (deleted_at IS NULL OR text_body IS NOT NULL OR html_body IS NOT NULL OR summary<>'' OR subject<>'' OR sender<>'' OR sender_address<>'')`).bind(now, idsJson),
      env.DB.prepare('DELETE FROM vv_extractions WHERE message_id IN (SELECT value FROM json_each(?))').bind(idsJson),
      env.DB.prepare(`INSERT INTO vv_cleanup_jobs(key,next_attempt) SELECT key,? FROM vv_objects
        WHERE message_id IN (SELECT value FROM json_each(?))
        ON CONFLICT(key) DO UPDATE SET next_attempt=MIN(vv_cleanup_jobs.next_attempt,excluded.next_attempt)`).bind(now, idsJson)
    ]);
    processed = batchRes[0].meta.changes;
  }
  const left = await env.DB.prepare('SELECT count(*) AS n FROM vv_mailboxes b CROSS JOIN vv_messages m WHERE m.mailbox_id=b.id AND m.deleted_at IS NULL AND m.created_at<=?').bind(before).first<{ n: number }>();
  return { processed, remaining: left?.n ?? 0 };
}
async function expiredAddresses(env: Env) {
  const now = Date.now();
  const rows = (await env.DB.prepare("SELECT id FROM vv_mailboxes WHERE source='domain' AND deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at<=? LIMIT 50").bind(now).all<{ id: string }>()).results;
  let processed = 0;
  if (rows.length) {
    const ids = rows.map(r => r.id);
    const credIds = await credentialIdsFor(env, ids);
    const batchRes = await env.DB.batch(mailboxDeletionStatements(env, ids, credIds, 'delete', now));
    processed = batchRes[0].meta.changes;
  }
  const left = await env.DB.prepare("SELECT count(*) AS n FROM vv_mailboxes WHERE source='domain' AND deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at<=?").bind(now).first<{ n: number }>();
  return { processed, remaining: left?.n ?? 0 };
}
async function oldLogs(env: Env, days: number) {
  const before = Date.now() - days * 86_400_000;
  const result = await env.DB.prepare('DELETE FROM vv_audit_events WHERE id IN (SELECT id FROM vv_audit_events INDEXED BY vv_audit_events_time WHERE created_at<=? LIMIT ?)').bind(before, BATCH).run();
  const left = await env.DB.prepare('SELECT count(*) AS n FROM vv_audit_events WHERE created_at<=?').bind(before).first<{ n: number }>();
  return { processed: result.meta.changes, remaining: left?.n ?? 0 };
}
// Each call does a bounded amount of work and reports what is left, so a large
// backlog is cleared by repeating the action rather than one unbounded write.
adminRoutes.post('/admin/cleanup', async c => {
  const p = c.get('principal'); requireOwner(p, true);
  const { action, days } = await readJsonObject<{ action: string; days?: number }>(c.req);
  const needsDays = action === 'old_mail' || action === 'old_logs';
  assert(!needsDays || Number.isInteger(days) && days! >= 1 && days! <= 3650, 'invalid_days', '天数为 1–3650');
  let result: { processed: number; remaining: number; removed?: number; failed?: number };
  if (action === 'scheduled') { const r = await cleanup(c.env); result = { removed: r.removed, failed: r.failed, processed: r.processed, remaining: r.remaining }; }
  else if (action === 'old_mail') result = await oldMail(c.env, days!);
  else if (action === 'expired_addresses') result = await expiredAddresses(c.env);
  else if (action === 'old_logs') result = await oldLogs(c.env, days!);
  else assert(false, 'invalid_action', '不支持的清理操作');
  await audit(c.env, 'owner', `maintenance.${action}`, needsDays ? `${days}d` : null, result!.remaining ? 'partial' : 'ok');
  return c.json({ status: 'ok', action, ...result! });
});
