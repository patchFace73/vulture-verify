import { Hono, type Context } from 'hono';
import type { App, Mailbox } from '../types';
import { AppError, assert, readJsonObject } from '../errors';
import { allowMailbox, audit, checkRateLimit, rateLimit, requireMailbox, requireOwner, requireScope } from '../auth/access';
import { verifyOwnerFactor } from '../auth/owner-factor';
import { encrypt } from '../auth/crypto';
import { urlConfig, parseUrlMail, previewUrlMail, type UrlConfig } from './url-parse';
import { extractConfigured } from '../rules/engine';
import { fetchUrl } from './url-http';
import { loadUrlConfig, loadUrlConfigWithVersion } from './url';

export const urlRoutes = new Hono<App>();
async function boxFor(c: Context<App>, id: string) {
  requireMailbox(c.get('principal'), id);
  const box = await c.env.DB.prepare("SELECT * FROM vv_mailboxes WHERE id=? AND source='url' AND deleted_at IS NULL").bind(id).first<Mailbox>();
  assert(box, 'not_found', 'URL 来源不存在', 404);
  return box;
}
const summary = (config: UrlConfig) => ({ origin: new URL(config.url).origin, headers: Object.keys(config.headers),
  allow_http: config.allow_http, timeout_ms: config.timeout_ms, max_bytes: config.max_bytes,
  mapping: config.mapping, trusted_received_at: config.trusted_received_at, time_format: config.time_format });
