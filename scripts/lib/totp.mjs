// Zero-dependency RFC 4648 Base32 + RFC 6238 TOTP (SHA-1, 6 digits, 30s) helper
// for operator scripts that perform /auth/login + /auth/reauth without replaying
// the same TOTP step. Never log secrets or generated codes.
import { createHmac } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function decodeBase32(input) {
  const clean = String(input ?? '').replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!clean || !/^[A-Z2-7]+$/.test(clean) || ![0, 2, 4, 5, 7].includes(clean.length % 8)) {
    throw new Error('Invalid Base32 TOTP secret');
  }
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpAt(secret, timestamp = Date.now(), { period = 30, digits = 6 } = {}) {
  const key = decodeBase32(secret);
  const step = Math.floor(timestamp / (period * 1000));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  const code = String(binary % (10 ** digits)).padStart(digits, '0');
  return { code, step };
}

export async function nextTotpCode(secret, lastStep = null, { period = 30, clock = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let current = totpAt(secret, clock(), { period });
  while (lastStep !== null && current.step <= lastStep) {
    const waitMs = (lastStep + 1) * period * 1000 - clock() + 50;
    if (waitMs > 0) await sleep(waitMs);
    current = totpAt(secret, clock(), { period });
  }
  return current;
}

// Extract the vv_session cookie cleanly even when Cloudflare injects additional
// Set-Cookie headers (e.g. __cf_bm) ahead of the session cookie.
export function extractSessionCookie(headers) {
  const list = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie().filter(Boolean)
    : [];
  const raw = !list.length ? String(headers?.get?.('set-cookie') || '') : '';
  let header = list.find(line => /^\s*vv_session=/.test(line)) || '';
  if (!header && raw) {
    const match = /(?:^|,\s*)(vv_session=[^,]*)/.exec(raw);
    header = match ? match[1].trim() : '';
  }
  const cookie = header ? header.split(';')[0].trim() : '';
  return { cookie, header };
}
