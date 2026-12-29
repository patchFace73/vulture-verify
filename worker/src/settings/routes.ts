import { Hono } from 'hono';
import type { App } from '../types';
import { assert, readJsonObject } from '../errors';
import { requireOwner, SCOPES, audit } from '../auth/access';
import { randomToken, sha256 } from '../auth/crypto';
import { FILTER_LIMIT, filterInput } from '../mail/sender-filter';

export const settingsRoutes = new Hono<App>();
settingsRoutes.use('*', async (c, next) => { requireOwner(c.get('principal')); await next(); });
settingsRoutes.get('/settings', async c => {
  const rows = await c.env.DB.prepare("SELECT key,value FROM vv_settings WHERE key NOT LIKE 'login_%' AND key NOT LIKE 'cleanup_%'").all<{ key: string; value: string }>();
  return c.json({ ...Object.fromEntries(rows.results.map(r => [r.key, JSON.parse(r.value)])), domains: c.env.DOMAINS, catch_all: c.env.CATCH_ALL });
});
settingsRoutes.patch('/settings', async c => {
  const body = await readJsonObject<Record<string, unknown>>(c.req, 'invalid_input', '设置格式无效');
  const supported = ['mail_ttl_seconds', 'mail_retention_days', 'extraction_retention_seconds', 'delete_extracted_mail', 'audit_retention_days'];
  const statements: D1PreparedStatement[] = [];
  for (const [key, value] of Object.entries(body)) {
    assert(supported.includes(key), 'invalid_setting', '设置项不支持');
    if (key === 'mail_ttl_seconds') assert(typeof value === 'number' && Number.isInteger(value) && value >= 180 && value <= 300, 'invalid_ttl', '有效期必须为 180–300 秒');
    if (key === 'mail_retention_days') assert(value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 36500, 'invalid_retention', '邮件保留天数无效');
    if (key === 'extraction_retention_seconds') assert(typeof value === 'number' && Number.isSafeInteger(value) && value >= 300 && value <= 3650 * 86400, 'invalid_retention', '提取记录保留时间至少 300 秒');
    if (key === 'audit_retention_days') assert(value === null || typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3650, 'invalid_retention', '日志保留天数为 1–3650，留空永久');
    if (key === 'delete_extracted_mail') assert(typeof value === 'boolean', 'invalid_input', '联动删除设置无效');
    statements.push(c.env.DB.prepare('UPDATE vv_settings SET value=? WHERE key=?').bind(JSON.stringify(value), key));
  }
  if (statements.length) await c.env.DB.batch(statements);
  await audit(c.env, 'owner', 'settings.update', null);
  return c.json({ status: 'ok' });
});
settingsRoutes.get('/sender-filters', async c => {
  const rows = await c.env.DB.prepare(`SELECT f.*,b.address AS mailbox_address FROM vv_sender_filters f
    LEFT JOIN vv_mailboxes b ON b.id=f.mailbox_id ORDER BY f.action,f.created_at DESC LIMIT ${FILTER_LIMIT}`).all();
  return c.json({ items: rows.results, limit: FILTER_LIMIT });
});
settingsRoutes.post('/sender-filters', async c => {
  const filter = filterInput(await readJsonObject(c.req)), id = `sf_${crypto.randomUUID()}`;
  const result = await c.env.DB.prepare(`INSERT INTO vv_sender_filters(id,action,sender,sender_match,mailbox_id,note,created_at)
    SELECT ?,?,?,?,?,?,?
    WHERE (SELECT count(*) FROM vv_sender_filters)<?
      AND (? IS NULL OR EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND source='domain' AND deleted_at IS NULL))`)
    .bind(id, filter.action, filter.sender, filter.sender_match, filter.mailbox_id, filter.note, Date.now(), FILTER_LIMIT, filter.mailbox_id, filter.mailbox_id).run();
  if (!result.meta.changes) {
    if (filter.mailbox_id) {
      const box = await c.env.DB.prepare("SELECT id FROM vv_mailboxes WHERE id=? AND source='domain' AND deleted_at IS NULL").bind(filter.mailbox_id).first();
      assert(box, 'invalid_filter', '只能为现有域名邮箱设置过滤', 400);
    }
    assert(false, 'filter_limit', `最多保存 ${FILTER_LIMIT} 条发件人过滤`, 409);
  }
  await audit(c.env, 'owner', 'sender_filter.create', id);
  return c.json({ id, ...filter }, 201);
});
settingsRoutes.delete('/sender-filters/:id', async c => {
  const deleted = await c.env.DB.prepare('DELETE FROM vv_sender_filters WHERE id=?').bind(c.req.param('id')).run();
  if (deleted.meta.changes) await audit(c.env, 'owner', 'sender_filter.delete', c.req.param('id'));
  return c.json({ status: 'ok' });
});
settingsRoutes.get('/api-keys', async c => {
  const rows = await c.env.DB.prepare('SELECT id,name,scopes,mailbox_ids,expires_at,revoked_at,rate_limit,created_at,last_used_at FROM vv_api_keys ORDER BY created_at DESC').all();
  return c.json({ items: rows.results });
});
settingsRoutes.post('/api-keys', async c => {
  requireOwner(c.get('principal'), true);
  const body = await readJsonObject<Record<string, unknown>>(c.req);
  assert(typeof body.name === 'string' && body.name.trim().length > 0 && body.name.length <= 100, 'invalid_input', '请输入 Key 名称');
  assert(Array.isArray(body.scopes) && body.scopes.length > 0 && body.scopes.every((s: unknown) => typeof s === 'string' && SCOPES.includes(s)), 'invalid_scopes', '权限范围无效');
  const scopes = [...new Set(body.scopes as string[])];
  // 2FA entries are grouped by issuer now; keys are scoped by mailbox only.
  const rawMailboxIds = body.mailbox_ids;
  assert(rawMailboxIds == null || (Array.isArray(rawMailboxIds) && rawMailboxIds.length <= 500 && rawMailboxIds.every((s: unknown) => typeof s === 'string' && s.length > 0 && s.length <= 100)), 'invalid_resources', '资源范围无效');
  const mailboxIds = rawMailboxIds == null ? null : [...new Set(rawMailboxIds as string[])];
  const expiresAt = body.expires_at;
  assert(expiresAt == null || (typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()), 'invalid_expiry', 'Key 过期时间无效');
  const limit = body.rate_limit ?? 60;
  assert(typeof limit === 'number' && Number.isInteger(limit) && limit > 0 && limit <= 10000, 'invalid_limit', '限流设置无效');
  const key = `vv_${randomToken()}`, id = `key_${crypto.randomUUID()}`;
  await c.env.DB.prepare('INSERT INTO vv_api_keys(id,name,hash,scopes,mailbox_ids,expires_at,rate_limit,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(id, body.name.trim(), await sha256(key), JSON.stringify(scopes), mailboxIds === null ? null : JSON.stringify(mailboxIds), expiresAt ?? null, limit, Date.now()).run();
  await audit(c.env, 'owner', 'api_key.create', id);
  return c.json({ id, key, warning: '仅本次展示，请妥善保存' }, 201);
});
settingsRoutes.delete('/api-keys/:id', async c => {
  const id = c.req.param('id');
  const updated = await c.env.DB.prepare('UPDATE vv_api_keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL').bind(Date.now(), id).run();
  if (updated.meta.changes) await audit(c.env, 'owner', 'api_key.revoke', id);
  return c.json({ status: 'ok' });
});
// Log categories map to fixed SQL fragments (never user text) over the action
// names written by audit() calls across worker/src.
export const AUDIT_CATEGORIES: Record<string, string> = {
  login: "action IN ('login','reauthenticate')",
  export: "(action LIKE '%.export' OR action='otp.secret.read')",
  security: "(action LIKE 'security.%' OR action LIKE 'api_key.%')",
  rules: "(action LIKE 'rule.%' OR action='mail.reextract')",
  otp: "action LIKE 'otp.%'",
  sources: "(action LIKE 'url.%' OR action LIKE 'outlook.%' OR action LIKE 'imap.%')",
  maintenance: "(action LIKE 'maintenance.%' OR action='settings.update' OR action LIKE 'sender_filter.%')",
  mail: "(action IN ('mail.delete','mail.restore','mail.clear') OR action LIKE 'mailbox.%')"
};
settingsRoutes.get('/audit', async c => {
  const before = Number(c.req.query('before') || Date.now() + 1);
  assert(Number.isSafeInteger(before), 'invalid_cursor', '审计游标无效');
  const beforeId = c.req.query('before_id') || '';
  assert(beforeId.length <= 128, 'invalid_cursor', '审计游标无效');
  const category = c.req.query('category') || '';
  assert(!category || Object.hasOwn(AUDIT_CATEGORIES, category), 'invalid_filter', '日志类别无效');
  const failed = c.req.query('failed');
  assert(failed === undefined || failed === '1' || failed === '0', 'invalid_filter', '失败筛选无效');
  const cursorSql = beforeId ? '(created_at,id)<(?,?)' : 'created_at<?';
  const cursorParams = beforeId ? [before, beforeId] : [before];
  const where = [cursorSql, ...(category ? [AUDIT_CATEGORIES[category]] : []), ...(failed === '1' ? ["result NOT IN ('ok','partial')"] : [])];
  const rows = await c.env.DB.prepare(`SELECT * FROM vv_audit_events WHERE ${where.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT 100`).bind(...cursorParams).all();
  return c.json({ items: rows.results, categories: Object.keys(AUDIT_CATEGORIES) });
});
