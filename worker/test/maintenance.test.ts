import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import worker, { app } from '../src/worker';
import type { Env } from '../src/types';

it('maintenance stops HTTP auth/rate-limit writes, email acceptance and scheduled deletion', async () => {
  const bindings = { ...env, MAINTENANCE_MODE: 'true' } as unknown as Env;
  await env.DB.prepare("INSERT INTO vv_sessions(hash,csrf,expires_at,reauth_at,created_at) VALUES('expired','test',0,0,0)").run();
  for (const path of ['/auth/login', '/api/v1/mailboxes', '/api/v1/otp', '/']) {
    const response = await app.request(`https://verify.test${path}`, { method: 'POST', body: '{}' }, bindings);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('120');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  }
  expect(await app.request('https://verify.test/health', {}, bindings).then(r => r.json())).toMatchObject({status:'maintenance'});
  expect(await env.DB.prepare('SELECT count(*) n FROM vv_rate_limits').first('n')).toBe(0);
  // Maintenance rejects before touching a stream/envelope or accepting data.
  await expect(worker.email({} as ForwardableEmailMessage, bindings)).rejects.toThrow('Maintenance');
  await worker.scheduled({} as ScheduledController, bindings);
  expect(await env.DB.prepare('SELECT count(*) n FROM vv_sessions').first('n')).toBe(1);
  expect((await app.request('https://verify.test/_maintenance/storage-state',{},bindings)).status).toBe(401);
  const protectedEnv={...bindings,MAINTENANCE_TOKEN:'synthetic-maintenance-token'};
  const storage=await app.request('https://verify.test/_maintenance/storage-state',{headers:{Authorization:'Bearer synthetic-maintenance-token'}},protectedEnv);
  expect(await storage.json()).toEqual({status:'ok',empty:false});
});
