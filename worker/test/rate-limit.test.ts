import { env } from 'cloudflare:workers';
import { afterEach, expect, it, vi } from 'vitest';
import { rateLimit } from '../src/auth/access';
import { app } from '../src/worker';
import type { Env } from '../src/types';

const bindings = env as unknown as Env;
afterEach(() => vi.restoreAllMocks());
function metered() {
  const writes: number[] = [];
  function wrap(raw: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(raw, { get(target, key) {
      if (key === 'bind') return (...args: unknown[]) => wrap(target.bind(...args));
      if (key === 'first') return async () => {
        const result = await target.all(); writes.push(result.meta.rows_written);
        return result.results[0] ?? null;
      };
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    }});
  }
  const DB = new Proxy(bindings.DB, { get(target, key) {
    if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql));
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  }});
  return { bindings: {...bindings, DB}, writes };
}

it('并发限流原子封顶；拒绝流量的实际D1写行数为零，下一窗口恢复', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const m = metered();
  const results = await Promise.allSettled(Array.from({length: 50}, () => rateLimit(m.bindings, 'concurrent', 5)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(5);
  for (const result of results) if (result.status === 'rejected') expect(result.reason.code).toBe('rate_limited');
  expect(await env.DB.prepare("SELECT count FROM vv_rate_limits WHERE key='concurrent'").first('count')).toBe(5);
  m.writes.length = 0;
  for (let i = 0; i < 100; i++) await expect(rateLimit(m.bindings, 'concurrent', 5)).rejects.toMatchObject({code: 'rate_limited'});
  expect(m.writes).toHaveLength(100); expect(m.writes.every(n => n === 0)).toBe(true);
  clock.mockReturnValue(1_800_000_060_000);
  await rateLimit(m.bindings, 'concurrent', 5);
  expect(await env.DB.prepare("SELECT count FROM vv_rate_limits WHERE key='concurrent'").first('count')).toBe(1);
});

it('登录全局限流先封顶，轮换IP不能继续新增限流行', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const m = metered();
  const login = (ip: string) => app.request(`${bindings.APP_ORIGIN}/auth/login`, {
    method: 'POST', headers: {Origin: bindings.APP_ORIGIN, 'CF-Connecting-IP': ip, 'Content-Type': 'application/json'},
    body: JSON.stringify({password: 'synthetic-not-a-real-password'})
  }, m.bindings);
  for (let i = 0; i < 30; i++) expect((await login(`198.51.100.${i}`)).status).toBe(503); // no owner fixture
  m.writes.length = 0;
  for (let i = 30; i < 80; i++) expect((await login(`198.51.100.${i}`)).status).toBe(429);
  expect(m.writes.every(n => n === 0)).toBe(true);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM vv_rate_limits').first('n')).toBe(31);
  expect(await env.DB.prepare("SELECT count FROM vv_rate_limits WHERE key='login:global'").first('count')).toBe(30);
});

it('单 IP 刷登录达上限后不再消耗全局额度，其他 IP 仍可登录且 429 返回动态 Retry-After', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_010_000); // 10s into 300s window -> 290s remaining
  const login = (ip: string) => app.request(`${bindings.APP_ORIGIN}/auth/login`, {
    method: 'POST', headers: { Origin: bindings.APP_ORIGIN, 'CF-Connecting-IP': ip, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-not-a-real-password' })
  }, bindings);
  for (let i = 0; i < 10; i++) expect((await login('203.0.113.9')).status).toBe(503);
  const blocked = await login('203.0.113.9');
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('Retry-After'))).toBe(290);
  // 20 more attempts from the same blocked IP must NOT push login:global to 30.
  for (let i = 0; i < 20; i++) expect((await login('203.0.113.9')).status).toBe(429);
  expect(await env.DB.prepare("SELECT count FROM vv_rate_limits WHERE key='login:global'").first('count')).toBe(10);
  // Owner on a different IP is NOT locked out.
  expect((await login('203.0.113.42')).status).toBe(503);
});
