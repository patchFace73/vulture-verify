import { Hono } from 'hono';
import type { App, Mailbox } from '../types';
import { AppError, assert, readJsonObject } from '../errors';
import { audit, allowMailbox, checkRateLimit, requireMailbox, requireOwner, requireScope, rateLimit } from '../auth/access';
import { encrypt } from '../auth/crypto';
import { verifyOwnerFactor } from '../auth/owner-factor';
import { parseAccounts, previewAccounts } from './import';
import { type MicrosoftCredentials } from './credentials';
import { refreshMailbox } from './refresh';
import { refreshImap } from './imap';

export const sourceRoutes = new Hono<App>();
for (const [route, source] of [['outlook', 'outlook_graph'], ['imap', 'imap']] as const) {
sourceRoutes.post(`/${route}/import`, async c => {
  const p = c.get('principal'); requireScope(p, 'mail:manage');
  const body = await readJsonObject<{ text: string; confirm?: boolean; duplicates?: 'skip' | 'overwrite' }>(c.req);
  assert(typeof body.text === 'string' && body.text.length <= 2_000_000, 'invalid_input', '导入文本无效或过大');
  if (!body.confirm) return c.json(previewAccounts(body.text));
  assert(body.duplicates === undefined || ['skip', 'overwrite'].includes(body.duplicates), 'invalid_input', '重复账号处理方式无效');
  assert(p.mailboxIds === null, 'forbidden', '受限 Key 不能批量创建或覆盖范围外连接', 403);
  const { accounts, failures } = parseAccounts(body.text);
  assert(accounts.length + failures.length <= 200, 'invalid_input', '单次最多导入 200 个账号');
  const uniqueEmails = [...new Set(accounts.map(a => a.email))];
  const existingMap = new Map<string, Mailbox>();
  if (uniqueEmails.length) {
    const existingRows = (await c.env.DB.prepare('SELECT * FROM vv_mailboxes WHERE source=? AND address IN (SELECT value FROM json_each(?))').bind(source, JSON.stringify(uniqueEmails)).all<Mailbox>()).results;
    for (const row of existingRows) existingMap.set(row.address, row);
  }
  type ImportRow = { line: number; email?: string; status: string; mailbox_id?: string; error?: string };
  const results: ImportRow[] = failures.map(f => ({ line: f.line, status: 'error', error: f.error }));
  let pendingEntries: { item: ImportRow; statements: D1PreparedStatement[]; checkIndex: number; applyMap: () => void }[] = [];
  const stagedEmails = new Set<string>();
  const flushBatch = async () => {
    if (!pendingEntries.length) return;
    const batch = pendingEntries;
    pendingEntries = [];
    stagedEmails.clear();
    const statements = batch.flatMap(entry => entry.statements);
    try {
      const batchRes = await c.env.DB.batch(statements);
      let cursor = 0;
      for (const entry of batch) {
        const entryRes = batchRes.slice(cursor, cursor + entry.statements.length);
        cursor += entry.statements.length;
        if (entryRes[entry.checkIndex]?.meta.changes !== 1) {
          results.push({ line: entry.item.line, email: entry.item.email, status: 'error', error: 'not_found' });
          continue;
        }
        entry.applyMap();
        results.push(entry.item);
      }
    } catch {
      // Fallback row-by-row so one failing account never falsely reports others as imported or throws 500.
      for (const entry of batch) {
        try {
          const entryRes = await c.env.DB.batch(entry.statements);
          if (entryRes[entry.checkIndex]?.meta.changes !== 1) {
            results.push({ line: entry.item.line, email: entry.item.email, status: 'error', error: 'not_found' });
            continue;
          }
          entry.applyMap();
          results.push(entry.item);
        } catch (err) {
          results.push({ line: entry.item.line, email: entry.item.email, status: 'error', error: err instanceof AppError ? err.code : 'storage_failed' });
        }
      }
    }
  };
  for (const account of accounts) {
    try {
      // Flush pending writes if the same address appears again inside this
      // chunk so skip/overwrite consults the committed existingMap row.
      if (stagedEmails.has(account.email)) await flushBatch();
      const existing = existingMap.get(account.email);
      const isLive = Boolean(existing && !existing.deleted_at);
      if (isLive && body.duplicates !== 'overwrite') { results.push({ line: account.line, email: account.email, status: 'skipped', mailbox_id: existing!.id }); continue; }
      const now = Date.now();
      let id: string, credentialId: string;
      const statements: D1PreparedStatement[] = [];
      if (existing && existing.deleted_at) {
        statements.push(
          c.env.DB.prepare('UPDATE vv_mailboxes SET address=? WHERE id=? AND deleted_at IS NOT NULL').bind(`${source}:deleted:${existing.id}`, existing.id)
        );
        id = `mb_${crypto.randomUUID()}`;
        credentialId = `cred_${crypto.randomUUID()}`;
      } else {
        id = existing?.id || `mb_${crypto.randomUUID()}`;
        credentialId = existing?.credential_id || `cred_${crypto.randomUUID()}`;
      }
      const credential: MicrosoftCredentials = { email: account.email, password: account.password, clientId: account.clientId, refreshToken: account.refreshToken };
      const cipher = await encrypt(JSON.stringify(credential), c.env.MASTER_KEY, `credential:${credentialId}`);
      let checkIndex = 0;
      if (isLive) {
        statements.push(
          c.env.DB.prepare(`INSERT INTO vv_credentials(id,encrypted,created_at)
            SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL)
            ON CONFLICT(id) DO UPDATE SET encrypted=excluded.encrypted,version=version+1,lease_owner=NULL,lease_until=NULL,retry_after=NULL
            WHERE EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL)`).bind(credentialId, cipher, now, id, id),
          c.env.DB.prepare("UPDATE vv_mailboxes SET credential_id=?,status='unverified',auth_status='unverified',read_status='unverified',enabled=1,retry_after=NULL,config='{}' WHERE id=? AND deleted_at IS NULL")
            .bind(credentialId, id),
          c.env.DB.prepare('DELETE FROM vv_refresh_slots WHERE mailbox_id=?').bind(id)
        );
        checkIndex = 1;
      } else {
        statements.push(
          c.env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)').bind(credentialId, cipher, now),
          c.env.DB.prepare("INSERT INTO vv_mailboxes(id,source,address,name,credential_id,status,created_at) VALUES(?,?,?,?,?,'unverified',?)")
            .bind(id, source, account.email, account.email, credentialId, now)
        );
        checkIndex = statements.length - 1;
      }
      const item: ImportRow = { line: account.line, email: account.email, status: isLive ? 'overwritten' : 'imported', mailbox_id: id };
      stagedEmails.add(account.email);
      pendingEntries.push({
        item,
        statements,
        checkIndex,
        applyMap: () => { existingMap.set(account.email, { ...(existing as Mailbox), id, source, address: account.email, credential_id: credentialId, deleted_at: null }); }
      });
      if (pendingEntries.reduce((sum, e) => sum + e.statements.length, 0) >= 50) await flushBatch();
    } catch (error) {
      results.push({ line: account.line, email: account.email, status: 'error', error: error instanceof AppError ? error.code : 'storage_failed' });
    }
  }
  await flushBatch();
  await audit(c.env, p.kind === 'owner' ? 'owner' : p.id, `${route}.import`, null);
  return c.json({ items: results.sort((a, b) => a.line - b.line) });
});
sourceRoutes.get(`/${route}/accounts`, async c => {
  const p = c.get('principal'); requireScope(p, 'mail:read');
  const result = await c.env.DB.prepare("SELECT id,address,name,status,auth_status,read_status,enabled,retry_after,created_at FROM vv_mailboxes WHERE source=? AND deleted_at IS NULL ORDER BY address").bind(source).all<{ id: string }>();
  return c.json({ items: result.results.filter(row => allowMailbox(p, row.id)) });
});
sourceRoutes.post(`/${route}/export`, async c => {
  const p = c.get('principal'); requireScope(p, 'credentials:export');
  const body = await readJsonObject<{ ids: string[]; password?: string; totp?: string; recovery_code?: string }>(c.req);
  assert(Array.isArray(body.ids) && body.ids.length > 0 && body.ids.length <= 200 && body.ids.every(id => typeof id === 'string'), 'invalid_input', '请选择 1–200 个账号');
  if (p.kind !== 'owner') {
    await checkRateLimit(c.env, 'export:global', 20, 300);
    await rateLimit(c.env, `export:${p.id}`, 5, 300);
    await rateLimit(c.env, 'export:global', 20, 300);
  }
  try {
    if (p.kind === 'owner') requireOwner(p, true);
    else await verifyOwnerFactor(c.env, body, 'reauth_required');
  } catch (e) { await audit(c.env, p, `${route}.credentials.export`, null, 'denied'); throw e; }
  const uniqueIds = [...new Set(body.ids)];
  for (const id of uniqueIds) requireMailbox(p, id);
  const rows = (await c.env.DB.prepare('SELECT * FROM vv_mailboxes WHERE source=? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))').bind(source, JSON.stringify(uniqueIds)).all<Mailbox>()).results;
  const byId = new Map(rows.map(r => [r.id, r]));
  assert(byId.size === uniqueIds.length && rows.every(r => Boolean(r.credential_id)), 'not_found', '账号不存在', 404);
  const credIds = [...new Set(rows.map(r => r.credential_id!))];
  const credRows = (await c.env.DB.prepare('SELECT id,encrypted FROM vv_credentials WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(credIds)).all<{ id: string; encrypted: string }>()).results;
  const credMap = new Map(credRows.map(r => [r.id, r.encrypted]));
  const { decrypt, masterKeys } = await import('../auth/crypto');
  const lines: string[] = [];
  for (const id of uniqueIds) {
    const box = byId.get(id)!;
    assert(credMap.has(box.credential_id!), 'credential_missing', '凭据不存在', 409);
    const credentials = JSON.parse(await decrypt(credMap.get(box.credential_id!)!, masterKeys(c.env), `credential:${box.credential_id}`)) as MicrosoftCredentials;
    lines.push([credentials.email, credentials.password, credentials.clientId, credentials.refreshToken].join('----'));
  }
  await audit(c.env, p.kind === 'owner' ? 'owner' : p.id, `${route}.credentials.export`, body.ids.join(','));
  return c.json({ format: 'four-field-txt', text: lines.join('\n') });
});
}
sourceRoutes.post('/mailboxes/:id/refresh', async c => {
  const p = c.get('principal'); requireScope(p, 'mail:read'); requireMailbox(p, c.req.param('id'));
  const box = await c.env.DB.prepare('SELECT * FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL').bind(c.req.param('id')).first<Mailbox>();
  assert(box, 'not_found', '邮箱不存在', 404); assert(box.enabled, 'mailbox_disabled', '邮箱已停用', 409);
  if (box.source === 'domain') return c.json({ status: 'ok', archived: 0, reason: 'push_delivery' });
  return c.json(await refreshMailbox(c.env, box));
});
sourceRoutes.post('/imap/accounts/:id/test', async c => {
  const p = c.get('principal'); requireScope(p, 'mail:read'); requireMailbox(p, c.req.param('id'));
  const box = await c.env.DB.prepare("SELECT * FROM vv_mailboxes WHERE id=? AND source='imap' AND deleted_at IS NULL").bind(c.req.param('id')).first<Mailbox>();
  assert(box, 'not_found', 'IMAP 账号不存在', 404); assert(box.enabled, 'mailbox_disabled', '邮箱已停用', 409);
  return c.json(await refreshImap(c.env, box, undefined, Date.now() + 30_000, undefined, true));
});
