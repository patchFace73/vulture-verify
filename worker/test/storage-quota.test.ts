import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/worker';
import type { Env } from '../src/types';

const bindings = env as unknown as Env;
afterEach(() => vi.restoreAllMocks());
function login(error: Error) {
  const failingEnv = { ...bindings, DB: { prepare: () => { throw error; } } as unknown as D1Database };
  return app.request(`${bindings.APP_ORIGIN}/auth/login`, { method: 'POST', headers: { Origin: bindings.APP_ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'synthetic' }) }, failingEnv);
}
describe('D1 日配额耗尽', () => {
  it.each(['read', 'write'])('%s 配额返回503且不泄露提供商诊断文本', async kind => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-13T23:59:58.300Z'));
    const response = await login(new Error(`D1_ERROR: Your account has exceeded D1's free tier daily row ${kind} limit. SQL/private-credential`));
    expect(response.status).toBe(503); expect(response.headers.get('Retry-After')).toBe('2');
    const text = await response.text();
    expect(JSON.parse(text).error.code).toBe('storage_quota_exceeded');
    expect(text).not.toContain('SQL'); expect(text).not.toContain('private-credential');
  });
  it('嵌套cause识别配额，在UTC零点按新的一日给出重试时间', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-14T00:00:00Z'));
    const error = new Error('Database operation failed', { cause: new Error("Your account has exceeded D1's free tier daily row write limit.") });
    const response = await login(error);
    expect(response.status).toBe(503); expect(response.headers.get('Retry-After')).toBe('86400');
  });
  it('普通数据库异常不伪装为配额错误或暴露SQL，cause环可终止', async () => {
    const error = new Error('D1_ERROR: secret SQL diagnostic'); error.cause = error;
    const response = await login(error);
    expect(response.status).toBe(500); expect(response.headers.get('Retry-After')).toBeNull();
    const data = await response.json(); expect(data.error.code).toBe('internal_error');
    expect(JSON.stringify(data)).not.toContain('secret SQL');
  });
});
