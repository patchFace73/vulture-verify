// Adapted from cloudflare_temp_email commonParseMail, MIT © 2023 Dream Hunter.
// Preserve the postal-mime path; errors are explicit and must retain raw content.
import PostalMime, { addressParser } from 'postal-mime';
import type { ParsedMail } from './types';

export const MAX_ATTACHMENTS = 64;
const MAX_HEADERS_BYTES = 2 * 1024 * 1024;
const EMAIL_IN_HEADER = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+/gi;

export function parseHeaderAddresses(rawValue: string): { name: string; address: string }[] {
  try {
    return addressParser(rawValue, { flatten: true })
      .map(entry => ({
        name: (entry.name || '').trim(),
        address: (entry.address || '').trim().toLowerCase()
      }))
      .filter(entry => Boolean(entry.address));
  } catch {
    return [];
  }
}

function skipBalancedComment(value: string, start: number): number {
  let depth = 0;
  for (let i = start; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) { i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

// Single-pass RFC 5322 CFWS comment & display-name quote stripper.
// - Balanced nested comments `(...)` are replaced with space (so quotes inside
//   comments cannot disturb quote scanning); unclosed `(` is kept literally.
// - Quoted strings before `@` (quoted local-parts like `"evil"@blocked.example`)
//   are retained as sanitized local tokens; other quoted strings (display names)
//   are blanked so `"spam@blocked.example" <ok@trusted.example>` won't false-match.
// - Do NOT collapse dots globally outside angle brackets: `evil@blocked.example .x`
//   must keep `evil@blocked.example` intact instead of morphing into `.example.x`.
function stripHeaderCfwsAndDisplayQuotes(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; ) {
    const ch = value[i];
    if (ch === '(') {
      const next = skipBalancedComment(value, i);
      if (next !== -1) { out += ' '; i = next; continue; }
      out += '('; i++; continue;
    }
    if (ch === '"') {
      let inner = '', j = i + 1, closed = false;
      while (j < value.length) {
        if (value[j] === '\\' && j + 1 < value.length) { inner += value[j + 1]; j += 2; continue; }
        if (value[j] === '"') { closed = true; break; }
        inner += value[j]; j++;
      }
      if (!closed) { out += '"'; i++; continue; }
      let k = j + 1;
      while (k < value.length) {
        if (value[k] === ' ' || value[k] === '\t') { k++; continue; }
        if (value[k] === '(') {
          const after = skipBalancedComment(value, k);
          if (after !== -1) { k = after; continue; }
        }
        break;
      }
      if (value[k] === '@') {
        out += inner.replace(/[^a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]/g, '_').replace(/^\.+|\.+$/g, '').replace(/\.{2,}/g, '.') || '_';
      } else {
        out += ' ';
      }
      i = j + 1;
      continue;
    }
    out += ch; i++;
  }
  return out;
}

// Find the byte offset of the RFC 5322 header/body separator (`\r\n\r\n` or `\n\n`)
// without decoding up to 2 MiB of body text when headers are small.
function headerEndOffset(raw: Uint8Array, limit: number): number {
  const max = Math.min(raw.byteLength, limit);
  for (let i = 0; i < max; i++) {
    if (raw[i] === 0x0a) {
      if (i + 1 < max && raw[i + 1] === 0x0a) return i;
      if (i + 2 < max && raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) return i;
    }
  }
  return max;
}

// Independent, bounded RFC 5322 header scanner for `From:` addresses so sender
// blocklists still apply even when PostalMime fails or multiple From headers exist.
export function extractRawFromAddresses(raw: Uint8Array): string[] {
  const headBytes = raw.subarray(0, headerEndOffset(raw, MAX_HEADERS_BYTES));
  const head = new TextDecoder('latin1').decode(headBytes);
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  const found = new Set<string>();
  for (const line of unfolded.split(/\r?\n/)) {
    if (!/^from\s*:/i.test(line)) continue;
    const rawValue = line.slice(line.indexOf(':') + 1);
    for (const entry of parseHeaderAddresses(rawValue)) found.add(entry.address);
    const stripped = stripHeaderCfwsAndDisplayQuotes(rawValue);
    for (const match of stripped.replace(/\s*@\s*/g, '@').match(EMAIL_IN_HEADER) || []) found.add(match.toLowerCase());
    for (const bracket of stripped.matchAll(/<([^<>]+)>/g)) {
      const inner = bracket[1].replace(/\s*([@.])\s*/g, '$1');
      for (const match of inner.match(EMAIL_IN_HEADER) || []) found.add(match.toLowerCase());
    }
  }
  return [...found];
}

export async function commonParseMail(raw: ArrayBuffer | Uint8Array | string): Promise<ParsedMail> {
  const parsed = await PostalMime.parse(raw);
  const headers = parsed.headers || [];
  const allFroms = new Set<string>();
  const displayEntries: string[] = [];
  const seenDisplay = new Set<string>();
  const pushFrom = (address: string, name = '') => {
    const addr = address.trim().toLowerCase();
    if (!addr) return;
    const isNew = !allFroms.has(addr);
    allFroms.add(addr);
    const label = name.trim() ? `${name.trim()} <${addr}>` : addr;
    if (isNew && !seenDisplay.has(label)) {
      seenDisplay.add(label);
      displayEntries.push(label);
    }
  };
  let primaryName = '';
  const from = parsed.from;
  if (from) {
    if ('address' in from && from.address) {
      primaryName = from.name || '';
      pushFrom(from.address, from.name || '');
    } else if ('group' in from && Array.isArray(from.group)) {
      primaryName = from.name || '';
      for (const member of from.group) {
        if (member.address) pushFrom(member.address, member.name || '');
      }
    } else {
      primaryName = from.name || '';
    }
  }
  for (const header of headers) {
    if (header.key.toLowerCase() !== 'from') continue;
    for (const entry of parseHeaderAddresses(header.value)) {
      if (!primaryName && entry.name) primaryName = entry.name;
      pushFrom(entry.address, entry.name);
    }
  }
  // When multiple distinct From addresses exist, sender identity is ambiguous:
  // blank senderAddress so sender-pinned Tier-1 rules and /code?from= cannot be
  // spoofed, while keeping every observed sender visible in `sender`.
  const uniqueFroms = [...allFroms];
  const senderAddress = uniqueFroms.length === 1 ? uniqueFroms[0] : '';
  const sender = uniqueFroms.length > 1
    ? displayEntries.join(', ')
    : (uniqueFroms.length === 1 ? `${primaryName} <${uniqueFroms[0]}>`.trim() : primaryName.trim());
  const rawAttachments = parsed.attachments || [];
  return {
    sender,
    senderAddress,
    fromAddresses: uniqueFroms,
    subject: parsed.subject || '无主题', text: parsed.text || '', html: parsed.html || '',
    headers,
    attachmentsTruncated: rawAttachments.length > MAX_ATTACHMENTS,
    attachments: rawAttachments.slice(0, MAX_ATTACHMENTS).map(att => ({
      filename: att.filename || 'attachment', mimeType: att.mimeType || 'application/octet-stream',
      content: typeof att.content === 'string' ? new TextEncoder().encode(att.content) : new Uint8Array(att.content as ArrayBuffer),
      disposition: att.disposition || 'attachment',
      contentId: att.contentId
    }))
  };
}
