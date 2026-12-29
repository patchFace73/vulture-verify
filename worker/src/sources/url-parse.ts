import { assert, AppError } from '../errors';
import type { ParsedMail } from '../types';
import { commonParseMail, parseHeaderAddresses } from '../common';
import { sha256 } from '../auth/crypto';
import { extract, visibleText } from '../mail/extract';
import { checkUrl, validateHeaders, type UrlFetchConfig } from './url-http';

const FIELDS = ['id', 'subject', 'from', 'to', 'received_at', 'text', 'html'] as const;
export type StandardField = typeof FIELDS[number];
export interface UrlConfig extends UrlFetchConfig {
  mapping: Partial<Record<StandardField, string>>;
  trusted_received_at: boolean;
  time_format: 'iso' | 'rfc2822' | 'unix_seconds' | 'unix_milliseconds';
}
export function urlConfig(input: unknown): UrlConfig {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'invalid_input', 'URL 配置无效');
  const value = input as Record<string, unknown>;
  assert(typeof value.url === 'string', 'invalid_url', '请输入 URL');
  assert(value.allow_http === undefined || typeof value.allow_http === 'boolean', 'invalid_input', 'HTTP 设置无效');
  assert(value.trusted_received_at === undefined || typeof value.trusted_received_at === 'boolean', 'invalid_input', '时间可信声明无效');
  const timeout = value.timeout_ms ?? 15000, size = value.max_bytes ?? 5 * 1024 * 1024;
  assert(typeof timeout === 'number' && Number.isInteger(timeout) && timeout >= 1000 && timeout <= 15000, 'invalid_timeout', '超时必须为 1000–15000 毫秒');
  assert(typeof size === 'number' && Number.isInteger(size) && size >= 1 && size <= 5 * 1024 * 1024, 'invalid_size', '响应上限必须为 1 字节至 5 MiB');
  const mapping = value.mapping ?? {};
  assert(mapping && typeof mapping === 'object' && !Array.isArray(mapping), 'invalid_mapping', '映射必须是字段路径对象');
  for (const [field, path] of Object.entries(mapping)) {
    assert(FIELDS.includes(field as StandardField) && typeof path === 'string' && path.length <= 256 && validPath(path), 'invalid_mapping', '字段路径无效（使用点号分隔）');
  }
  const format = value.time_format ?? 'iso';
  assert(['iso', 'rfc2822', 'unix_seconds', 'unix_milliseconds'].includes(String(format)), 'invalid_time_format', '时间格式不支持');
  checkUrl(value.url, value.allow_http === true);
  return { url: value.url, headers: validateHeaders(value.headers ?? {}), allow_http: value.allow_http === true,
    timeout_ms: timeout, max_bytes: size, mapping, trusted_received_at: value.trusted_received_at === true, time_format: format as UrlConfig['time_format'] };
}
function validPath(path: string) { return path.split('.').length <= 16 && path.split('.').every(p => /^[\w-]+$/.test(p) && !['__proto__', 'constructor', 'prototype'].includes(p)); }
function at(object: unknown, path: string): unknown {
  let value = object;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
function extractSenderAddress(sender: string): string {
  const parsed = parseHeaderAddresses(sender);
  if (parsed.length) {
    const unique = new Set(parsed.map(p => p.address));
    return unique.size === 1 ? [...unique][0] : '';
  }
  const trimmed = sender.trim().toLowerCase();
  return /^[^\s@<>"']+@[^\s@<>"']+$/.test(trimmed) ? trimmed : '';
}
function string(value: unknown) { return typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : ''; }
function checkJsonTree(root: unknown) {
  const queue: [unknown, number][] = [[root, 0]];
  let count = 0;
  while (queue.length) {
    const [value, depth] = queue.pop()!;
    assert(++count <= 50_000 && depth <= 64, 'url_json_complexity', 'JSON 嵌套或字段数量超过解析上限', 502);
    if (value && typeof value === 'object') for (const child of Object.values(value)) {
      assert(queue.length + count < 50000, 'url_json_complexity', 'JSON 字段数量超过解析上限', 502);
      queue.push([child, depth + 1]);
    }
  }
}
function parseTime(value: unknown, format: UrlConfig['time_format']) {
  if (format.startsWith('unix_')) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) return null;
    const raw = Number(value) * (format === 'unix_seconds' ? 1000 : 1);
    if (!Number.isFinite(raw) || raw < 0) return null;
    const time = format === 'unix_seconds' ? Math.floor(raw) : raw;
    return Number.isSafeInteger(time) ? time : null;
  }
  if (typeof value !== 'string') return null;
  if (format === 'iso' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return null;
  if (format === 'rfc2822' && !/(?:[+-]\d{4}|GMT|UT)$/i.test(value.trim())) return null;
  const time = Date.parse(value);
  return Number.isSafeInteger(time) && time >= 0 ? time : null;
}
export async function parseUrlMail(bytes: Uint8Array, contentType: string, config: UrlConfig, options: { runDefaultExtract?: boolean } = {}) {
  assert(bytes.byteLength <= config.max_bytes, 'upstream_too_large', '响应超过解析上限', 502);
  const text = new TextDecoder().decode(bytes);
  const mappings: { field: StandardField; path: string; present: boolean; trusted?: boolean }[] = [];
  let format: 'json' | 'eml' | 'html' | 'text';
  let object: unknown = null;
  const mail: ParsedMail = { sender: '', senderAddress: '', subject: '无主题', text: '', html: '', headers: [], attachments: [] };
  if (/json/i.test(contentType) || /^\s*[\[{]/.test(text)) {
    try { object = JSON.parse(text); } catch { throw new AppError('url_invalid_json', '响应看似 JSON，但内容无法解析', 502); }
    assert(object && typeof object === 'object' && !Array.isArray(object), 'url_not_single_message', 'URL 响应必须表示一封邮件，不自动解析邮件列表', 502);
    checkJsonTree(object); format = 'json';
  } else if (/message\/rfc822/i.test(contentType) || /\.eml$/i.test(new URL(config.url).pathname) || /^(?:From|To|Subject|MIME-Version|Return-Path|Received|Delivered-To|Message-ID|Content-Type|Date):[^]*?\r?\n\r?\n/i.test(text)) {
    format = 'eml';
    try { Object.assign(mail, await commonParseMail(bytes)); }
    catch { throw new AppError('url_invalid_eml', 'URL 返回的 EML 邮件无法解析', 502); }
    const headers = Object.fromEntries(mail.headers.map(h => [h.key.toLowerCase(), h.value]));
    object = { ...headers, subject: mail.subject, from: mail.sender, text: mail.text, html: mail.html };
  } else if (/text\/html/i.test(contentType) || /^\s*(?:<!doctype\s+html|<html\b|<body\b|<(?:p|div|table)\b)/i.test(text)) {
    format = 'html'; mail.html = text;
    mail.subject = visibleText(text.match(/<title\b[^>]*>([^]*?)<\/title>/i)?.[1] || '') || '无主题';
    object = { subject: mail.subject, html: text };
  } else { format = 'text'; mail.text = text; object = { text }; }
  const hints: Record<StandardField, string[]> = {
    id: format === 'eml' ? ['message-id'] : ['id', 'message_id', 'messageId'],
    subject: ['subject'], from: ['from.emailAddress.address', 'from.address', 'from', 'sender'], to: ['to', 'recipient'],
    received_at: ['received_at', 'receivedDateTime', 'date'], text: ['text', 'body.content', 'body', 'content'], html: ['html']
  };
  const selected: Partial<Record<StandardField, unknown>> = {};
  for (const field of FIELDS) {
    const path = config.mapping[field] || hints[field].find(p => {
      const candidate = at(object, p);
      return (typeof candidate === 'string' && candidate.trim() !== '') || (typeof candidate === 'number' && Number.isFinite(candidate));
    });
    if (!path) continue;
    const value = at(object, path);
    selected[field] = value;
    mappings.push({ field, path, present: value !== undefined && value !== null, ...(field === 'received_at' ? { trusted: Boolean(config.mapping.received_at && config.trusted_received_at) } : {}) });
  }
  mail.subject = string(selected.subject) || mail.subject;
  if (format !== 'eml' || Boolean(config.mapping.from)) {
    const nextSender = string(selected.from);
    if (nextSender) {
      mail.sender = nextSender;
      mail.senderAddress = extractSenderAddress(nextSender);
    }
  }
  mail.text = string(selected.text) || mail.text;
  mail.html = string(selected.html) || mail.html;
  if (format === 'json' && !mail.html && !config.mapping.text && /<(?:html|body|div|p|table|a|span)\b/i.test(mail.text)) {
    mail.html = mail.text; mail.text = visibleText(mail.html);
  }
  const trusted = Boolean(config.mapping.received_at && config.trusted_received_at);
  const receivedAt = trusted ? parseTime(selected.received_at, config.time_format) : null;
  const timeState = !trusted ? 'unknown' : receivedAt === null ? 'invalid' : receivedAt > Date.now() ? 'future' : 'known';
  const unsafeNumericId = typeof selected.id === 'number' && !Number.isSafeInteger(selected.id);
  const stableId = unsafeNumericId ? '' : string(selected.id);
  const canonical = JSON.stringify([mail.subject, mail.senderAddress, string(selected.to), mail.text.replace(/\r\n/g, '\n').trim(), mail.html.replace(/\r\n/g, '\n').trim()]);
  const identity = stableId ? `id:${await sha256(stableId)}` : receivedAt !== null ? `time:${receivedAt}:${await sha256(canonical)}` : `content:${await sha256(canonical)}`;
  const limitation = unsafeNumericId
    ? '响应中的数值型 ID 超出 JS 安全整数范围，已回退为内容/时间标识以避免精度丢失碰撞。'
    : !stableId && receivedAt === null ? '无稳定 ID 和可信时间，无法区分重复获取的旧邮件与内容完全相同的新邮件。' : null;
  const receivedAtForArchive = timeState === 'known' ? receivedAt : null;
  return { format, mail, receivedAt, receivedAtForArchive, timeState, identity, stableId: Boolean(stableId), mappings, limitation,
    identityStrategy: stableId ? 'upstream_id' : receivedAt !== null ? 'received_time_and_content' : 'content_time_unknown',
    extraction: options.runDefaultExtract === false ? null : extract(mail.subject, mail.text, mail.html) };
}
export function previewUrlMail(parsed: Awaited<ReturnType<typeof parseUrlMail>>) {
  return { format: parsed.format, mappings: parsed.mappings, time_state: parsed.timeState, received_at: parsed.receivedAt,
    identity_strategy: parsed.identityStrategy, limitation: parsed.limitation,
    subject: parsed.mail.subject.slice(0, 2048), from: parsed.mail.sender.slice(0, 1024),
    text_preview: (parsed.mail.text || visibleText(parsed.mail.html)).slice(0, 1000),
    extraction: parsed.extraction };
}
