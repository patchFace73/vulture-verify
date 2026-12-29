import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { REQUIRED_MIGRATION, schemaStatus } from '../src/schema';
import worker, { app } from '../src/worker';
import type { Env } from '../src/types';
const bindings = env as unknown as Env & { TEST_MIGRATIONS: { name: string }[] };
describe('迁移版本防护', () => {
  it('REQUIRED_MIGRATION 等于最新迁移文件：新增迁移时必须同步', () => {
    expect(REQUIRED_MIGRATION).toBe(bindings.TEST_MIGRATIONS.at(-1)!.name);
  });
  it('已迁移时 /health 为 ok', async () => {
    expect(await (await app.request('/health', {}, bindings)).json()).toMatchObject({ status: 'ok' });
  });
  it('迁移落后时 /health 返回 503 schema_behind；定时清理跳过并记录，不执行依赖新索引的 SQL', async () => {
    // A fresh module instance so the cached pass from other tests does not apply.
    vi.resetModules();
    const fresh = await import('../src/schema');
    const behind = { prepare: (sql: string) => ({
      all: async () => ({ results: [{ name: 'd1_migrations' }] }),
      first: async () => (/max\(name\)/.test(sql) ? { name: '0011_unknown_time_index.sql' } : null),
      bind() { return this; }
    }) } as unknown as D1Database;
    expect(await fresh.schemaStatus({ DB: behind })).toMatchObject({ ok: false, applied: '0011_unknown_time_index.sql', required: REQUIRED_MIGRATION });
    const { app: freshApp, default: freshWorker } = await import('../src/worker');
    const response = await freshApp.request('/health', {}, { ...bindings, DB: behind });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ status: 'schema_behind', applied: '0011_unknown_time_index.sql' });
    const logs: string[] = [], spy = vi.spyOn(console, 'log').mockImplementation(line => { logs.push(String(line)); });
    try { await freshWorker.scheduled!({} as ScheduledController, { ...bindings, DB: behind } as Env, {} as ExecutionContext); }
    finally { spy.mockRestore(); }
    expect(logs.map(l => JSON.parse(l))).toContainEqual(expect.objectContaining({ event: 'cleanup', outcome: 'skipped', reason: 'schema_behind' }));
  });
  it('正常清理写一条结构化日志，只含计数', async () => {
    const logs: string[] = [], spy = vi.spyOn(console, 'log').mockImplementation(line => { logs.push(String(line)); });
    try { await worker.scheduled!({} as ScheduledController, bindings, {} as ExecutionContext); } finally { spy.mockRestore(); }
    const entry = logs.map(l => JSON.parse(l)).find(l => l.event === 'cleanup');
    expect(entry).toMatchObject({ outcome: 'done', removed: expect.any(Number), failed: expect.any(Number), processed: expect.any(Number), remaining: expect.any(Number) });
    expect(Object.keys(entry).sort()).toEqual(['at', 'event', 'failed', 'outcome', 'processed', 'remaining', 'removed']);
    expect((await schemaStatus(bindings)).ok).toBe(true);
  });
});
