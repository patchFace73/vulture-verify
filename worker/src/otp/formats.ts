import * as OTPAuth from 'otpauth';
import { assert, AppError } from '../errors';

export const MAX_IMPORT_ITEMS = 1000;
const MAX_URI_LENGTH = 2048;
const MAX_SECRET_LENGTH = 1024;

export interface OtpInput {
  name: string; issuer: string; kind: 'totp' | 'hotp'; secret: string;
  algorithm: string; digits: number; period: number; counter: number;
  // Kept for the stored row shape only: grouping is by issuer and entries are
  // no longer linked to mailboxes, so inputs always store the defaults.
  group_id: string; mailbox_id: string | null; icon: string; notes: string;
}
export interface OtpInputOptions {
  lenientBase32?: boolean;
  fallbackName?: boolean;
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
function string(value: unknown, max: number, required = false) {
  assert(typeof value === 'string' && value.length <= max && !LONE_SURROGATE.test(value) && (!required || value.trim().length > 0), 'invalid_otp', 'OTP 文本字段无效'); return value;
}
export function otpInput(value: any, options: OtpInputOptions = {}): OtpInput {
  assert(value && typeof value === 'object', 'invalid_otp', 'OTP 条目格式无效');
  const kind = String(value.kind ?? 'totp').toLowerCase(), algorithm = String(value.algorithm ?? 'SHA1').toUpperCase();
  if (kind === 'steam') throw new AppError('unsupported_otp', '暂不支持 Steam 令牌算法');
  assert(kind === 'totp' || kind === 'hotp', 'unsupported_otp', '仅支持 TOTP/HOTP');
  assert(['SHA1', 'SHA256', 'SHA512'].includes(algorithm), 'unsupported_otp', '仅支持 SHA1/SHA256/SHA512');
  const digits = value.digits ?? 6, period = kind === 'hotp' && (value.period === 0 || value.period == null) ? 30 : (value.period ?? 30), counter = value.counter ?? 0;
  assert(Number.isInteger(digits) && digits >= 6 && digits <= 10, 'unsupported_otp', 'OTP 位数必须是 6–10');
  assert(Number.isSafeInteger(period) && period >= 1 && period <= 86400, 'unsupported_otp', 'TOTP 周期必须为 1–86400 秒');
  assert(Number.isSafeInteger(counter) && counter >= 0 && counter < Number.MAX_SAFE_INTEGER, 'unsupported_otp', 'HOTP 计数器超出支持的安全整数范围');
  const rawSecret = string(value.secret, MAX_SECRET_LENGTH, true).replace(/\s/g, '').toUpperCase().replace(/=+$/, '');
  assert(/^[A-Z2-7]+$/.test(rawSecret) && [0, 2, 4, 5, 7].includes(rawSecret.length % 8), 'invalid_secret', 'secret 必须是完整有效的 Base32');
  let normalized: string;
  try { normalized = OTPAuth.Secret.fromBase32(rawSecret).base32; } catch { throw new AppError('invalid_secret', 'secret 必须是有效的 Base32'); }
  assert(options.lenientBase32 || normalized === rawSecret, 'invalid_secret', 'Base32 包含非规范末尾位');
  const icon = string(value.icon ?? '', 32);
  assert(['', 'key', 'shield', 'mail', 'code', 'cloud', 'lock'].includes(icon), 'invalid_icon', '请选择本地图标');
  const issuer = string(value.issuer ?? '', 320).trim();
  const rawName = typeof value.name === 'string' && value.name.trim().length > 0
    ? value.name.trim()
    : (options.fallbackName && issuer.length > 0 ? issuer : value.name);
  return { name: string(rawName, 320, true).trim(), issuer, kind, secret: normalized, algorithm, digits, period, counter,
    group_id: '', mailbox_id: null, icon, notes: string(value.notes ?? '', 4000) };
}
export function uriInput(uri: string, options: OtpInputOptions = {}): OtpInput {
  assert(typeof uri === 'string' && uri.length > 0 && uri.length <= MAX_URI_LENGTH, 'invalid_uri', 'OTP URI 长度无效');
  let url: URL; try { url = new URL(uri); } catch { throw new AppError('invalid_uri', 'OTP URI 无效'); }
  const kind = url.hostname.toLowerCase();
  if (url.protocol === 'otpauth:' && kind === 'steam') throw new AppError('unsupported_otp', '暂不支持 Steam 令牌算法');
  assert(url.protocol === 'otpauth:' && ['totp', 'hotp'].includes(kind) && !url.username && !url.password && !url.hash, 'invalid_uri', '需要 otpauth://totp 或 hotp URI');
  const params = new Map<string, string>();
  for (const [k, v] of url.searchParams.entries()) {
    const key = options.lenientBase32 ? k.toLowerCase() : k;
    assert(!params.has(key), 'invalid_uri', 'URI 参数重复');
    params.set(key, v);
  }
  const param = (key: string) => params.get(key) ?? null;
  let label: string; try { label = decodeURIComponent(url.pathname.slice(1)); } catch { throw new AppError('invalid_uri', 'URI 标签编码无效'); }
  const colon = label.indexOf(':'), explicitIssuer = param('issuer');
  let issuer: string, name: string;
  if (explicitIssuer !== null) {
    issuer = explicitIssuer;
    // The complete issuer may itself contain a colon. An explicit empty issuer
    // disambiguates an account-only label containing colons on our own exports.
    const matchesPrefix = issuer && (options.lenientBase32
      ? label.toLowerCase().startsWith(issuer.toLowerCase() + ':')
      : label.startsWith(issuer + ':'));
    if (matchesPrefix) name = label.slice(issuer.length + 1).replace(/^\s+/, '');
    else {
      // Allow external ARN-style / multi-colon labels (e.g. AWS IAM MFA) under
      // lenient import while still rejecting conflicting `Other:account` issuers.
      const isMultiColonArn = options.lenientBase32 && (/^arn:/i.test(label) || label.indexOf(':', colon + 1) !== -1);
      if (!isMultiColonArn) assert(!issuer || colon === -1, 'invalid_uri', '标签与 issuer 参数不一致');
      name = label;
    }
  } else { issuer = colon === -1 ? '' : label.slice(0, colon); name = colon === -1 ? label : label.slice(colon + 1).replace(/^\s+/, ''); }
  const number = (key: string, fallback: number) => { const v = param(key); assert(v === null || /^\d+$/.test(v), 'invalid_uri', 'URI 数值参数无效'); return v === null ? fallback : Number(v); };
  assert(kind !== 'hotp' || param('counter') !== null, 'invalid_uri', 'HOTP URI 缺少 counter');
  return otpInput({ name, issuer, kind, secret: param('secret'), algorithm: param('algorithm') ?? 'SHA1', digits: number('digits', 6), period: number('period', 30), counter: number('counter', 0) }, options);
}
export function otpUri(entry: OtpInput) {
  const label = wellFormed(entry.issuer ? `${entry.issuer}:${entry.name}` : entry.name);
  const url = new URL(`otpauth://${entry.kind}/${encodeURIComponent(label)}`);
  url.searchParams.set('secret', entry.secret);
  if (entry.issuer || entry.name.includes(':')) url.searchParams.set('issuer', wellFormed(entry.issuer));
  url.searchParams.set('algorithm', entry.algorithm); url.searchParams.set('digits', String(entry.digits));
  url.searchParams.set(entry.kind === 'totp' ? 'period' : 'counter', String(entry.kind === 'totp' ? entry.period : entry.counter));
  return url.href;
}
export function twoFauth(entries: OtpInput[]) {
  for (const [index, entry] of entries.entries()) {
    assert(!entry.name.includes(':') && !entry.issuer.includes(':'), '2fauth_incompatible_label', `第 ${index + 1} 项的名称或发行者含冒号，2FAuth 8.0.2 无法无损导入；请调整该标签或改用 URI 导出`);
    assert(entry.issuer.toLowerCase() !== 'steam', '2fauth_incompatible_issuer', `第 ${index + 1} 项的发行者为 Steam，2FAuth 8.0.2 会自动改为 Steam 算法；请调整发行者标签或改用 URI 导出`);
  }
  // 2FAuth's MigratorFactory requires the 2fauth_ prefix. Explicitly identify
  // this as a compatible producer instead of claiming a native 2FAuth version.
  return { app: '2fauth_compatible_v-verify_v0.1.0', producer: 'v-verify', schema: 1, datetime: new Date().toISOString(), data: entries.map(e => ({ otp_type: e.kind, account: e.name, service: e.issuer, secret: e.secret, digits: e.digits, algorithm: e.algorithm.toLowerCase(), period: e.kind === 'totp' ? e.period : null, counter: e.kind === 'hotp' ? e.counter : null, icon: null, icon_mime: null, icon_file: null, legacy_uri: otpUri(e) })) };
}
export function twoFauthText(entries: OtpInput[]) {
  // Native 8.0.2 calls htmlspecialchars_decode before json_decode. Escaping '&'
  // keeps literal entity text intact (and avoids turning &quot; into invalid JSON).
  return JSON.stringify(twoFauth(entries), null, 2).replace(/&/g, '\\u0026');
}
// Minimal bounded protobuf wire reader for the documented GA migration envelope.
type Field = { number: number; value: bigint | Uint8Array };
const MAX_MIGRATION_FIELDS = 50_000;
function protobuf(bytes: Uint8Array, budget: { fields: number } = { fields: 0 }): Field[] {
  let pos = 0; const fields: Field[] = [];
  const integer = () => { let value = 0n; for (let i = 0; i < 10; i++) { assert(pos < bytes.length, 'invalid_migration', '迁移二维码数据截断'); const b = bytes[pos++]; value |= BigInt(b & 127) << BigInt(i * 7); if (!(b & 128)) return value; } throw new AppError('invalid_migration', '迁移数值过长'); };
  while (pos < bytes.length) {
    assert(fields.length < 10000 && ++budget.fields <= MAX_MIGRATION_FIELDS, 'invalid_migration', '迁移字段过多');
    const tag = Number(integer()), wire = tag & 7, number = tag >>> 3;
    assert(number > 0, 'invalid_migration', '迁移字段无效');
    if (wire === 0) fields.push({ number, value: integer() });
    else if (wire === 2) { const length = Number(integer()); assert(Number.isSafeInteger(length) && length >= 0 && pos + length <= bytes.length, 'invalid_migration', '迁移字段截断'); fields.push({ number, value: bytes.slice(pos, pos + length) }); pos += length; }
    else if (wire === 1 || wire === 5) { pos += wire === 1 ? 8 : 4; assert(pos <= bytes.length, 'invalid_migration', '迁移字段截断'); }
    else throw new AppError('invalid_migration', '迁移 wire 类型不支持');
  }
  return fields;
}
function one(fields: Field[], n: number) { const found = fields.filter(f => f.number === n); assert(found.length <= 1, 'invalid_migration', '迁移字段重复'); return found[0]?.value; }
function numeric(fields: Field[], n: number, fallback: number) { const value = one(fields, n); assert(value === undefined || typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER), 'invalid_migration', '迁移数值超出支持范围'); return value === undefined ? fallback : Number(value); }
function text(fields: Field[], n: number) { const value = one(fields, n); assert(value === undefined || value instanceof Uint8Array, 'invalid_migration', '迁移文本无效'); return value === undefined ? '' : new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(value); }
function migration(uri: string, budget: { fields: number }) {
  const url = new URL(uri); assert(url.protocol === 'otpauth-migration:' && url.hostname === 'offline', 'invalid_migration', '迁移 URI 无效');
  const data = url.searchParams.get('data'); assert(data && data.length < 1_000_000, 'invalid_migration', '迁移数据缺失或过大');
  let bytes: Uint8Array; try { bytes = Uint8Array.from(atob(data.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)); } catch { throw new AppError('invalid_migration', '迁移 Base64 无效'); }
  const fields = protobuf(bytes, budget), version = numeric(fields, 2, 0), size = numeric(fields, 3, 1), index = numeric(fields, 4, 0), batch = numeric(fields, 5, 0);
  assert(version === 1 && size > 0 && size <= 100 && index < size, 'unsupported_migration', '迁移版本或批次参数不支持');
  const items = fields.filter(f => f.number === 1).map(f => { assert(f.value instanceof Uint8Array, 'invalid_migration', '迁移条目无效'); return f.value; });
  return { size, index, batch, items };
}
function migrationEntry(bytes: Uint8Array, budget: { fields: number }) {
  const fields = protobuf(bytes, budget), secret = one(fields, 1); assert(secret instanceof Uint8Array && secret.length > 0, 'invalid_secret', '迁移条目缺少 secret');
  // Proto3 treats enum 0 as the default/unspecified value; Google Authenticator
  // exports 0 when fields match the standard TOTP/SHA1/6 defaults.
  const algorithm = ({ 0: 'SHA1', 1: 'SHA1', 2: 'SHA256', 3: 'SHA512' } as Record<number, string>)[numeric(fields, 4, 0)];
  const digits = ({ 0: 6, 1: 6, 2: 8 } as Record<number, number>)[numeric(fields, 5, 0)];
  const kind = ({ 0: 'totp', 1: 'hotp', 2: 'totp' } as Record<number, string>)[numeric(fields, 6, 0)];
  assert(algorithm && digits && kind, 'unsupported_migration', '迁移条目的算法、位数或类型不支持');
  const buffer = secret.slice().buffer as ArrayBuffer;
  return otpInput({ name: text(fields, 2), issuer: text(fields, 3), kind, secret: new OTPAuth.Secret({ buffer }).base32, algorithm, digits, counter: numeric(fields, 7, 0) }, { fallbackName: true });
}
const IMPORT_OPTIONS: OtpInputOptions = { lenientBase32: true, fallbackName: true };
function parseBitwardenItem(e: any): OtpInput {
  const totp = String(e?.login?.totp ?? '').trim();
  const fallbackName = String(e?.login?.username || e?.name || '').trim();
  const fallbackIssuer = wellFormed(String(e?.name || '').trim()).slice(0, 320);
  const notes = typeof e?.notes === 'string' ? wellFormed(e.notes).slice(0, 4000) : '';
  if (totp.toLowerCase().startsWith('otpauth://')) {
    const parsed = uriInput(totp, IMPORT_OPTIONS);
    return otpInput({ ...parsed, issuer: parsed.issuer || fallbackIssuer, notes: parsed.notes || notes }, IMPORT_OPTIONS);
  }
  return otpInput({ name: fallbackName, issuer: fallbackIssuer, kind: 'totp', secret: totp, notes }, IMPORT_OPTIONS);
}
function parse2fasService(e: any): OtpInput {
  assert(e && typeof e === 'object', 'invalid_otp', '2FAS 条目格式无效');
  const otp = e.otp && typeof e.otp === 'object' ? e.otp : {};
  const kind = String(otp.tokenType ?? 'TOTP').toLowerCase();
  if (kind === 'steam') throw new AppError('unsupported_otp', '暂不支持 Steam 令牌算法（2FAS STEAM 条目）');
  const issuer = String(otp.issuer || e.name || '').trim();
  let name: string;
  if (typeof otp.account === 'string' && otp.account.trim()) {
    name = otp.account.trim();
  } else if (typeof otp.label === 'string' && otp.label.trim()) {
    const rawLabel = otp.label.trim();
    const matchesIssuer = issuer && rawLabel.toLowerCase().startsWith(issuer.toLowerCase() + ':');
    name = matchesIssuer ? (rawLabel.slice(issuer.length + 1).trim() || rawLabel) : rawLabel;
  } else {
    name = String(e.name || issuer).trim();
  }
  return otpInput({ name, issuer, kind, secret: e.secret, algorithm: otp.algorithm ?? 'SHA1', digits: otp.digits ?? 6, period: otp.period ?? 30, counter: otp.counter ?? 0 }, IMPORT_OPTIONS);
}
function requireImportCount(count: number) {
  assert(count > 0 && count <= MAX_IMPORT_ITEMS, 'invalid_import', `单次导入需包含 1–${MAX_IMPORT_ITEMS} 个条目`);
}
export function parseImport(input: string) {
  assert(typeof input === 'string' && input.length > 0 && input.length <= 2_000_000, 'invalid_import', '导入内容为空或超过 2 MB');
  const items: { index: number; entry: OtpInput }[] = [], errors: { index: number; code: string; message: string }[] = [];
  const add = (value: unknown, parse: (v: any) => OtpInput, index: number) => { try { items.push({ index, entry: parse(value) }); } catch (e) { errors.push({ index, code: e instanceof AppError ? e.code : 'invalid_otp', message: e instanceof AppError ? e.message : '条目格式无效' }); } };
  const trimmed = input.trim(); let format = 'otpauth';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let data: any; try { data = JSON.parse(trimmed); } catch { throw new AppError('invalid_import', 'JSON 格式无效'); }
    assert(data && typeof data === 'object' && !Array.isArray(data), 'invalid_import', 'JSON 必须是对象');
    if ('db' in data) {
      format = 'aegis-plaintext'; assert(typeof data.db === 'object' && data.db !== null && !data.header?.slots?.length, 'aegis_encrypted_unsupported', '不支持 Aegis 加密备份，请先导出明文 JSON');
      assert(Array.isArray(data.db.entries), 'invalid_import', 'Aegis 明文缺少 entries');
      requireImportCount(data.db.entries.length);
      data.db.entries.forEach((e: any, i: number) => add(e, e => otpInput({ name: e.name, issuer: e.issuer, kind: e.type, secret: e.info?.secret, algorithm: e.info?.algo, digits: e.info?.digits, period: e.info?.period, counter: e.info?.counter, notes: e.note ?? '' }, IMPORT_OPTIONS), i + 1));
    } else if (data?.schema === 1 && Array.isArray(data.data)) {
      format = '2fauth-schema1';
      requireImportCount(data.data.length);
      data.data.forEach((e: any, i: number) => add(e, e => otpInput({ name: e.account, issuer: e.service, kind: e.otp_type, secret: e.secret, algorithm: e.algorithm, digits: e.digits, period: e.period, counter: e.counter }, IMPORT_OPTIONS), i + 1));
    } else if ('servicesEncrypted' in data && typeof data.servicesEncrypted === 'string' && data.servicesEncrypted.length > 0) {
      throw new AppError('encrypted_import_unsupported', '不支持加密备份，请先导出明文 JSON');
    } else if (Array.isArray(data.services)) {
      format = '2fas-json';
      requireImportCount(data.services.length);
      data.services.forEach((e: any, i: number) => add(e, parse2fasService, i + 1));
    } else if (data.encrypted === true && ('data' in data || Array.isArray(data.items))) {
      throw new AppError('encrypted_import_unsupported', '不支持加密备份，请先导出明文 JSON');
    } else if (Array.isArray(data.items)) {
      format = 'bitwarden-json';
      assert(data.items.length <= 5000, 'invalid_import', 'Bitwarden 备份条目过多，请拆分后导入');
      const totpItems = data.items.filter((e: any) => typeof e?.login?.totp === 'string' && e.login.totp.trim().length > 0);
      requireImportCount(totpItems.length);
      totpItems.forEach((e: any, i: number) => add(e, parseBitwardenItem, i + 1));
    } else {
      throw new AppError('unsupported_import', '仅支持 2FAuth、Aegis 明文、2FAS、Bitwarden JSON 或 otpauth URI');
    }
  } else {
    const lines = trimmed.split(/\r?\n/).map((line, i) => ({ line: line.trim(), index: i + 1 })).filter(v => v.line && !v.line.startsWith('#'));
    if (lines.some(v => v.line.startsWith('otpauth-migration:'))) {
      format = 'google-migration-v1'; assert(lines.every(v => v.line.startsWith('otpauth-migration:')), 'invalid_migration', '迁移批次不能混合其他 URI');
      assert(lines.length <= 100, 'invalid_migration', '迁移批次页数过多');
      const budget = { fields: 0 };
      const batches = [];
      let total = 0;
      for (const v of lines) {
        const batch = migration(v.line, budget);
        total += batch.items.length;
        assert(total <= MAX_IMPORT_ITEMS, 'invalid_import', `单次导入需包含 1–${MAX_IMPORT_ITEMS} 个条目`);
        batches.push(batch);
      }
      const first = batches[0];
      assert(batches.every(v => v.batch === first.batch && v.size === first.size) && new Set(batches.map(v => v.index)).size === first.size && batches.length === first.size, 'migration_batch_incomplete', '迁移二维码批次不完整、重复或属于不同批次');
      requireImportCount(total);
      let index = 0; for (const batch of batches.sort((a, b) => a.index - b.index)) for (const entry of batch.items) add(entry, b => migrationEntry(b, budget), ++index);
    } else {
      requireImportCount(lines.length);
      for (const line of lines) add(line.line, v => uriInput(v, IMPORT_OPTIONS), line.index);
    }
  }
  requireImportCount(items.length + errors.length);
  return { format, items, errors };
}
export function previewImport(input: string) {
  const result = parseImport(input);
  return { ...result, items: result.items.map(({ index, entry }) => ({ index, ...entry, secret: '••••••••' })) };
}
