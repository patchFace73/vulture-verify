// Fork of cloudflare_temp_email's Hono HTTP/email/scheduled Worker entry.
// Only V Verify routes are registered; upstream public/sending APIs are removed.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { App, Env } from './types';
import { AppError, isD1DailyQuotaError } from './errors';
import { authRoutes } from './auth/routes';
import { authenticate } from './auth/access';
import { mailRoutes } from './mail/routes';
import { settingsRoutes } from './settings/routes';
import { securityRoutes } from './auth/security';
import { adminRoutes } from './settings/admin';
import { sourceRoutes } from './sources/routes';
import { ruleRoutes } from './rules/routes';
import { otpRoutes } from './otp/routes';
import { urlRoutes } from './sources/url-routes';
import { email } from './mail/domain';
import { cleanup } from './mail/cleanup';
import { constantTimeEqual } from './auth/crypto';
import { schemaStatus } from './schema';
import { log } from './log';

export const app = new Hono<App>();
app.use('*', async (c, next) => {
  await next();
  const contentType = c.res.headers.get('Content-Type') || '';
  if (c.req.path.startsWith('/assets/') && (c.res.status === 200 || c.res.status === 304) && !contentType.includes('text/html')) {
    c.header('Cache-Control', 'public, max-age=31536000, immutable');
  } else {
    c.header('Cache-Control', 'no-store');
  }
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
});
app.use('*', bodyLimit({ maxSize: 6 * 1024 * 1024, onError: c => c.json({ status: 'error', error: { code: 'body_too_large', message: '请求体过大' }, server_time: new Date().toISOString() }, 413) }));
app.use('*', async (c, next) => {
  if (c.env.MAINTENANCE_MODE === 'true' && c.req.path === '/_maintenance/storage-state' && c.req.method === 'GET') {
    if (!c.env.MAINTENANCE_TOKEN || !constantTimeEqual(c.req.header('Authorization') || '', `Bearer ${c.env.MAINTENANCE_TOKEN}`)) return c.json({status:'error'},401);
    const tables = await c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*'").all();
    const objects = await c.env.BUCKET.list({limit:1});
    return c.json({status:'ok',empty:tables.results.length === 0 && objects.objects.length === 0 && !objects.truncated});
  }
  if (c.env.MAINTENANCE_MODE === 'true' && c.req.path !== '/health') {
    c.header('Retry-After', '120');
    return c.json({ status: 'error', error: { code: 'maintenance', message: '系统正在维护，请稍后重试' } }, 503);
  }
  await next();
});
app.onError((err, c) => {
  if (isD1DailyQuotaError(err)) {
    const now = Date.now(), day = 86_400_000;
    c.header('Retry-After', String(Math.ceil((day - now % day) / 1000)));
    return c.json({ status: 'error', error: { code: 'storage_quota_exceeded', message: '存储服务当天配额已用尽，请在配额恢复后重试' }, server_time: new Date(now).toISOString() }, 503);
  }
  const actual = err instanceof AppError ? err : (err instanceof Error && err.cause instanceof AppError ? err.cause : err);
  const known = actual instanceof AppError;
  const syntax = actual instanceof SyntaxError && !['GET', 'HEAD'].includes(c.req.method);
  if (known && actual.status === 429) c.header('Retry-After', String(actual.retryAfter ?? 60));
  // Never serialize error.message for unexpected errors: providers often embed
  // URLs, credentials or mail fragments in their exception text.
  return c.json({ status: 'error', error: { code: known ? actual.code : syntax ? 'invalid_json' : 'internal_error',
    message: known ? actual.message : syntax ? 'JSON 格式无效' : '请求失败，请稍后重试' }, server_time: new Date().toISOString() }, known ? actual.status : syntax ? 400 : 500);
});
app.get('/health', async c => {
  if (c.env.MAINTENANCE_MODE === 'true') return c.json({ status: 'maintenance', service: 'v-verify' });
  // Code deployed ahead of its migrations is unhealthy, so the post-deploy check fails loudly.
  const schema = await schemaStatus(c.env);
  return schema.ok ? c.json({ status: 'ok', service: 'v-verify' }) : c.json({ status: 'schema_behind', service: 'v-verify', required: schema.required, applied: schema.applied }, 503);
});
app.route('/auth', authRoutes);
app.use('/api/v1/*', authenticate);
app.route('/api/v1', mailRoutes);
app.route('/api/v1', sourceRoutes);
app.route('/api/v1', urlRoutes);
app.route('/api/v1', otpRoutes);
app.route('/api/v1', ruleRoutes);
app.route('/api/v1', settingsRoutes);
app.route('/api/v1', securityRoutes);
app.route('/api/v1', adminRoutes);
app.notFound(async c => {
  const path = c.req.path;
  if (/^\/(api|auth|open_api|user_api|admin|telegram|external|redeem_api|_maintenance)(\/|$)/.test(path)) {
    return c.json({ status: 'error', error: { code: 'not_found', message: '接口不存在' }, server_time: new Date().toISOString() }, 404);
  }
  if (!c.env.ASSETS) return c.text('前端尚未构建', 503);
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const isAssetPath = path.startsWith('/assets/') || /\.(?:js|mjs|css|woff2?|ttf|svg|png|jpe?g|webp|gif|ico|map|json|txt)$/i.test(path);
  if (isAssetPath && (res.headers.get('Content-Type') || '').includes('text/html')) {
    return c.text('Not found', 404);
  }
  return res;
});
export default {
  fetch: app.fetch,
  email,
  scheduled: async (_event: ScheduledController, env: Env) => {
    if (env.MAINTENANCE_MODE === 'true') return;
    const schema = await schemaStatus(env);
    // Skip rather than run cleanup SQL that needs indexes the database lacks.
    if (!schema.ok) { log('cleanup', { outcome: 'skipped', reason: 'schema_behind', required: schema.required, applied: schema.applied }); return; }
    log('cleanup', { outcome: 'done', ...await cleanup(env) });
  }
};
