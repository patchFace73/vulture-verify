// Fixed synthetic keys in the isolated performance DB only. No production data.
import { rateLimit } from '../src/auth/access';
import type { Env } from '../src/types';
export default { async fetch(request: Request, env: Env & { PROBE_KEY?: string }) {
  if (!env.PROBE_KEY || request.headers.get('Authorization') !== `Bearer ${env.PROBE_KEY}` || request.method !== 'POST') return new Response('Not found', { status: 404 });
  if (new URL(request.url).pathname === '/auth-check') return new Response(null, { status: 204 });
  const key = `diagnostic:${crypto.randomUUID()}`, checks = [];
  try {
    for (const step of ['insert', 'same_window', 'next_window']) {
      try {
        if (step === 'next_window') await env.DB.prepare('UPDATE vv_rate_limits SET window=0 WHERE key=?').bind(key).run();
        await rateLimit(env, key, 10, 300);
        checks.push({ step, passed: true });
      } catch (e) {
        // Every query above uses only a random synthetic key, no user values.
        checks.push({ step, passed: false, error: e instanceof Error ? e.message : 'unknown', cause: e instanceof Error && e.cause instanceof Error ? e.cause.message : null });
      }
    }
  } finally {
    try { await env.DB.prepare('DELETE FROM vv_rate_limits WHERE key=?').bind(key).run(); checks.push({ step: 'cleanup', passed: true }); }
    catch (e) { checks.push({ step: 'cleanup', passed: false, error: e instanceof Error ? e.message : 'unknown', cause: e instanceof Error && e.cause instanceof Error ? e.cause.message : null }); }
  }
  return Response.json({ checks, passed: checks.every(c => c.passed) });
} };
