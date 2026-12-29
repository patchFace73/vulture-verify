import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const PLAIN_MAGIC = Buffer.from('VVBK1\0');
const SEALED_MAGIC = Buffer.from('VVBKE2\0');
const safeName = name => typeof name === 'string' && /^[a-zA-Z0-9._/-]+$/.test(name) && !name.startsWith('/') && !name.split('/').some(part => part === '..' || part === '.' || part === '');
async function writeAll(handle, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    if (bytesWritten <= 0) throw new Error('archive write failed');
    offset += bytesWritten;
  }
}
async function readExactly(handle, length, position) {
  const buffer = Buffer.alloc(length); let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) throw new Error('truncated archive');
    offset += bytesRead;
  }
  return buffer;
}

export function packEntries(entries) {
  const names = Object.keys(entries).sort();
  const chunks = [PLAIN_MAGIC, Buffer.from(String(names.length).padStart(8, '0'))];
  for (const name of names) {
    const n = Buffer.from(name), data = Buffer.from(entries[name]);
    if (n.length > 65535 || !safeName(name)) throw new Error('unsafe backup path');
    const header = Buffer.alloc(10); header.writeUInt16BE(n.length); header.writeBigUInt64BE(BigInt(data.length), 2);
    chunks.push(header, n, data);
  }
  return Buffer.concat(chunks);
}

export function unpackEntries(plain) {
  let offset = 0;
  if (!plain.subarray(0, PLAIN_MAGIC.length).equals(PLAIN_MAGIC)) throw new Error('invalid archive header');
  offset += PLAIN_MAGIC.length;
  const count = Number(plain.toString('ascii', offset, offset + 8)); offset += 8;
  if (!Number.isSafeInteger(count) || count > 1_000_000) throw new Error('invalid archive entry count');
  const entries = Object.create(null);
  for (let i = 0; i < count; i++) {
    if (offset + 10 > plain.length) throw new Error('truncated archive');
    const nameLength = plain.readUInt16BE(offset), dataLength = plain.readBigUInt64BE(offset + 2); offset += 10;
    if (dataLength > BigInt(Number.MAX_SAFE_INTEGER) || offset + nameLength + Number(dataLength) > plain.length) throw new Error('truncated archive entry');
    const name = plain.toString('utf8', offset, offset + nameLength); offset += nameLength;
    if (!safeName(name) || Object.hasOwn(entries, name)) throw new Error('unsafe archive entry');
    entries[name] = plain.subarray(offset, offset + Number(dataLength)); offset += Number(dataLength);
  }
  if (offset !== plain.length) throw new Error('trailing archive data');
  return entries;
}

export function sealArchive(plain, key) {
  if (key.length !== 32) throw new Error('backup key must contain 32 bytes');
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([SEALED_MAGIC, iv, ciphertext, cipher.getAuthTag()]);
}

export function openArchive(sealed, key) {
  if (key.length !== 32 || !sealed.subarray(0, SEALED_MAGIC.length).equals(SEALED_MAGIC) || sealed.length < SEALED_MAGIC.length + 28) throw new Error('invalid encrypted backup');
  const offset = SEALED_MAGIC.length, decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(offset, offset + 12));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(offset + 12, sealed.length - 16)), decipher.final()]);
}

// File-backed variant uses bounded buffers for large R2 stores. The entire
// plaintext is authenticated before the extractor is allowed to inspect it.
export async function sealFiles(files, destination, key) {
  if (key.length !== 32 || files.length > 1_000_000) throw new Error('invalid backup inputs');
  const names = files.map(file => file.name);
  if (new Set(names).size !== names.length || names.some(name => !safeName(name))) throw new Error('unsafe backup path');
  const handle = await open(destination, 'wx', 0o600), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  try {
    await writeAll(handle, Buffer.concat([SEALED_MAGIC, iv]));
    const encrypted = async part => { const bytes = cipher.update(part); if (bytes.length) await writeAll(handle, bytes); };
    await encrypted(Buffer.concat([PLAIN_MAGIC, Buffer.from(String(files.length).padStart(8, '0'))]));
    for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
      const info = await lstat(file.path);
      if (!info.isFile() || info.isSymbolicLink() || !Number.isSafeInteger(info.size) || info.size < 0) throw new Error('unsafe backup file');
      const name = Buffer.from(file.name);
      if (name.length > 65535) throw new Error('backup path too long');
      const header = Buffer.alloc(10); header.writeUInt16BE(name.length); header.writeBigUInt64BE(BigInt(info.size), 2);
      await encrypted(header); await encrypted(name);
      for await (const chunk of createReadStream(file.path)) await encrypted(chunk);
    }
    await writeAll(handle, cipher.final());
    await writeAll(handle, cipher.getAuthTag());
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(destination, { force: true }).catch(() => {});
    throw error;
  } finally { await handle.close().catch(() => {}); }
}

export async function unsealToFile(source, destination, key) {
  if (key.length !== 32) throw new Error('invalid backup key');
  const input = await open(source, 'r'); let output;
  try {
    const info = await input.stat();
    if (info.size < SEALED_MAGIC.length + 12 + 16 + PLAIN_MAGIC.length + 8) throw new Error('truncated backup');
    const head = await readExactly(input, SEALED_MAGIC.length + 12, 0);
    const tag = await readExactly(input, 16, info.size - 16);
    if (!head.subarray(0, SEALED_MAGIC.length).equals(SEALED_MAGIC)) throw new Error('invalid encrypted backup');
    const decipher = createDecipheriv('aes-256-gcm', key, head.subarray(SEALED_MAGIC.length));
    decipher.setAuthTag(tag);
    output = await open(destination, 'wx', 0o600);
    for await (const chunk of createReadStream(source, { start: head.length, end: info.size - tag.length - 1 })) {
      const bytes = decipher.update(chunk); if (bytes.length) await writeAll(output, bytes);
    }
    await writeAll(output, decipher.final());
    await output.sync();
  } catch (error) { if (output) { await output.close(); await rm(destination, { force: true }); } throw error; }
  finally { await input.close(); await output?.close(); }
}

export async function extractPlainFile(source, destination) {
  await mkdir(destination, { mode: 0o700 });
  const input = await open(source, 'r'), info = await input.stat();
  let offset = 0;
  async function take(length) {
    if (offset + length > info.size) throw new Error('truncated archive');
    const buffer = await readExactly(input, length, offset); offset += length; return buffer;
  }
  try {
    if (!(await take(PLAIN_MAGIC.length)).equals(PLAIN_MAGIC)) throw new Error('invalid archive header');
    const count = Number((await take(8)).toString('ascii'));
    if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000) throw new Error('invalid archive count');
    const seen = new Set();
    for (let i = 0; i < count; i++) {
      const header = await take(10), length = Number(header.readBigUInt64BE(2)), nameLength = header.readUInt16BE(0);
      if (!Number.isSafeInteger(length) || offset + nameLength + length > info.size) throw new Error('invalid archive length');
      const name = (await take(nameLength)).toString('utf8');
      if (!safeName(name) || seen.has(name)) throw new Error('unsafe archive entry');
      seen.add(name);
      const path = join(destination, name); await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const output = await open(path, 'wx', 0o600);
      try {
        let remaining = length;
        while (remaining > 0) {
          const size = Math.min(65536, remaining), buffer = await take(size);
          await writeAll(output, buffer); remaining -= size;
        }
        await output.sync();
      } finally { await output.close(); }
    }
    if (offset !== info.size) throw new Error('trailing archive data');
    return seen;
  } finally { await input.close(); }
}
