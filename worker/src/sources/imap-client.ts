import { connect } from 'cloudflare:sockets';
import { AppError, assert } from '../errors';
import { withinDeadline } from './http';

export interface ImapSocket {
  readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>; closed: Promise<unknown>; close(): Promise<void>;
}
export type ImapConnector = () => ImapSocket;
export const connectOutlook: ImapConnector = () => connect({ hostname: 'outlook.office365.com', port: 993 }, { secureTransport: 'on', allowHalfOpen: false });
export type ImapValue = string | Uint8Array | null | ImapValue[];
const encoder = new TextEncoder(), decoder = new TextDecoder();
const MAX_MIME = 25 * 1024 * 1024;
function protocol(condition: unknown): asserts condition { assert(condition, 'imap_protocol', 'IMAP 响应格式无效或超出解析限制', 502); }
function quote(value: string) { protocol(!/[\r\n\x00]/.test(value)); return `"${value.replace(/[\\"]/g, '\\$&')}"`; }
export function uid(value: ImapValue | undefined) {
  protocol(typeof value === 'string' && /^\d+$/.test(value));
  const n = Number(value); protocol(Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff); return n;
}
export function internalDate(value: ImapValue | undefined) {
  protocol(typeof value === 'string');
  const match = /^ ?(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(value);
  protocol(match);
  const [, day, month, year, h, m, s, sign, zh, zm] = match;
  const monthIndex = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(month.toLowerCase());
  protocol(monthIndex >= 0 && +year >= 1970 && +h < 24 && +m < 60 && +s < 60 && +zh <= 23 && +zm < 60);
  const date = new Date(Date.UTC(+year, monthIndex, +day, +h, +m, +s));
  protocol(date.getUTCDate() === +day && date.getUTCMonth() === monthIndex);
  return date.getTime() - (sign === '+' ? 1 : -1) * (+zh * 60 + +zm) * 60_000;
}
export function parseImap(parts: (string | Uint8Array)[]): ImapValue[] {
  const root: ImapValue[] = [], stack = [root]; let count = 0;
  for (const part of parts) {
    if (typeof part !== 'string') { stack.at(-1)!.push(part); continue; }
    for (let i = 0; i < part.length;) {
      const ch = part[i];
      if (/\s/.test(ch)) { i++; continue; }
      protocol(++count < 500_000);
      if (ch === '(') { const group: ImapValue[] = []; stack.at(-1)!.push(group); stack.push(group); protocol(stack.length <= 20); i++; }
      else if (ch === ')') { protocol(stack.length > 1); stack.pop(); i++; }
      else if (ch === '"') {
        let value = '', closed = false; i++;
        while (i < part.length) {
          if (part[i] === '"') { i++; closed = true; break; }
          if (part[i] === '\\') { i++; protocol(i < part.length); }
          value += part[i++];
        }
        protocol(closed); stack.at(-1)!.push(value);
      } else {
        const start = i; while (i < part.length && !/[\s()]/.test(part[i])) i++;
        const atom = part.slice(start, i);
        // Unquoted NIL represents an absent nstring in RFC 3501; quoted "NIL" stays a string.
        stack.at(-1)!.push(atom.toUpperCase() === 'NIL' ? null : atom);
      }
    }
  }
  protocol(stack.length === 1); return root;
}
export class ImapClient {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer: Uint8Array = new Uint8Array(0); private offset = 0; private sequence = 0; private ended = false;
  constructor(private socket: ImapSocket, private deadline: number) {
    this.reader = socket.readable.getReader(); this.writer = socket.writable.getWriter();
    void socket.closed.catch(() => {});
  }
  private async readChunk(deadline: number) {
    const item = await withinDeadline(this.reader.read(), deadline);
    assert(!item.done, 'imap_disconnected', 'IMAP 连接提前关闭', 502);
    this.buffer = item.value; this.offset = 0;
  }
  private async line(deadline: number) {
    const parts: Uint8Array[] = []; let length = 0;
    while (true) {
      if (this.offset === this.buffer.length) await this.readChunk(deadline);
      const end = this.buffer.indexOf(10, this.offset), stop = end === -1 ? this.buffer.length : end + 1;
      const part = this.buffer.slice(this.offset, stop); parts.push(part); length += part.length; this.offset = stop;
      protocol(length <= 2 * 1024 * 1024);
      if (end !== -1) {
        const bytes = new Uint8Array(length); let cursor = 0;
        for (const piece of parts) { bytes.set(piece, cursor); cursor += piece.length; }
        protocol(length >= 2 && bytes[length - 2] === 13); return decoder.decode(bytes.subarray(0, length - 2));
      }
    }
  }
  private async literal(length: number, deadline: number) {
    assert(Number.isSafeInteger(length) && length >= 0 && length <= MAX_MIME, 'imap_message_too_large', 'IMAP 原始邮件超过 25 MiB 限制', 502);
    const value = new Uint8Array(length); let filled = 0;
    while (filled < length) {
      if (this.offset === this.buffer.length) await this.readChunk(deadline);
      const size = Math.min(length - filled, this.buffer.length - this.offset);
      value.set(this.buffer.subarray(this.offset, this.offset + size), filled); this.offset += size; filled += size;
    }
    return value;
  }
  private async response(deadline: number) {
    const parts: (string | Uint8Array)[] = []; let size = 0;
    while (true) {
      const line = await this.line(deadline); size += line.length;
      if (parts.length === 0) {
        // RFC 3501 §7.1: status responses carry arbitrary human-readable text
        // that may contain unbalanced quotes, parens, or even trailing `{digits}`.
        const statusLine = /^(\*|[A-Za-z0-9]+)\s+(OK|NO|BAD|BYE|PREAUTH)(?:\s+(\[[^\]]*\]))?(?:\s+(.*))?$/i.exec(line);
        if (statusLine) {
          const out: ImapValue[] = [statusLine[1], statusLine[2].toUpperCase()];
          if (statusLine[3]) out.push(statusLine[3]);
          if (statusLine[4]) out.push(statusLine[4]);
          return { values: out, size };
        }
        if (line.startsWith('+')) return { values: ['+', line.slice(1).trim()], size };
      }
      const literal = /\{(\d+)\+?\}$/.exec(line);
      if (!literal) { parts.push(line); break; }
      const length = Number(literal[1]);
      assert(Number.isSafeInteger(length) && length <= MAX_MIME, 'imap_message_too_large', 'IMAP 原始邮件超过 25 MiB 限制', 502); size += length; protocol(size <= MAX_MIME + 2 * 1024 * 1024);
      parts.push(line.slice(0, literal.index), await this.literal(length, deadline));
      protocol(parts.length < 32);
    }
    return { values: parseImap(parts), size };
  }
  private async write(value: string, deadline: number) { await withinDeadline(this.writer.write(encoder.encode(value + '\r\n')), deadline); }
  async greet() {
    const deadline = Math.min(this.deadline, Date.now() + 15_000);
    await withinDeadline(this.socket.opened, deadline);
    const { values } = await this.response(deadline);
    protocol(values[0] === '*' && values[1] === 'OK');
  }
  async command(command: string, continuation?: (index: number) => string) {
    const deadline = Math.min(this.deadline, Date.now() + 15_000), tag = `V${++this.sequence}`;
    const result: ImapValue[][] = []; let continuations = 0, size = 0;
    await this.write(`${tag} ${command}`, deadline);
    while (true) {
      const response = await this.response(deadline), values = response.values;
      size += response.size; protocol(size <= MAX_MIME + 4 * 1024 * 1024 && result.length < 10000);
      if (values[0] === tag) {
        if (values[1] !== 'OK') {
          const authentication = command.startsWith('AUTHENTICATE');
          throw new AppError(authentication ? 'imap_authorization' : 'imap_command_failed', authentication ? 'IMAP XOAUTH2 登录失败，请检查此账号的 IMAP 授权' : 'IMAP 服务器拒绝取件命令', 502);
        }
        result.push(values); return result;
      }
      if (values[0] === '+') { protocol(continuation && continuations < 2); await this.write(continuation(continuations++), deadline); }
      else {
        protocol(values[0] === '*');
        assert(values[1] !== 'BYE' || command === 'LOGOUT', 'imap_disconnected', 'IMAP 服务器结束连接', 502);
        result.push(values);
      }
    }
  }
  async authenticate(email: string, token: string) {
    protocol(!/[\x00-\x20\x7f]/.test(email) && !/[\x00-\x20\x7f]/.test(token));
    const capabilities = (await this.command('CAPABILITY')).flat().filter((v): v is string => typeof v === 'string').map(v => v.toUpperCase());
    assert(capabilities.includes('AUTH=XOAUTH2'), 'imap_auth_unsupported', 'IMAP 服务器未提供 XOAUTH2', 502);
    const sasl = btoa(Array.from(encoder.encode(`user=${email}\x01auth=Bearer ${token}\x01\x01`), byte => String.fromCharCode(byte)).join(''));
    const initial = capabilities.includes('SASL-IR');
    await this.command(`AUTHENTICATE XOAUTH2${initial ? ` ${sasl}` : ''}`, index => !initial && index === 0 ? sasl : '');
  }
  async folders() {
    const responses = await this.command('LIST "" "*"');
    const folders: { name: string; flags: string[] }[] = [];
    for (const values of responses) {
      if (values[0] !== '*' || String(values[1]).toUpperCase() !== 'LIST') continue;
      protocol(Array.isArray(values[2]));
      const raw = values[4]; protocol(typeof raw === 'string' || raw instanceof Uint8Array);
      const name = typeof raw === 'string' ? raw : decoder.decode(raw);
      protocol(name.length > 0 && name.length <= 1024 && !/[\r\n\x00]/.test(name));
      const flags = values[2].map(v => String(v).toLowerCase());
      if (!flags.includes('\\noselect')) folders.push({ name, flags });
    }
    const inbox = folders.find(f => f.name.toUpperCase() === 'INBOX');
    const marked = folders.filter(f => f.flags.includes('\\junk'));
    const named = folders.filter(f => /^(junk|junk email|junk e-mail|spam)$/i.test(f.name));
    const junk = marked.length === 1 ? marked[0] : marked.length > 1 ? (marked.find(f => /junk/i.test(f.name)) || marked[0]) : named.length === 1 ? named[0] : null;
    assert(inbox && junk, 'imap_folder_mapping', '无法唯一识别服务器收件箱和垃圾邮件目录', 502);
    return [{ name: inbox.name, label: 'inbox' }, { name: junk.name, label: 'junkemail' }];
  }
  async examine(folder: string) {
    const records = await this.command(`EXAMINE ${quote(folder)}`);
    const text = records.flat().filter(v => typeof v === 'string').join(' ');
    const match = /\[UIDVALIDITY (\d+)\]/i.exec(text); protocol(match);
    return uid(match[1]);
  }
  async search(since?: number) {
    let filter = 'ALL';
    if (since !== undefined) {
      const day = new Date(since - 86400_000);
      filter = `SINCE ${day.getUTCDate()}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][day.getUTCMonth()]}-${day.getUTCFullYear()}`;
    }
    const records = await this.command(`UID SEARCH ${filter}`);
    const found = records.filter(v => v[0] === '*' && String(v[1]).toUpperCase() === 'SEARCH');
    protocol(found.length >= 1);
    const allUids = found.flatMap(row => row.slice(2).map(uid));
    return [...new Set(allUids)].sort((a, b) => b - a);
  }
  async fetch(id: number) {
    const records = await this.command(`UID FETCH ${uid(String(id))} (UID INTERNALDATE BODY.PEEK[])`);
    let receivedAt: number | undefined, raw: Uint8Array | undefined, matched = false;
    for (const record of records) {
      if (record[0] !== '*' || String(record[2]).toUpperCase() !== 'FETCH' || !Array.isArray(record[3])) continue;
      const values = record[3];
      let fetchedUid: number | undefined, recTime: number | undefined, recRaw: Uint8Array | undefined;
      for (let i = 0; i < values.length; i += 2) {
        const key = String(values[i]).toUpperCase(), value = values[i + 1];
        if (key === 'UID') fetchedUid = uid(value);
        else if (key === 'INTERNALDATE') recTime = internalDate(value);
        else if (key === 'BODY[]') {
          if (value === null) return null;
          if (value instanceof Uint8Array) recRaw = value;
          else if (typeof value === 'string') recRaw = encoder.encode(value);
          else protocol(false);
        }
      }
      if (fetchedUid !== id) continue;
      matched = true;
      if (recTime !== undefined) receivedAt = recTime;
      if (recRaw !== undefined) raw = recRaw;
    }
    if (!matched) return null;
    protocol(receivedAt !== undefined && raw !== undefined);
    return { receivedAt, raw };
  }
  async close() {
    if (this.ended) return; this.ended = true;
    // Hard close is essential when a read is waiting or a server stops answering.
    await Promise.allSettled([withinDeadline(this.socket.close(), Date.now() + 1000), withinDeadline(this.reader.cancel(), Date.now() + 1000), withinDeadline(this.writer.abort(), Date.now() + 1000)]);
    try { this.reader.releaseLock(); } catch {}
    try { this.writer.releaseLock(); } catch {}
  }
}