urlRoutes.get('/url-sources', async c => {
  const p = c.get('principal'); requireScope(p, 'mail:read');
  const rows = await c.env.DB.prepare("SELECT id,address,name,status,enabled,retry_after FROM vv_mailboxes WHERE source='url' AND deleted_at IS NULL ORDER BY name,id").all<{ id: string }>();
  return c.json({ items: rows.results.filter(row => allowMailbox(p, row.id)) });
});
// One source definition as accepted by create and import: name, optional
// logical address, and the fetch/mapping config (flat or under `config`).
function sourceInput(p: Context<App>['var']['principal'], body: any) {
  assert(body && typeof body === 'object' && !Array.isArray(body), 'invalid_input', 'URL 来源格式无效');
  const config = urlConfig(body.config ?? body);
  if (config.allow_http) requireOwner(p);
  assert(typeof body.name === 'string' && body.name.trim().length > 0 && body.name.length <= 100, 'invalid_name', '请填写来源名称（最多 100 字符）');
  assert(body.address == null || typeof body.address === 'string' && body.address.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.address), 'invalid_address', '逻辑邮箱地址无效');
  return { name: body.name.trim() as string, address: (body.address?.toLowerCase() || null) as string | null, config };
}
async function insertSource(c: Context<App>, input: ReturnType<typeof sourceInput>) {
  const id = `mb_${crypto.randomUUID()}`, credentialId = `cred_${crypto.randomUUID()}`, address = input.address || `url:${id}`;
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)').bind(credentialId, await encrypt(JSON.stringify(input.config), c.env.MASTER_KEY, `credential:${credentialId}`), Date.now()),
    c.env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,credential_id,created_at) VALUES(?,'url',?,?,?,?)").bind(id, address, input.name, credentialId, Date.now())
  ]);
  return { id, address, credentialId };
}
urlRoutes.post('/url-sources', async c => {
  const p = c.get('principal'); requireScope(p, 'mail:manage');
  assert(p.mailboxIds === null, 'forbidden', '受限 Key 不能创建范围外来源', 403);
  const input = sourceInput(p, await readJsonObject(c.req));
  if (input.address) {
    const existing = await c.env.DB.prepare("SELECT id,deleted_at FROM vv_mailboxes WHERE source='url' AND address=?").bind(input.address).first<{ id: string; deleted_at: number | null }>();
    if (existing?.deleted_at) {
      await c.env.DB.prepare("UPDATE vv_mailboxes SET address=? WHERE id=? AND deleted_at IS NOT NULL").bind(`url:deleted:${existing.id}`, existing.id).run();
    } else assert(!existing, 'address_exists', '此 URL 逻辑邮箱已存在', 409);
  }
  const { id, address } = await insertSource(c, input);
  await audit(c.env, p.kind === 'owner' ? 'owner' : p.id, 'url.create', id);
  return c.json({ id, address, name: input.name, status: 'unverified', config: summary(input.config) }, 201);
});
// Export carries full configs, header values included (they often hold tokens),
// so it is a credential export: credentials:export, recent verification, audit.
// Merge an incoming PATCH/preview body against an existing stored config.
// When changing URL origin without explicitly supplying replacement headers,
// drop inherited headers so stored credentials never leak to another origin.
function mergeUrlConfig(old: UrlConfig | null, body: any): UrlConfig {
  const patch = body && typeof body === 'object' ? (body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : body) : {};
  const merged = urlConfig({ ...(old ?? {}), ...patch });
  if (old && patch.url !== undefined && patch.headers === undefined) {
    if (new URL(merged.url).origin !== new URL(old.url).origin) merged.headers = {};
  }
  return merged;
}
urlRoutes.post('/url-sources/export', async c => {
  const p = c.get('principal'); requireScope(p, 'credentials:export');
  const body = await readJsonObject<{ ids: unknown; password?: string; totp?: string; recovery_code?: string }>(c.req);
  assert(Array.isArray(body.ids) && body.ids.length > 0 && body.ids.length <= 200 && body.ids.every(id => typeof id === 'string'), 'invalid_input', '请选择 URL 来源');
  if (p.kind !== 'owner') {
    await checkRateLimit(c.env, 'export:global', 20, 300);
    await rateLimit(c.env, `export:${p.id}`, 5, 300);
    await rateLimit(c.env, 'export:global', 20, 300);
  }
  try {
    if (p.kind === 'owner') requireOwner(p, true);
    else await verifyOwnerFactor(c.env, body, 'reauth_required');
  } catch (e) { await audit(c.env, p, 'url.credentials.export', null, 'denied'); throw e; }
  const uniqueIds = [...new Set(body.ids as string[])];
  for (const id of uniqueIds) requireMailbox(p, id);
  const rows = (await c.env.DB.prepare("SELECT * FROM vv_mailboxes WHERE source='url' AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(uniqueIds)).all<Mailbox>()).results;
  const byId = new Map(rows.map(r => [r.id, r]));
  assert(byId.size === uniqueIds.length, 'not_found', 'URL 来源不存在', 404);
  const credIds = [...new Set(rows.map(r => r.credential_id).filter((id): id is string => Boolean(id)))];
  const credRows = credIds.length
    ? (await c.env.DB.prepare('SELECT id,encrypted FROM vv_credentials WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(credIds)).all<{ id: string; encrypted: string }>()).results
    : [];
  const credMap = new Map(credRows.map(r => [r.id, r.encrypted]));
  const items = [];
  for (const id of uniqueIds) {
    const box = byId.get(id)!;
    assert(box.credential_id && credMap.has(box.credential_id), 'credential_missing', 'URL 凭据缺失', 409);
    const { decrypt, masterKeys } = await import('../auth/crypto');
    const config = JSON.parse(await decrypt(credMap.get(box.credential_id)!, masterKeys(c.env), `credential:${box.credential_id}`)) as UrlConfig;
    items.push({ name: box.name, address: box.address.startsWith('url:') ? null : box.address, config });
  }
  await audit(c.env, p.kind === 'owner' ? 'owner' : p.id, 'url.credentials.export', (body.ids as string[]).join(','));
  return c.json({ format: 'v-verify-url-sources', version: 1, text: JSON.stringify({ format: 'v-verify-url-sources', version: 1, items }, null, 2) });
});
// Import: the export file, a single source object, or an array of them.
// Preview masks header values; confirm creates or (overwrite) replaces by address.
urlRoutes.post('/url-sources/import', async c => {
  const p = c.get('principal'); requireScope(p, 'mail:manage');
  assert(p.mailboxIds === null, 'forbidden', '受限 Key 不能导入范围外来源', 403);
  const body = await readJsonObject<{ text: unknown; confirm?: boolean; duplicates?: 'skip' | 'overwrite' }>(c.req);
  assert(typeof body.text === 'string' && body.text.length <= 1_000_000, 'invalid_input', '导入内容无效或过大');
  assert(body.duplicates === undefined || ['skip', 'overwrite'].includes(body.duplicates), 'invalid_input', '重复来源处理方式无效');
  let parsed: any;
  try { parsed = JSON.parse(body.text); } catch { assert(false, 'invalid_json', '导入内容不是有效 JSON'); }
  const list: unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [parsed];
  assert(list.length > 0 && list.length <= 200, 'invalid_input', '一次最多导入 200 个来源');
  const rows = list.map((item, index) => { try { return { index: index + 1, input: sourceInput(p, item) }; } catch (e) { return { index: index + 1, error: e instanceof Error ? e.message : '格式无效' }; } });
  if (!body.confirm) return c.json({
    items: rows.filter(r => r.input).map(r => ({ index: r.index, name: r.input!.name, address: r.input!.address, origin: new URL(r.input!.config.url).origin,
      headers: Object.fromEntries(Object.keys(r.input!.config.headers).map(k => [k, '••••'])) })),
    errors: rows.filter(r => r.error).map(r => ({ index: r.index, error: r.error }))
  });
  const addresses = [...new Set(rows.map(r => r.input?.address).filter((a): a is string => Boolean(a)))];
  const existingMap = new Map<string, Mailbox>();
  if (addresses.length) {
    const existingRows = (await c.env.DB.prepare("SELECT * FROM vv_mailboxes WHERE source='url' AND address IN (SELECT value FROM json_each(?))").bind(JSON.stringify(addresses)).all<Mailbox>()).results;
    for (const row of existingRows) existingMap.set(row.address, row);
  }
  const results: { index: number; status: string; id?: string; error?: string }[] = rows.filter(r => r.error).map(r => ({ index: r.index, status: 'error', error: r.error }));
  for (const row of rows) {
    if (!row.input) continue;
    try {
      const existing = row.input.address ? existingMap.get(row.input.address) ?? null : null;
      if (existing && !existing.deleted_at && body.duplicates !== 'overwrite') { results.push({ index: row.index, status: 'skipped', id: existing.id }); continue; }
      if (existing && !existing.deleted_at) {
        if (!existing.credential_id) {
          results.push({ index: row.index, status: 'error', error: '邮箱已被删除或缺少凭据' });
          continue;
        }
        const cipher = await encrypt(JSON.stringify(row.input.config), c.env.MASTER_KEY, `credential:${existing.credential_id}`);
        const batchRes = await c.env.DB.batch([
          c.env.DB.prepare("UPDATE vv_mailboxes SET name=?,status='unverified',enabled=1,retry_after=NULL WHERE id=? AND deleted_at IS NULL AND credential_id=?")
            .bind(row.input.name, existing.id, existing.credential_id),
          c.env.DB.prepare('UPDATE vv_credentials SET encrypted=?,version=version+1 WHERE id=? AND EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL AND credential_id=?)')
            .bind(cipher, existing.credential_id, existing.id, existing.credential_id),
          c.env.DB.prepare('DELETE FROM vv_refresh_slots WHERE mailbox_id=?').bind(existing.id)
        ]);
        if (batchRes[0].meta.changes !== 1) {
          results.push({ index: row.index, status: 'error', error: '邮箱已被删除或缺少凭据' });
          continue;
        }
        results.push({ index: row.index, status: 'overwritten', id: existing.id });
      } else {
        if (existing?.deleted_at) await c.env.DB.prepare('UPDATE vv_mailboxes SET address=? WHERE id=? AND deleted_at IS NOT NULL').bind(`url:deleted:${existing.id}`, existing.id).run();
        const inserted = await insertSource(c, row.input);
        if (row.input.address) existingMap.set(row.input.address, { ...(existing as Mailbox), id: inserted.id, address: inserted.address, credential_id: inserted.credentialId, deleted_at: null });
        results.push({ index: row.index, status: 'imported', id: inserted.id });
      }
    } catch (error) {
      results.push({ index: row.index, status: 'error', error: error instanceof AppError ? error.code : 'storage_failed' });
    }
  }
  await audit(c.env, p.kind === 'owner' ? 'owner' : p.id, 'url.import', null);
  return c.json({ items: results.sort((a, b) => a.index - b.index) });
});
urlRoutes.get('/url-sources/:id', async c => {
  requireScope(c.get('principal'), 'mail:manage');
  const box = await boxFor(c, c.req.param('id'));
  return c.json({ id: box.id, name: box.name, address: box.address, config: summary(await loadUrlConfig(c.env, box)) });
});
urlRoutes.patch('/url-sources/:id', async c => {
  const p = c.get('principal'); requireScope(p, 'mail:manage');
  const box = await boxFor(c, c.req.param('id')), body = await readJsonObject<Record<string, unknown>>(c.req);
  const { config: old, version } = await loadUrlConfigWithVersion(c.env, box), config = mergeUrlConfig(old, body);
  if (config.allow_http && (!old.allow_http || new URL(config.url).origin !== new URL(old.url).origin)) requireOwner(p);
  const name = body.name ?? box.name;
  assert(typeof name === 'string' && name.trim().length > 0 && name.length <= 100, 'invalid_name', '来源名称无效');
  const cipher = await encrypt(JSON.stringify(config), c.env.MASTER_KEY, `credential:${box.credential_id!}`);
  const batchRes = await c.env.DB.batch([
    c.env.DB.prepare('UPDATE vv_credentials SET encrypted=?,version=version+1 WHERE id=? AND version=? AND EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL AND credential_id=?)')
      .bind(cipher, box.credential_id!, version, box.id, box.credential_id!),
    c.env.DB.prepare("UPDATE vv_mailboxes SET name=?,status='unverified',retry_after=NULL WHERE id=? AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM vv_credentials WHERE id=? AND version=? AND encrypted=?)")
      .bind(name.trim(), box.id, box.credential_id!, version + 1, cipher),
    c.env.DB.prepare('DELETE FROM vv_refresh_slots WHERE mailbox_id=? AND EXISTS(SELECT 1 FROM vv_credentials WHERE id=? AND version=? AND encrypted=?)')
      .bind(box.id, box.credential_id!, version + 1, cipher)
  ]);
  if (batchRes[0].meta.changes !== 1) {
    const stillLive = await c.env.DB.prepare("SELECT id FROM vv_mailboxes WHERE id=? AND source='url' AND deleted_at IS NULL").bind(box.id).first();
    assert(stillLive, 'not_found', 'URL 来源已删除', 404);
    assert(false, 'credential_changed', '来源配置在更新期间发生变化，请刷新后重试', 409);
  }
  await audit(c.env, p.kind === 'owner' ? 'owner' : p.id, 'url.update', box.id);
  return c.json({ status: 'ok', config: summary(config) });
});
async function preview(c: Context<App>, box?: Mailbox) {
  const p = c.get('principal'); requireScope(p, 'mail:manage'); requireScope(p, 'mail:read');
  if (!box) assert(p.mailboxIds === null, 'forbidden', '受限 Key 只能预览已授权来源', 403);
  const body = await readJsonObject<{ sample?: unknown; content_type?: unknown }>(c.req);
  const old = box ? await loadUrlConfig(c.env, box) : null;
  const config = mergeUrlConfig(old, body);
  if (config.allow_http && (!old?.allow_http || new URL(config.url).origin !== new URL(old.url).origin)) requireOwner(p);
  let bytes: Uint8Array, contentType: string;
  if (body.sample !== undefined) {
    assert(typeof body.sample === 'string' && (body.content_type === undefined || typeof body.content_type === 'string'), 'invalid_sample', '样本格式无效');
    bytes = new TextEncoder().encode(body.sample); contentType = body.content_type || '';
  } else {
    const response = await fetchUrl(config);
    assert(response.status >= 200 && response.status < 300, 'upstream_failure', 'URL 预览抓取失败', 502);
    bytes = response.bytes; contentType = response.contentType;
  }
  const parsed = await parseUrlMail(bytes, contentType, config, { runDefaultExtract: false });
  parsed.extraction = await extractConfigured(c.env, { sender: parsed.mail.senderAddress, subject: parsed.mail.subject, text: parsed.mail.text, html: parsed.mail.html });
  return c.json(previewUrlMail(parsed));
}
urlRoutes.post('/url-sources/preview', c => preview(c));
urlRoutes.post('/url-sources/:id/preview', async c => preview(c, await boxFor(c, c.req.param('id'))));
