import { Hono } from 'hono';
import type { App } from '../types';
import { assert, readJsonObject, readOptionalJsonObject } from '../errors';
import { audit, checkRateLimit, requireOwner, requireScope, rateLimit } from '../auth/access';
import { decrypt, masterKeys } from '../auth/crypto';
import { verifyOwnerFactor } from '../auth/owner-factor';
import { advanceHotp, createEntriesBatch, createEntry, entryFor, entryLabel, findDuplicateSecrets, publicEntry, totpCode, updateEntry, type OtpRow } from './service';
import { parseImport, twoFauthText, otpUri, type OtpInput } from './formats';
// `allow_duplicate: true` on create / update saves an entry whose secret
// matches an existing one (the owner saw the 409 and chose to keep both).
const allowDuplicate = (body: unknown) => Boolean(body && typeof body === 'object' && (body as { allow_duplicate?: unknown }).allow_duplicate === true);
export const otpRoutes = new Hono<App>();
otpRoutes.get('/otp/entries', async c => {
  const p = c.get('principal'); requireScope(p, 'otp:read');
  const rows = await c.env.DB.prepare('SELECT * FROM vv_otp_entries ORDER BY is_favorite DESC,issuer,name,id').all<OtpRow>();
  return c.json({ items: rows.results.map(publicEntry), server_time: new Date().toISOString() });
});
otpRoutes.post('/otp/entries', async c => { const body = await readJsonObject(c.req); return c.json(await createEntry(c.env, c.get('principal'), body, { allowDuplicate: allowDuplicate(body) }), 201); });
otpRoutes.patch('/otp/entries/:id', async c => { const body = await readJsonObject(c.req); return c.json(await updateEntry(c.env, c.get('principal'), c.req.param('id'), body, { allowDuplicate: allowDuplicate(body) })); });
otpRoutes.delete('/otp/entries/:id', async c => {
  const p = c.get('principal'), entry = await entryFor(c.env, p, c.req.param('id'), 'otp:manage');
  assert(c.req.query('confirm') === 'delete', 'confirmation_required', '请确认删除此 OTP 条目');
  await c.env.DB.batch([c.env.DB.prepare('DELETE FROM vv_otp_issuances WHERE entry_id=?').bind(entry.id), c.env.DB.prepare('DELETE FROM vv_otp_entries WHERE id=?').bind(entry.id)]);
  await audit(c.env, p, 'otp.delete', entry.id); return c.json({ status: 'ok' });
});
otpRoutes.post('/otp/entries/:id/secret', async c => {
  const p = c.get('principal'); requireScope(p, 'credentials:export'); requireScope(p, 'otp:read');
  const body = await readOptionalJsonObject<{ password?: string; totp?: string; recovery_code?: string }>(c.req);
  if (p.kind !== 'owner') {
    await checkRateLimit(c.env, 'export:global', 20, 300);
    await rateLimit(c.env, `export:${p.id}`, 5, 300);
    await rateLimit(c.env, 'export:global', 20, 300);
  }
  try {
    if (p.kind === 'owner') requireOwner(p, true);
    else await verifyOwnerFactor(c.env, body ?? {}, 'reauth_required');
  } catch (e) {
    await audit(c.env, p, 'otp.secret.read', c.req.param('id'), 'denied');
    throw e;
  }
  const entry = await entryFor(c.env, p, c.req.param('id'));
  const secret = await decrypt(entry.secret, masterKeys(c.env), `otp:${entry.id}`);
  const uri = otpUri({ ...entry, secret });
  await audit(c.env, p, 'otp.secret.read', entry.id);
  return c.json({ id: entry.id, name: entry.name, issuer: entry.issuer, kind: entry.kind, secret, uri });
});
otpRoutes.get('/otp/:id/code', async c => c.json(await totpCode(c.env, c.get('principal'), c.req.param('id'))));
otpRoutes.post('/otp/:id/advance', async c => c.json(await advanceHotp(c.env, c.get('principal'), c.req.param('id'), c.req.header('Idempotency-Key') || '')));
otpRoutes.post('/otp/import', async c => {
  const p = c.get('principal'); requireScope(p, 'otp:manage');
  const body = await readJsonObject<{ text: string; confirm?: boolean; indexes?: number[]; include_duplicates?: boolean }>(c.req);
  const parsed = parseImport(body.text);
  const index = await findDuplicateSecrets(c.env, parsed.items.map(i => i.entry.secret));
  if (!body.confirm) {
    // Preview marks items repeating an existing entry or an earlier item in the full file.
    const seen = new Map<string, number>(), duplicates = new Map<number, string>(), kinds = new Map<number, 'existing' | 'batch'>();
    for (const item of parsed.items) {
      const existing = index.get(item.entry.secret), earlier = seen.get(item.entry.secret);
      if (existing) { duplicates.set(item.index, `已有条目「${entryLabel(existing)}」`); kinds.set(item.index, 'existing'); }
      else if (earlier !== undefined) { duplicates.set(item.index, `本次导入第 ${earlier} 项`); kinds.set(item.index, 'batch'); }
      else seen.set(item.entry.secret, item.index);
    }
    return c.json({ format: parsed.format, errors: parsed.errors, duplicates: duplicates.size,
      items: parsed.items.map(({ index: i, entry }) => ({ index: i, ...entry, secret: '••••••••', duplicate_of: duplicates.get(i) ?? null, duplicate_kind: kinds.get(i) ?? null })) });
  }
  assert(body.indexes === undefined || Array.isArray(body.indexes) && body.indexes.every(Number.isSafeInteger), 'invalid_import', '导入选择无效');
  const selected = body.indexes ? new Set(body.indexes) : null;
  const skipped: { index: number; status: string; error?: string; duplicate_of?: string }[] = parsed.errors.map(e => ({ index: e.index, status: 'error', error: e.message }));
  const toCreate: { index: number; entry: OtpInput; duplicateOf?: string }[] = [];
  // Track batch duplicates only across selected items so deselecting item #1
  // allows importing item #2 cleanly when include_duplicates is false.
  const seen = new Map<string, number>();
  for (const item of parsed.items) {
    if (selected && !selected.has(item.index)) continue;
    const existing = index.get(item.entry.secret), earlier = seen.get(item.entry.secret);
    let duplicateOf: string | undefined;
    if (existing) duplicateOf = `已有条目「${entryLabel(existing)}」`;
    else if (earlier !== undefined) duplicateOf = `本次导入第 ${earlier} 项`;
    else seen.set(item.entry.secret, item.index);
    // Duplicates are skipped unless the owner asked for them after seeing the preview.
    if (duplicateOf && body.include_duplicates !== true) {
      skipped.push({ index: item.index, status: 'duplicate', duplicate_of: duplicateOf });
      continue;
    }
    toCreate.push({ index: item.index, entry: item.entry, duplicateOf });
  }
  const created = await createEntriesBatch(c.env, p, toCreate);
  // Preserve original index order (errors first for compatibility, then processed items in index order).
  const errItems = skipped.filter(r => r.status === 'error');
  const bodyItems = [...skipped.filter(r => r.status !== 'error'), ...created].sort((a, b) => a.index - b.index);
  return c.json({ format: parsed.format, items: [...errItems, ...bodyItems] });
});
otpRoutes.post('/otp/export', async c => {
  const p = c.get('principal'); requireScope(p, 'credentials:export'); requireScope(p, 'otp:read');
  const body = await readJsonObject<{ ids: string[]; format: 'uris' | '2fauth'; password?: string; totp?: string; recovery_code?: string }>(c.req);
  assert(Array.isArray(body.ids) && body.ids.length > 0 && body.ids.length <= 1000 && body.ids.every(id => typeof id === 'string'), 'invalid_input', '请选择导出条目');
  assert(['uris', '2fauth'].includes(body.format), 'invalid_input', '导出格式无效');
  if (p.kind !== 'owner') {
    await checkRateLimit(c.env, 'export:global', 20, 300);
    await rateLimit(c.env, `export:${p.id}`, 5, 300);
    await rateLimit(c.env, 'export:global', 20, 300);
  }
  try {
    if (p.kind === 'owner') requireOwner(p, true);
    else await verifyOwnerFactor(c.env, body, 'reauth_required');
  } catch (e) {
    await audit(c.env, p, 'otp.export', null, 'denied');
    throw e;
  }
  const uniqueIds = [...new Set(body.ids)];
  const rows = (await c.env.DB.prepare('SELECT * FROM vv_otp_entries WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(uniqueIds)).all<OtpRow>()).results;
  const byId = new Map(rows.map(r => [r.id, r]));
  assert(byId.size === uniqueIds.length, 'not_found', 'OTP 条目不存在', 404);
  const keys = masterKeys(c.env);
  const entries: OtpInput[] = [];
  for (const id of uniqueIds) {
    const entry = byId.get(id)!;
    entries.push({ ...entry, secret: await decrypt(entry.secret, keys, `otp:${id}`) });
  }
  const text = body.format === 'uris' ? entries.map(otpUri).join('\n') : twoFauthText(entries);
  await audit(c.env, p, 'otp.export', body.ids.join(','));
  return c.json({ format: body.format === 'uris' ? 'otpauth-uri-list' : '2fauth-schema1', text });
});
// PRD public endpoints. Explicit CRUD routes above take precedence over :id.
otpRoutes.get('/otp', async c => {
  const p = c.get('principal'); requireScope(p, 'otp:read');
  const name = c.req.query('name'); assert(name && name.length <= 320, 'name_required', '请指定 OTP 账户名');
  const matches = (await c.env.DB.prepare('SELECT id FROM vv_otp_entries WHERE name=?').bind(name).all<{ id: string }>()).results;
  assert(matches.length > 0, 'not_found', 'OTP 条目不存在', 404);
  assert(matches.length === 1, 'ambiguous_resource', '同名 OTP 条目不唯一，请指定 id', 409);
  return c.json(await totpCode(c.env, p, matches[0].id));
});
otpRoutes.get('/otp/:id', async c => c.json(await totpCode(c.env, c.get('principal'), c.req.param('id'))));
otpRoutes.post('/otp/:id/next', async c => c.json(await advanceHotp(c.env, c.get('principal'), c.req.param('id'), c.req.header('Idempotency-Key') || '')));
