import { Hono, type Context } from 'hono';
import type { App, Mailbox } from '../types';
import { AppError, assert, readJsonObject } from '../errors';
import { log } from '../log';
import { audit, requireScope, requireMailbox, allowMailbox, revalidatePrincipal } from '../auth/access';
import { createDomainMailbox } from './domain';
import { filters, filterSql, localCode } from './query';
import { messageBody } from './archive';
import { authorizedMessage } from './messages';
import { DELETE_GRACE_MS, deleteMailbox, deleteMailboxes, deleteMessageIds, deleteMessages, restoreMessageIds } from './cleanup';
import { claimRefreshSlot, completeRefreshSlot, refreshMailbox, waitRefreshSlot } from '../sources/refresh';
import { ensureGraphMime } from '../sources/graph-mime';

export const mailRoutes = new Hono<App>();
async function getMailbox(c: Context<App>, id: string, includeDeleted = false): Promise<Mailbox> {
	requireMailbox(c.get('principal'), id);
	const mailbox = await c.env.DB.prepare(
		`SELECT * FROM vv_mailboxes WHERE id=? ${includeDeleted ? '' : 'AND deleted_at IS NULL'}`
	)
		.bind(id)
		.first<Mailbox>();
	assert(mailbox, 'not_found', '邮箱不存在', 404);
	return mailbox;
}
mailRoutes.get('/mailboxes', async c => {
	const p = c.get('principal');
	requireScope(p, 'mail:read');
	const where: string[] = [];
	const params: unknown[] = [];
	if (c.req.query('include_deleted') !== '1') where.push('b.deleted_at IS NULL');
	const source = c.req.query('source');
	if (source) { where.push('b.source=?'); params.push(source); }
	if (p.mailboxIds !== null) {
		if (!p.mailboxIds.length) return c.json({ items: [] });
		where.push('b.id IN (SELECT value FROM json_each(?))');
		params.push(JSON.stringify(p.mailboxIds));
	}
	const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
	const indexHint = c.req.query('include_deleted') !== '1' && source ? ' INDEXED BY vv_mailboxes_source_active_list' : '';
	const rows = await c.env.DB.prepare(
		`SELECT b.id,b.source,b.address,b.name,b.status,b.auth_status,b.read_status,b.enabled,b.deleted_at,b.expires_at,b.ttl_seconds,b.retention_days,b.retention_mode,b.extraction_retention_seconds,b.delete_extracted_mail,b.retry_after,
			(SELECT count(*) FROM vv_messages m INDEXED BY vv_messages_unread WHERE m.mailbox_id=b.id AND m.is_read=0 AND m.deleted_at IS NULL) AS unread,
			(SELECT m.received_at FROM vv_messages m WHERE m.mailbox_id=b.id AND m.deleted_at IS NULL AND m.received_at IS NOT NULL ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_received_at
			FROM vv_mailboxes b${indexHint} ${whereSql} ORDER BY b.address,b.id`
	).bind(...params).all<Mailbox>();
	return c.json({ items: rows.results });
});
mailRoutes.post('/mailboxes', async c => {
	const p = c.get('principal');
	requireScope(p, 'mail:manage');
	assert(p.mailboxIds === null, 'forbidden', '受限 Key 不能创建范围外邮箱', 403);
	const body = await readJsonObject<{ prefix?: unknown; domain?: unknown; expires_at?: unknown; ttl_seconds?: unknown }>(c.req);
	assert(
		(body.prefix === undefined || body.prefix === null || typeof body.prefix === 'string') &&
			(body.domain === undefined || body.domain === null || typeof body.domain === 'string'),
		'invalid_input',
		'邮箱参数无效'
	);
	const created = await createDomainMailbox(c.env, {
		prefix: body.prefix ?? undefined,
		domain: body.domain ?? undefined,
		expires_at: body.expires_at,
		ttl_seconds: body.ttl_seconds
	} as { prefix?: string; domain?: string; expires_at?: number | null; ttl_seconds?: number | null });
	await audit(c.env, p, 'mailbox.create', created.id);
	return c.json(created, 201);
});
// Validates one mailbox's policy patch and returns its UPDATE; shared by the
// single PATCH and the batch endpoint so both apply identical rules.
function policyStatement(env: Context<App>['env'], box: Mailbox, body: any): D1PreparedStatement {
	assert(body && typeof body === 'object' && !Array.isArray(body), 'invalid_input', '邮箱设置格式无效');
	assert(
		body.enabled === undefined || typeof body.enabled === 'boolean' || body.enabled === 0 || body.enabled === 1,
		'invalid_input',
		'启用状态无效'
	);
	const enabled = body.enabled === undefined ? box.enabled : Number(body.enabled);
	const ttl = body.ttl_seconds === undefined ? box.ttl_seconds : body.ttl_seconds;
	const retention = body.retention_days === undefined ? box.retention_days : body.retention_days;
	// Preserve the existing PATCH contract when only retention_days is supplied.
	const mode =
		body.retention_mode ??
		(body.retention_days === undefined ? box.retention_mode : retention === null ? 'inherit' : 'days');
	const extractionRetention =
		body.extraction_retention_seconds === undefined
			? box.extraction_retention_seconds
			: body.extraction_retention_seconds;
	const deleteExtracted =
		body.delete_extracted_mail === undefined ? box.delete_extracted_mail : body.delete_extracted_mail;
	const expiry = body.expires_at === undefined ? box.expires_at : body.expires_at;
	assert(enabled === 0 || enabled === 1, 'invalid_input', '启用状态无效');
	assert(ttl === null || (Number.isInteger(ttl) && ttl >= 180 && ttl <= 300), 'invalid_ttl', '有效期必须为 180–300 秒');
	assert(['inherit', 'permanent', 'days'].includes(mode), 'invalid_retention', '保留方式无效');
	assert(
		retention === null || (Number.isSafeInteger(retention) && retention >= 1 && retention <= 36500),
		'invalid_retention',
		'保留天数无效'
	);
	assert(mode !== 'days' || retention !== null, 'invalid_retention', '请指定保留天数');
	assert(
		extractionRetention === null || (Number.isSafeInteger(extractionRetention) && extractionRetention >= 300 && extractionRetention <= 3650 * 86400),
		'invalid_retention',
		'提取记录保留时间至少 300 秒'
	);
	assert(
		deleteExtracted === null || typeof deleteExtracted === 'boolean' || deleteExtracted === 0 || deleteExtracted === 1,
		'invalid_input',
		'联动删除设置无效'
	);
	assert(body.expires_at === undefined || box.source === 'domain', 'invalid_expiry', '仅域名地址可设置过期时间');
	assert(
		body.expires_at === undefined || expiry === null || (Number.isSafeInteger(expiry) && expiry > Date.now()),
		'invalid_expiry',
		'地址过期时间无效'
	);
	return env.DB.prepare(
		'UPDATE vv_mailboxes SET enabled=?,ttl_seconds=?,retention_days=?,retention_mode=?,extraction_retention_seconds=?,delete_extracted_mail=?,expires_at=? WHERE id=?'
	)
		.bind(
			enabled,
			ttl,
			mode === 'days' ? retention : null,
			mode,
			extractionRetention,
			deleteExtracted === null ? null : Number(deleteExtracted),
			expiry,
			box.id
		)
}
mailRoutes.patch('/mailboxes/:id', async c => {
	const p = c.get('principal');
	requireScope(p, 'mail:manage');
	const box = await getMailbox(c, c.req.param('id'));
	await policyStatement(c.env, box, await readJsonObject(c.req)).run();
	await audit(c.env, p, 'mailbox.policy', box.id);
	return c.json({ status: 'ok' });
});
const MAILBOX_BULK_LIMIT = 200;
function mailboxIds(ids: unknown): string[] {
	assert(
		Array.isArray(ids) && ids.length > 0 && ids.length <= MAILBOX_BULK_LIMIT && ids.every(id => typeof id === 'string'),
		'invalid_input',
		`请选择 1–${MAILBOX_BULK_LIMIT} 个邮箱`
	);
	return [...new Set(ids as string[])];
}
// Batch policy: validate every mailbox from one set query; one invalid id or
// field and nothing changes. All UPDATEs then commit in one D1 batch.
mailRoutes.post('/mailboxes/policy', async c => {
	const p = c.get('principal');
	requireScope(p, 'mail:manage');
	const body = await readJsonObject<{ ids: unknown; patch: unknown }>(c.req);
	const ids = mailboxIds(body.ids);
	for (const id of ids) requireMailbox(p, id);
	const rows = (
		await c.env.DB.prepare('SELECT * FROM vv_mailboxes WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(ids))
			.all<Mailbox>()
	).results;
	const byId = new Map(rows.map(r => [r.id, r]));
	assert(byId.size === ids.length, 'not_found', '邮箱不存在', 404);
	const statements = ids.map(id => policyStatement(c.env, byId.get(id)!, body.patch));
	await c.env.DB.batch(statements);
	await audit(c.env, p, 'mailbox.policy', String(statements.length));
	return c.json({ status: 'ok', updated: statements.length });
});
// Batch delete, any mix of sources: one unknown, foreign or already deleted id
// and nothing changes. Only the local connection goes; upstream is untouched.
mailRoutes.post('/mailboxes/delete', async c => {
	const p = c.get('principal');
	requireScope(p, 'mail:manage');
	const body = await readJsonObject<{ ids: unknown; history: unknown }>(c.req);
	const ids = mailboxIds(body.ids),
		history = body.history;
	assert(history === 'keep' || history === 'delete', 'history_required', '请明确 history=keep 或 delete');
	for (const id of ids) requireMailbox(p, id);
	const live = await c.env.DB.prepare(
		'SELECT count(*) AS n FROM vv_mailboxes WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))'
	)
		.bind(JSON.stringify(ids))
		.first<{ n: number }>();
	assert(live?.n === ids.length, 'not_found', '所选邮箱中有不存在或已删除的，请刷新后重试', 404);
	return c.json({ status: 'ok', deleted: await deleteMailboxes(c.env, ids, history, p.kind === 'owner' ? 'owner' : p.id) });
});
mailRoutes.delete('/mailboxes/:id', async c => {
	requireScope(c.get('principal'), 'mail:manage');
	const box = await getMailbox(c, c.req.param('id'));
	const history = c.req.query('history');
	assert(history === 'keep' || history === 'delete', 'history_required', '请明确 history=keep 或 delete');
	await deleteMailbox(c.env, box.id, history);
	// Resource names the mailbox and whether its local history went with it.
	await audit(c.env, c.get('principal'), 'mailbox.delete', `${box.id}:${history}`);
	return c.json({ status: 'ok' });
});
// Bulk actions take explicit ids, at most one list page, and only within the
// mailbox: ids from other mailboxes are ignored rather than revealed.
const BULK_LIMIT = 50;
async function bulkIds(c: Context<App>) {
	const body = await readJsonObject<{ ids?: unknown }>(c.req);
	const ids = body.ids;
	assert(
		Array.isArray(ids) &&
			ids.length > 0 &&
			ids.length <= BULK_LIMIT &&
			ids.every(id => typeof id === 'string' && /^msg_[0-9a-f]{64}$/.test(id)),
		'invalid_input',
		`请提供 1–${BULK_LIMIT} 个邮件 ID`
	);
	return [...new Set(ids as string[])];
}
// Deletions from here can be undone for DELETE_GRACE_MS via /messages/restore.
mailRoutes.post('/mailboxes/:id/messages/delete', async c => {
	requireScope(c.get('principal'), 'mail:manage');
	const box = await getMailbox(c, c.req.param('id'), true);
	const deleted = await deleteMessageIds(c.env, box.id, await bulkIds(c), { grace: true });
	// Counts only: message ids would name mail in the log.
	if (deleted) await audit(c.env, c.get('principal'), 'mail.delete', `${box.id}:${deleted}`);
	return c.json({ status: 'ok', deleted, undo_ms: DELETE_GRACE_MS });
});
mailRoutes.post('/mailboxes/:id/messages/restore', async c => {
	requireScope(c.get('principal'), 'mail:manage');
	const box = await getMailbox(c, c.req.param('id'), true);
	const restored = await restoreMessageIds(c.env, box.id, await bulkIds(c));
	if (restored) await audit(c.env, c.get('principal'), 'mail.restore', `${box.id}:${restored}`);
	return c.json({ status: 'ok', restored });
});
mailRoutes.post('/mailboxes/:id/messages/read', async c => {
	requireScope(c.get('principal'), 'mail:manage');
	const box = await getMailbox(c, c.req.param('id'), true),
		ids = await bulkIds(c);
	const result = await c.env.DB.prepare(
		`UPDATE vv_messages SET is_read=1 WHERE mailbox_id=? AND deleted_at IS NULL AND is_read=0 AND id IN (${ids.map(() => '?').join(',')})`
	)
		.bind(box.id, ...ids)
		.run();
	return c.json({ status: 'ok', updated: result.meta.changes });
});
// Clears local history but keeps the connection and its address.
mailRoutes.delete('/mailboxes/:id/messages', async c => {
	requireScope(c.get('principal'), 'mail:manage');
	const box = await getMailbox(c, c.req.param('id'), true);
	assert(c.req.query('confirm') === 'clear', 'confirm_required', '请确认清空历史邮件（confirm=clear）');
	await deleteMessages(c.env, box.id);
	await audit(c.env, c.get('principal'), 'mail.clear', box.id);
	return c.json({ status: 'ok' });
});
// Cheap change probe for the open page: the newest message id plus the unread
// count, from index seeks only. Uses COALESCE(received_at, created_at) so URL
// sources without trusted_received_at also trigger refreshes.
mailRoutes.get('/mailboxes/:id/latest', async c => {
	requireScope(c.get('principal'), 'mail:read');
	const box = await getMailbox(c, c.req.param('id'), true);
	const [latest, unread] = await Promise.all([
		c.env.DB.prepare(
			'SELECT id,received_at FROM vv_messages WHERE mailbox_id=? AND deleted_at IS NULL ORDER BY COALESCE(received_at,created_at) DESC,id DESC LIMIT 1'
		)
			.bind(box.id)
			.first<{ id: string; received_at: number | null }>(),
		c.env.DB.prepare('SELECT count(*) AS n FROM vv_messages INDEXED BY vv_messages_unread WHERE mailbox_id=? AND is_read=0 AND deleted_at IS NULL')
			.bind(box.id)
			.first<{ n: number }>()
	]);
	return c.json({ latest_id: latest?.id ?? null, latest_received_at: latest?.received_at ?? null, unread: unread?.n ?? 0, server_time: new Date().toISOString() });
});
mailRoutes.get('/mailboxes/:id/messages', async c => {
	requireScope(c.get('principal'), 'mail:read');
	const box = await getMailbox(c, c.req.param('id'), true),
		f = filterSql(filters(c.req.query())),
		now = Date.now();
	const cursor = c.req.query('cursor');
	let time = Number.MAX_SAFE_INTEGER,
		id = '\uffff';
	if (cursor) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(atob(cursor));
		} catch {
			assert(false, 'invalid_cursor', '分页游标无效');
		}
		assert(
			Array.isArray(parsed) && parsed.length === 2 && Number.isSafeInteger(parsed[0]) && typeof parsed[1] === 'string',
			'invalid_cursor',
			'分页游标无效'
		);
		[time, id] = parsed;
	}
	const rows = await c.env.DB.prepare(
		`SELECT m.id,m.source,m.sender,m.subject,m.summary,m.received_at,m.expires_at,m.parse_status,m.is_read,m.mailbox_folder,m.has_remote_attachments,
    COALESCE(m.received_at,m.created_at) AS sort_time,
    (SELECT count(*) FROM vv_objects o WHERE o.message_id=m.id AND o.kind='attachment') AS attachments,
    (v.message_id IS NOT NULL) AS has_valid_code,
    v.code AS valid_code, v.link AS valid_link, v.type AS valid_type
    FROM vv_messages m
    LEFT JOIN vv_extractions v ON v.message_id=m.id AND v.status='ok' AND ? AND m.received_at<=? AND m.expires_at>?
    WHERE m.mailbox_id=? AND m.deleted_at IS NULL ${f.sql}
    AND COALESCE(m.received_at,m.created_at)<=?
    AND (COALESCE(m.received_at,m.created_at)<? OR (COALESCE(m.received_at,m.created_at)=? AND m.id<?))
    ORDER BY sort_time DESC,m.id DESC LIMIT 51`
	)
		.bind(Number(box.enabled === 1 && !box.deleted_at), now, now, box.id, ...f.params, time, time, time, id)
		.all<{ id: string; sort_time: number }>();
	const items = rows.results.slice(0, 50),
		last = items.at(-1);
	return c.json({
		items,
		next_cursor: rows.results.length > 50 && last ? btoa(JSON.stringify([last.sort_time, last.id])) : null,
		// List rows show live countdowns; the client calibrates its clock against this.
		server_time: new Date(now).toISOString()
	});
});
const getMessage = authorizedMessage;
mailRoutes.get('/messages/:id', async c => {
	const m = await getMessage(c, c.req.param('id'));
	const [body, attachments, extraction] = await Promise.all([
		messageBody(c.env, m),
		c.env.DB.prepare(
			"SELECT key AS id,filename,mime_type,size,content_id FROM vv_objects WHERE message_id=? AND kind='attachment'"
		)
			.bind(m.id)
			.all(),
		c.env.DB.prepare('SELECT status,code,link,type,confidence,rule,candidates FROM vv_extractions WHERE message_id=?')
			.bind(m.id)
			.first()
	]);
	const { raw_key, body_key, text_body, html_body, archive_attempt: _archiveAttempt, ...metadata } = m as typeof m & { archive_attempt?: unknown };
	void _archiveAttempt;
	return c.json({
		...metadata,
		...body,
		attachments: attachments.results,
		attachments_truncated: Boolean(m.attachments_truncated),
		extraction,
		has_raw: Boolean(raw_key),
		can_fetch_raw: m.source === 'outlook_graph' && !raw_key,
		server_time: new Date().toISOString()
	});
});
mailRoutes.post('/messages/:id/materialize', async c => {
	const message = await getMessage(c, c.req.param('id'));
	assert(message.source === 'outlook_graph', 'invalid_source', '仅 Graph 支持按需下载原始 MIME');
	await ensureGraphMime(c.env, message);
	return c.json({ status: 'ok' });
});
mailRoutes.patch('/messages/:id', async c => {
	requireScope(c.get('principal'), 'mail:manage');
	const m = await getMessage(c, c.req.param('id')),
		body = await readJsonObject<{ is_read?: unknown }>(c.req);
	assert(typeof body.is_read === 'boolean', 'invalid_input', '已读状态无效');
	const value = Number(body.is_read);
	await c.env.DB.prepare('UPDATE vv_messages SET is_read=? WHERE id=? AND is_read<>?').bind(value, m.id, value).run();
	return c.json({ status: 'ok' });
});
mailRoutes.delete('/messages/:id', async c => {
	requireScope(c.get('principal'), 'mail:manage');
	const m = await getMessage(c, c.req.param('id'));
	await deleteMessageIds(c.env, m.mailbox_id, [m.id], { grace: true });
	await audit(c.env, c.get('principal'), 'mail.delete', `${m.mailbox_id}:1`);
	return c.json({ status: 'ok', undo_ms: DELETE_GRACE_MS });
});
mailRoutes.get('/messages/:id/attachments/:attachment', async c => {
	const m = await getMessage(c, c.req.param('id'));
	const row = await c.env.DB.prepare(
		"SELECT key,filename FROM vv_objects WHERE key=? AND message_id=? AND kind='attachment'"
	)
		.bind(c.req.param('attachment'), m.id)
		.first<{ key: string; filename: string }>();
	assert(row, 'not_found', '附件不存在', 404);
	const object = await c.env.BUCKET.get(row.key);
	assert(object, 'object_unavailable', '附件对象暂不可用', 503);
	const safeName = (row.filename || 'attachment').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
	const encodedName = encodeURIComponent(safeName).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
	return new Response(object.body, {
		headers: {
			'Content-Type': 'application/octet-stream',
			'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff'
		}
	});
});
mailRoutes.get('/messages/:id/raw', async c => {
	let m = await getMessage(c, c.req.param('id'));
	if (!m.raw_key && m.source === 'outlook_graph') m = await ensureGraphMime(c.env, m);
	assert(m.raw_key, 'not_found', '此来源没有原始邮件内容', 404);
	const object = await c.env.BUCKET.get(m.raw_key);
	assert(object, 'object_unavailable', '原文对象暂不可用', 503);
	const mime = object.httpMetadata?.contentType || '';
	const extension = /message\/rfc822/.test(mime) ? 'eml' : /json/.test(mime) ? 'json' : 'txt';
	return new Response(object.body, {
		headers: {
			'Content-Type': 'application/octet-stream',
			'Content-Disposition': `attachment; filename="message.${extension}"`,
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff'
		}
	});
});
async function codeFor(c: Context<App>, box: Mailbox) {
	assert(box.enabled, 'mailbox_disabled', '邮箱已停用', 409);
	assert(
		['domain', 'outlook_graph', 'url', 'imap'].includes(box.source),
		'source_unavailable',
		'此来源尚未启用取件适配器',
		503
	);
	const wait = Number(c.req.query('wait') || 0);
	assert(Number.isFinite(wait) && wait >= 0 && wait <= 30, 'invalid_wait', 'wait 范围为 0–30 秒');
	const deadline = Date.now() + wait * 1000,
		f = filters(c.req.query());
	async function recheck() {
		const principal = await revalidatePrincipal(c.env, c.get('principal'));
		c.set('principal', principal);
		requireScope(principal, 'mail:read');
		const current = await getMailbox(c, box.id);
		assert(current.enabled, 'mailbox_disabled', '邮箱已停用', 409);
		return current;
	}
	let first = true;
	let sawFuture = false;
	let futureAt: number | null = null;
	let retryFutureAt: number | null = null;
	do {
		const roundStart = Date.now();
		sawFuture = false;
		futureAt = null;
		const freshBox = await recheck();
		if (box.source !== 'domain') {
			const since = Math.max(f.since ?? 0, Math.floor(roundStart / 5000) * 5000 - 300_000);
			// Single-message URL sources ignore `since`; normalize to 0 so concurrent
			// callers with different since windows share one slot fetch.
			const slotSince = box.source === 'url' ? 0 : since;
			const { claimed, slot, claimId } = await claimRefreshSlot(c.env, box.id, slotSince, roundStart);
			const forceFutureCatchup = box.source === 'url' && retryFutureAt !== null && roundStart >= retryFutureAt;
			if (forceFutureCatchup) retryFutureAt = null;
			let deferredFuture = false;
			if (first || claimed || forceFutureCatchup) {
				let refresh: Awaited<ReturnType<typeof refreshMailbox>>;
				try {
					// Give the underlying fetch a full bounded 30 s budget even when wait
					// is small (e.g. wait=1), so short waits cannot abort OAuth/TLS or
					// poison concurrent callers sharing the isolate-local pending promise.
					refresh = await refreshMailbox(c.env, freshBox, {
						since,
						deadline: Math.max(deadline, Date.now() + 30_000)
					});
				} catch (error) {
					if (claimed) {
						await completeRefreshSlot(c.env, box.id, slot, claimId, {
							state: 'error',
							error: error instanceof AppError ? error : new AppError('upstream_failure', '上游取件失败', 502)
						});
					}
					throw error;
				}
				if (claimed) {
					const slotState =
						refresh.status === 'incomplete'
							? 'incomplete'
							: 'time_state' in refresh && refresh.time_state !== 'known'
								? (`time_${refresh.time_state}` as 'time_unknown' | 'time_invalid' | 'time_future')
								: 'ok';
					await completeRefreshSlot(c.env, box.id, slot, claimId, { state: slotState });
				}
				await recheck();
				if (refresh.status === 'incomplete' || ('time_state' in refresh && refresh.time_state !== 'known')) {
					const local = await localCode(c.env, box.id, f);
					if (local.status === 'ok' || local.status === 'ambiguous') {
						if (local.status === 'ambiguous') log('code.poll', { mailbox_id: box.id, source: box.source, status: local.status, reason: local.reason ?? local.status });
						return c.json(local);
					}
					const status = refresh.status === 'incomplete' ? 'incomplete' : `time_${(refresh as { time_state: string }).time_state}`;
					if (status === 'time_future' && Date.now() < deadline) {
						deferredFuture = true;
						sawFuture = true;
						futureAt = 'future_at' in refresh && typeof refresh.future_at === 'number' ? refresh.future_at : null;
						if (box.source === 'url' && futureAt !== null && futureAt > roundStart && futureAt <= deadline) {
							retryFutureAt = futureAt;
						}
					} else {
						const reason = refresh.status === 'incomplete' ? 'upstream_window_incomplete' : 'received_time_not_usable';
						log('code.poll', { mailbox_id: box.id, source: box.source, status, reason });
						return c.json({ status, code: null, link: null, reason, server_time: new Date().toISOString() });
					}
				}
			} else {
				const slotState = await waitRefreshSlot(c.env, box.id, slot, Math.min(deadline, Date.now() + 4500), slotSince);
				await recheck();
				if (slotState?.state === 'error' && slotState.error_code) {
					throw new AppError(
						slotState.error_code,
						slotState.error_message || '上游取件失败',
						(slotState.error_status || 502) as 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 502 | 503 | 504
					);
				}
				if (slotState && ['incomplete', 'time_unknown', 'time_invalid', 'time_future'].includes(slotState.state)) {
					const local = await localCode(c.env, box.id, f);
					if (local.status === 'ok' || local.status === 'ambiguous') {
						if (local.status === 'ambiguous') log('code.poll', { mailbox_id: box.id, source: box.source, status: local.status, reason: local.reason ?? local.status });
						return c.json(local);
					}
					if (slotState.state === 'time_future' && Date.now() < deadline) {
						deferredFuture = true;
						sawFuture = true;
					} else {
						const reason = slotState.state === 'incomplete' ? 'upstream_window_incomplete' : 'received_time_not_usable';
						log('code.poll', { mailbox_id: box.id, source: box.source, status: slotState.state, reason });
						return c.json({ status: slotState.state, code: null, link: null, reason, server_time: new Date().toISOString() });
					}
				}
			}
			first = false;
			if (!deferredFuture) {
				const result = await localCode(c.env, box.id, f);
				if (result.status !== 'not_found' || Date.now() >= deadline) {
					if (result.status !== 'ok') log('code.poll', { mailbox_id: box.id, source: box.source, status: result.status, reason: result.reason ?? result.status });
					return c.json(result);
				}
			}
			let nextWait = Math.min(roundStart + 5000 - Date.now(), deadline - Date.now());
			if (deferredFuture && futureAt !== null && futureAt <= deadline) {
				nextWait = Math.min(nextWait, Math.max(150, futureAt - Date.now() + 50));
			}
			if (nextWait > 0) await new Promise(resolve => setTimeout(resolve, nextWait));
			if (Date.now() >= deadline) {
				await recheck();
				const finalResult = await localCode(c.env, box.id, f);
				if (sawFuture && (finalResult.status === 'time_unknown' || finalResult.status === 'not_found')) {
					log('code.poll', { mailbox_id: box.id, source: box.source, status: 'time_future', reason: 'received_time_not_usable' });
					return c.json({ status: 'time_future', code: null, link: null, reason: 'received_time_not_usable', server_time: new Date().toISOString() });
				}
				if (finalResult.status !== 'ok') log('code.poll', { mailbox_id: box.id, source: box.source, status: finalResult.status, reason: finalResult.reason ?? finalResult.status });
				return c.json(finalResult);
			}
			continue;
		}
		const result = await localCode(c.env, box.id, f);
		if (result.status !== 'not_found' || Date.now() >= deadline) {
			if (result.status !== 'ok') log('code.poll', { mailbox_id: box.id, source: box.source, status: result.status, reason: result.reason ?? result.status });
			return c.json(result);
		}
		await new Promise(resolve =>
			setTimeout(resolve, Math.min(1000, Math.max(0, deadline - Date.now())))
		);
		if (Date.now() >= deadline) {
			await recheck();
			const finalResult = await localCode(c.env, box.id, f);
			if (finalResult.status !== 'ok') log('code.poll', { mailbox_id: box.id, source: box.source, status: finalResult.status, reason: finalResult.reason ?? finalResult.status });
			return c.json(finalResult);
		}
	} while (!c.req.raw.signal.aborted);
	return c.json({
		status: 'not_found',
		code: null,
		link: null,
		reason: 'request_cancelled',
		server_time: new Date().toISOString()
	});
}
const LOGGED_CODE_REJECTIONS = new Set([
	'mailbox_disabled',
	'ambiguous_resource',
	'invalid_wait',
	'invalid_since',
	'invalid_from',
	'invalid_subject',
	'invalid_folder',
	'address_required',
	'source_unavailable'
]);
mailRoutes.get('/mailboxes/:id/code', async c => {
	requireScope(c.get('principal'), 'mail:read');
	const id = c.req.param('id');
	let box: Mailbox | undefined;
	try {
		box = await getMailbox(c, id);
		return await codeFor(c, box);
	} catch (error) {
		if (error instanceof AppError && LOGGED_CODE_REJECTIONS.has(error.code)) {
			log('code.poll', { mailbox_id: box?.id ?? id, source: box?.source, status: 'rejected', reason: error.code });
		}
		throw error;
	}
});
mailRoutes.get('/code', async c => {
	const p = c.get('principal');
	requireScope(p, 'mail:read');
	const VALID_SOURCES = new Set(['domain', 'outlook_graph', 'imap', 'url']);
	const requestedSource = c.req.query('source') || undefined;
	let box: Mailbox | undefined;
	try {
		assert(!requestedSource || VALID_SOURCES.has(requestedSource), 'invalid_source', '来源类型无效');
		const address = c.req.query('address');
		assert(address, 'address_required', '请指定地址');
		const boxes = await c.env.DB.prepare('SELECT * FROM vv_mailboxes WHERE address=? AND deleted_at IS NULL')
			.bind(address.toLowerCase())
			.all<Mailbox>();
		const matches = boxes.results.filter(
			b => allowMailbox(p, b.id) && (!requestedSource || b.source === requestedSource)
		);
		assert(matches.length > 0, 'not_found', '邮箱不存在', 404);
		assert(matches.length === 1, 'ambiguous_resource', '存在多个来源，请指定 source 或 mailbox_id', 409);
		box = matches[0];
		return await codeFor(c, box);
	} catch (error) {
		if (error instanceof AppError && LOGGED_CODE_REJECTIONS.has(error.code)) {
			const safeSource = box?.source ?? (requestedSource && VALID_SOURCES.has(requestedSource) ? requestedSource : undefined);
			log('code.poll', { mailbox_id: box?.id, source: safeSource, status: 'rejected', reason: error.code });
		}
		throw error;
	}
});
