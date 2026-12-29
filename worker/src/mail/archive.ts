import type { Env, Mailbox, MessageRow, ParsedMail } from '../types';
import { MAX_ATTACHMENTS } from '../common';
import { liveMessage } from './messages';
import { sha256 } from '../auth/crypto';
import { configuredRules, extractRules, type Rule } from '../rules/engine';
import { visibleText } from './extract';
import { assert } from '../errors';

const BODY_LIMIT = 64 * 1024;
const BODY_MAGIC = 'VVBD1\0';
const encoder = new TextEncoder();
// Encode large {text, html} without JSON.stringify string-escape duplication:
// `VVBD1\0<textByteLen>\0<utf8-text><utf8-html>`, read back alongside legacy JSON.
function encodeBodyBlob(text: string, html: string) {
	const textBytes = encoder.encode(text);
	const htmlBytes = encoder.encode(html);
	const header = encoder.encode(`${BODY_MAGIC}${textBytes.byteLength}\0`);
	const out = new Uint8Array(header.byteLength + textBytes.byteLength + htmlBytes.byteLength);
	out.set(header, 0);
	out.set(textBytes, header.byteLength);
	out.set(htmlBytes, header.byteLength + textBytes.byteLength);
	return out;
}
function summaryFromHtml(html: string) {
	const stripped = html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
	return visibleText(stripped.slice(0, 64 * 1024));
}
// UTF-8 byte length without allocating an encoded copy of a possibly huge body.
export function utf8Length(value: string) {
	let n = 0;
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		if (c < 0x80) n += 1;
		else if (c < 0x800) n += 2;
		else if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
			n += 4;
			i++;
		} else n += 3;
		if (n > BODY_LIMIT) return n; // only the comparison with BODY_LIMIT matters
	}
	return n;
}
export interface IncomingMail {
	upstreamId: string;
	receivedAt: number | null;
	parsed: ParsedMail;
	raw?: Uint8Array;
	rawMime?: string;
	parseStatus?: string;
	folder?: string;
	hasRemoteAttachments?: boolean;
}
export interface ArchiveContext { defaultTtl: number; rules: Rule[] }
export async function loadArchiveContext(env: Env): Promise<ArchiveContext> {
	const [configured, rules] = await Promise.all([
		env.DB.prepare("SELECT value FROM vv_settings WHERE key='mail_ttl_seconds'").first<{ value: string }>(),
		configuredRules(env)
	]);
	return { defaultTtl: Number(configured?.value || 300), rules: rules.enabled };
}
export async function archiveWithResult(env: Env, mailbox: Mailbox, input: IncomingMail, ctx?: ArchiveContext): Promise<{ message: MessageRow; created: boolean }> {
	assert(input.upstreamId && input.upstreamId.length <= 2048, 'invalid_identity', '邮件身份无效');
	const existing = await env.DB.prepare('SELECT * FROM vv_messages WHERE mailbox_id=? AND upstream_id=?')
		.bind(mailbox.id, input.upstreamId)
		.first<MessageRow>();
	if (existing) {
		// Folder movement changes presentation, never identity or freshness.
		if (input.folder && !existing.deleted_at && existing.mailbox_folder !== input.folder) {
			await env.DB.prepare('UPDATE vv_messages SET mailbox_folder=? WHERE id=? AND deleted_at IS NULL')
				.bind(input.folder, existing.id)
				.run();
			existing.mailbox_folder = input.folder;
		}
		return { message: existing, created: false }; // Never revive deleted messages or rebuild expired extractions.
	}
	const now = Date.now();
	const archiveCtx = ctx ?? (await loadArchiveContext(env));
	const ttl = mailbox.ttl_seconds ?? archiveCtx.defaultTtl;
	assert(Number.isInteger(ttl) && ttl >= 180 && ttl <= 300, 'invalid_ttl', '有效期必须为 180–300 秒');
	const received =
		input.receivedAt !== null && Number.isSafeInteger(input.receivedAt) && input.receivedAt >= 0
			? input.receivedAt
			: null;
	await env.DB.prepare(
		'INSERT OR IGNORE INTO vv_receipts(mailbox_id,upstream_id,received_at,ttl_seconds,first_seen_at) VALUES(?,?,?,?,?)'
	)
		.bind(mailbox.id, input.upstreamId, received, ttl, now)
		.run();
	const receipt = (await env.DB.prepare(
		'SELECT received_at,ttl_seconds FROM vv_receipts WHERE mailbox_id=? AND upstream_id=?'
	)
		.bind(mailbox.id, input.upstreamId)
		.first<{ received_at: number | null; ttl_seconds: number }>())!;
	const id = `msg_${await sha256(`${mailbox.id}\0${input.upstreamId}`)}`;
	const attempt = crypto.randomUUID();
	const p = input.parsed;
	const large = utf8Length(p.text) + utf8Length(p.html) > BODY_LIMIT;
	const planned: {
		key: string;
		kind: string;
		filename: string | null;
		mime: string;
		size: number;
		cid: string | null;
		data: Uint8Array;
	}[] = [];
	const plan = (
		kind: string,
		data: Uint8Array,
		mime: string,
		filename: string | null = null,
		cid: string | null = null
	) => {
		const key = `${id}/${attempt}/${planned.length}-${kind}`;
		planned.push({ key, kind, filename, mime, size: data.byteLength, cid, data });
		return key;
	};
	const rawKey = input.raw ? plan('raw', input.raw, input.rawMime || 'message/rfc822') : null;
	const bodyKey = large ? plan('body', encodeBodyBlob(p.text, p.html), 'application/octet-stream') : null;
	for (const att of p.attachments.slice(0, MAX_ATTACHMENTS))
		plan('attachment', att.content, att.mimeType, att.filename, att.contentId || null);
	// Pre-register every object and its 10-minute safety-net cleanup job using
	// set-based json_each so D1 statement count stays constant (2 statements) even
	// with 64 attachments. Pull next_attempt to now immediately if R2 upload fails.
	const objectKeysJson = planned.length ? JSON.stringify(planned.map(o => o.key)) : '';
	if (planned.length) {
		const objectMetaJson = JSON.stringify(planned.map(o => ({ key: o.key, kind: o.kind, filename: o.filename, mime: o.mime, size: o.size, cid: o.cid })));
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO vv_objects(key,kind,filename,mime_type,size,content_id,created_at)
				SELECT json_extract(value,'$.key'),json_extract(value,'$.kind'),json_extract(value,'$.filename'),
				json_extract(value,'$.mime'),json_extract(value,'$.size'),json_extract(value,'$.cid'),? FROM json_each(?)`
			).bind(now, objectMetaJson),
			env.DB.prepare(
				'INSERT INTO vv_cleanup_jobs(key,next_attempt) SELECT value,? FROM json_each(?)'
			).bind(now + 600_000, objectKeysJson)
		]);
		try {
			for (const obj of planned) {
				await env.BUCKET.put(obj.key, obj.data, { httpMetadata: { contentType: obj.mime } });
				obj.data = new Uint8Array(0);
			}
		} catch (error) {
			await env.DB.prepare(
				'UPDATE vv_cleanup_jobs SET next_attempt=? WHERE key IN (SELECT value FROM json_each(?))'
			).bind(now, objectKeysJson).run().catch(() => {});
			throw error;
		}
	}
	const extraction = extractRules(
		{ sender: p.senderAddress, subject: p.subject, text: p.text, html: p.html },
		archiveCtx.rules
	);
	const expires = receipt.received_at === null ? null : receipt.received_at + receipt.ttl_seconds * 1000;
	// Each attempt has a distinct marker, including messages with no objects.
	// Winner links only its objects; losers immediately pull cleanup next_attempt to now.
	const marker = rawKey || bodyKey || attempt;
	const statements = [
		env.DB.prepare(
			`INSERT OR IGNORE INTO vv_messages
    (id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,
     text_body,html_body,body_key,raw_key,parse_status,created_at,archive_attempt,mailbox_folder,has_remote_attachments,attachments_truncated)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL AND enabled=1)`
		).bind(
			id,
			mailbox.id,
			input.upstreamId,
			mailbox.source,
			p.sender.slice(0, 1024),
			p.senderAddress.slice(0, 320),
			p.subject.slice(0, 2048),
			(p.text || summaryFromHtml(p.html)).slice(0, 512),
			receipt.received_at,
			receipt.ttl_seconds,
			expires,
			large ? null : p.text,
			large ? null : p.html,
			bodyKey,
			rawKey,
			input.parseStatus || 'ok',
			now,
			marker,
			input.folder || 'inbox',
			Number(input.hasRemoteAttachments || false),
			Number(Boolean(p.attachmentsTruncated) || p.attachments.length > MAX_ATTACHMENTS),
			mailbox.id
		),
		env.DB.prepare(
			`INSERT OR IGNORE INTO vv_extractions(message_id,status,code,link,type,confidence,rule,candidates,created_at)
      SELECT id,?,?,?,?,?,?,?,? FROM vv_messages WHERE id=? AND archive_attempt=?`
		).bind(
			extraction.status,
			extraction.code,
			extraction.link,
			extraction.type,
			extraction.confidence,
			extraction.rule,
			JSON.stringify(extraction.candidates),
			now,
			id,
			marker
		)
	];
	if (planned.length) {
		statements.push(
			env.DB.prepare(
				`UPDATE vv_objects SET message_id=? WHERE key IN (SELECT value FROM json_each(?))
				AND EXISTS(SELECT 1 FROM vv_messages WHERE id=? AND archive_attempt=?)`
			).bind(id, objectKeysJson, id, marker),
			env.DB.prepare(
				`DELETE FROM vv_cleanup_jobs WHERE key IN (SELECT key FROM vv_objects WHERE key IN (SELECT value FROM json_each(?)) AND message_id=?)`
			).bind(objectKeysJson, id),
			env.DB.prepare(
				`UPDATE vv_cleanup_jobs SET next_attempt=? WHERE key IN (SELECT key FROM vv_objects WHERE key IN (SELECT value FROM json_each(?)) AND message_id IS NULL)`
			).bind(now, objectKeysJson)
		);
	}
	await env.DB.batch(statements);
	const archived = await liveMessage(env, id);
	assert(archived, 'mailbox_disabled', '归档期间邮箱或邮件已被停用/删除', 409);
	return { message: archived, created: true };
}
export async function archive(env: Env, mailbox: Mailbox, input: IncomingMail, ctx?: ArchiveContext): Promise<MessageRow> {
	return (await archiveWithResult(env, mailbox, input, ctx)).message;
}
export async function messageBody(env: Env, message: MessageRow) {
	if (!message.body_key) return { text: message.text_body || '', html: message.html_body || '' };
	const object = await env.BUCKET.get(message.body_key);
	assert(object, 'body_unavailable', '正文对象暂不可用', 503);
	const raw = new Uint8Array(await object.arrayBuffer());
	if (raw.byteLength >= 6 && raw[0] === 0x56 && raw[1] === 0x56 && raw[2] === 0x42 && raw[3] === 0x44 && raw[4] === 0x31 && raw[5] === 0) {
		const sep = raw.indexOf(0, 6);
		assert(sep > 6, 'body_unavailable', '正文对象损坏', 503);
		const textLen = Number(new TextDecoder().decode(raw.subarray(6, sep)));
		assert(Number.isSafeInteger(textLen) && textLen >= 0 && sep + 1 + textLen <= raw.byteLength, 'body_unavailable', '正文对象损坏', 503);
		const dec = new TextDecoder();
		return { text: dec.decode(raw.subarray(sep + 1, sep + 1 + textLen)), html: dec.decode(raw.subarray(sep + 1 + textLen)) };
	}
	try { return JSON.parse(new TextDecoder().decode(raw)) as { text: string; html: string }; }
	catch { assert(false, 'body_unavailable', '正文对象损坏', 503); }
}
