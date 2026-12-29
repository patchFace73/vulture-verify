import { assert, AppError } from '../errors';
import type { Env } from '../types';

const encoder = new TextEncoder();
export const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
export const randomToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const sha256 = async (value: string | Uint8Array) => hex(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value as Uint8Array<ArrayBuffer>));
export function constantTimeEqual(a: string, b: string): boolean {
  let result = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) result |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return result === 0;
}
export async function hashPassword(password: string, salt = randomToken()): Promise<string> {
  // Workers WebCrypto caps PBKDF2 iterations at 100,000. A unique 256-bit salt,
  // server-side rate limits and optional independent TOTP accompany this KDF.
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 100_000, salt: encoder.encode(salt) }, key, 256);
  return `pbkdf2-sha256:100000:${salt}:${hex(bits)}`;
}
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algo, rounds, salt] = encoded.split(':');
  if (algo !== 'pbkdf2-sha256' || rounds !== '100000' || !salt) return false;
  return constantTimeEqual(await hashPassword(password, salt), encoded);
}
function base64(bytes: Uint8Array) {
  return btoa(Array.from(bytes, c => String.fromCharCode(c)).join(''));
}
function unbase64(value: string) { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
const aesKeyCache = new Map<string, Promise<CryptoKey>>();
function masterKey(value: string) {
  assert(typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value), 'key_unconfigured', '主密钥未配置', 503);
  const k = value.toLowerCase();
  let cached = aesKeyCache.get(k);
  if (!cached) {
    cached = crypto.subtle.importKey('raw', Uint8Array.from(k.match(/../g)!, v => parseInt(v, 16)), 'AES-GCM', false, ['encrypt', 'decrypt']);
    aesKeyCache.set(k, cached);
  }
  return cached;
}
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();
function indexKey(value: string) {
  assert(typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value), 'key_unconfigured', '主密钥未配置', 503);
  const k = value.toLowerCase();
  let cached = hmacKeyCache.get(k);
  if (!cached) {
    cached = crypto.subtle.digest('SHA-256', encoder.encode(`vv-hmac-index-key:${k}`))
      .then(raw => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
    hmacKeyCache.set(k, cached);
  }
  return cached;
}
// Keyed blind index for O(1) duplicate lookup without decrypting every row.
// Prefixed with the key id (`v1.<kid>.<hex>`) so rotation can query both keys.
export async function blindIndex(value: string, key: string, context: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await indexKey(key), encoder.encode(`${context}\0${value}`));
  return `v1.${await keyId(key)}.${hex(sig)}`;
}
// v2 ciphertext names its key: `v2.<kid>.<iv>.<data>`, kid = first 8 hex of a
// domain-separated SHA-256 of the key. It reveals nothing usable about the key
// but lets decryption pick it directly during rotation. v1 (no kid) stays
// readable forever so old rows and old backups keep working.
const kids = new Map<string, string>();
export async function keyId(key: string) {
  let id = kids.get(key);
  if (!id) { id = (await sha256(`vv-master-key-id:${key.toLowerCase()}`)).slice(0, 8); kids.set(key, id); }
  return id;
}
// Current key first; MASTER_KEY_PREVIOUS is only accepted for decryption.
export function masterKeys(env: Pick<Env, 'MASTER_KEY' | 'MASTER_KEY_PREVIOUS'>) {
  return [env.MASTER_KEY, ...(env.MASTER_KEY_PREVIOUS && env.MASTER_KEY_PREVIOUS !== env.MASTER_KEY ? [env.MASTER_KEY_PREVIOUS] : [])];
}
export async function encrypt(value: string, key: string, context: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, await masterKey(key), encoder.encode(value));
  return `v2.${await keyId(key)}.${base64(iv)}.${base64(new Uint8Array(data))}`;
}
async function open(key: string, iv: string, data: string, context: string) {
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unbase64(iv), additionalData: encoder.encode(context) }, await masterKey(key), unbase64(data)));
}
export async function decrypt(value: string, keys: string | string[], context: string): Promise<string> {
  const ring = typeof keys === 'string' ? [keys] : keys, parts = value.split('.');
  if (parts[0] === 'v2') {
    const [, kid, iv, data] = parts;
    assert(kid && iv && data && parts.length === 4, 'invalid_ciphertext', '密文格式无效', 500);
    for (const key of ring) if (await keyId(key) === kid) return open(key, iv, data, context);
    throw new AppError('key_unavailable', '密文所用的主密钥未配置', 500);
  }
  const [version, iv, data] = parts;
  assert(version === 'v1' && iv && data && parts.length === 3, 'invalid_ciphertext', '密文格式无效', 500);
  // v1 carries no key id: try each configured key; AES-GCM authenticates the right one.
  for (const [index, key] of ring.entries()) {
    try { return await open(key, iv, data, context); } catch (error) { if (index === ring.length - 1) throw error; }
  }
  throw new AppError('key_unavailable', '密文所用的主密钥未配置', 500);
}
// Whether a stored value is already encrypted with the current key (v2 + its kid).
export async function currentKeyPrefix(key: string) { return `v2.${await keyId(key)}.`; }
