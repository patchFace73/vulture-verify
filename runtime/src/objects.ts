import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, open, rename, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
const magic = Buffer.from('VVO1');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe data directory');
}
interface StoredHeader { key: string; httpMetadata?: { contentType?: string }; size: number; sha256: string }
async function readHeader(path: string): Promise<StoredHeader | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 8 || stat.size > 33 * 1024 * 1024) throw new Error('Unsafe object');
    handle = await open(path, 'r');
    const prefix = Buffer.alloc(8);
    const { bytesRead } = await handle.read(prefix, 0, 8, 0);
    if (bytesRead < 8 || magic.some((byte: number, i: number) => prefix[i] !== byte)) throw new Error('Corrupt object');
    const length = prefix.readUInt32BE(4);
    if (length > 65536 || length + 8 > stat.size) throw new Error('Corrupt object');
    const metaBuf = Buffer.alloc(length);
    const metaRead = await handle.read(metaBuf, 0, length, 8);
    if (metaRead.bytesRead < length) throw new Error('Corrupt object');
    return JSON.parse(metaBuf.toString('utf8')) as StoredHeader;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}
type IndexEntry = { key: string; size: number; httpMetadata: { contentType?: string } };
export class FileBucket {
  private index?: Map<string, IndexEntry>;
  private indexPromise?: Promise<Map<string, IndexEntry>>;
  private pendingMutations?: Map<string, IndexEntry | null>;
  constructor(readonly directory: string) {}
  path(key: string) { return join(this.directory, createHash('sha256').update(key).digest('hex') + '.vvo'); }
  async init() {
    await privateDirectory(this.directory);
    // Clean up orphaned .tmp-* files left behind by a crash or SIGKILL under the exclusive dataLock.
    for (const name of await readdir(this.directory)) {
      if (name.startsWith('.tmp-')) await unlink(join(this.directory, name)).catch(() => {});
    }
  }
  async put(key: string, data: Uint8Array, options?: { httpMetadata?: { contentType?: string } }) {
    if (!key || key.length > 4096 || data.byteLength > 32 * 1024 * 1024) throw new Error('Invalid object');
    const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const metadata = Buffer.from(JSON.stringify({ key, httpMetadata: options?.httpMetadata || {}, size: view.length, sha256: createHash('sha256').update(view).digest('hex') }));
    const header = Buffer.alloc(8); magic.copy(header); header.writeUInt32BE(metadata.length, 4);
    const path = this.path(key), temp = join(this.directory, `.tmp-${randomUUID()}`), file = await open(temp, 'wx', 0o600);
    try {
      // Vectored write avoids allocating a full Buffer.concat copy of large mail.
      let buffers: Uint8Array[] = [header, metadata, view];
      while (buffers.length) {
        const { bytesWritten } = await file.writev(buffers);
        let remaining = bytesWritten;
        while (buffers.length && remaining >= buffers[0].byteLength) {
          remaining -= buffers[0].byteLength;
          buffers.shift();
        }
        if (buffers.length && remaining > 0) buffers[0] = buffers[0].subarray(remaining);
      }
      await file.sync(); await file.close();
      await rename(temp, path);
    } catch (error) { await file.close().catch(() => {}); await unlink(temp).catch(() => {}); throw error; }
    // Update the in-memory index right after rename (before async dir fsync) so
    // a concurrent delete() during sync() cannot be overwritten by a stale set().
    const entry: IndexEntry = { key, size: view.length, httpMetadata: options?.httpMetadata || {} };
    if (this.index) this.index.set(key, entry);
    else if (this.pendingMutations) this.pendingMutations.set(key, entry);
    await this.sync();
    return entry;
  }
  async head(key: string) {
    const metadata = await readHeader(this.path(key));
    if (!metadata) return null;
    if (metadata.key !== key) throw new Error('Corrupt object');
    return { key: metadata.key, size: metadata.size, httpMetadata: metadata.httpMetadata || {} };
  }
  private ensureIndex(): Promise<Map<string, IndexEntry>> {
    if (this.index) return Promise.resolve(this.index);
    if (this.indexPromise) return this.indexPromise;
    const mutations = new Map<string, IndexEntry | null>();
    this.pendingMutations = mutations;
    this.indexPromise = (async () => {
      const map = new Map<string, IndexEntry>();
      const names = (await readdir(this.directory)).filter(name => /^[a-f0-9]{64}\.vvo$/.test(name)).sort();
      for (const name of names) {
        const metadata = await readHeader(join(this.directory, name));
        if (!metadata) continue;
        map.set(metadata.key, { key: metadata.key, size: metadata.size, httpMetadata: metadata.httpMetadata || {} });
      }
      // Replay concurrent puts/deletes recorded while the directory scan was in flight.
      for (const [k, v] of mutations) {
        if (v === null) map.delete(k);
        else map.set(k, v);
      }
      this.index = map;
      this.pendingMutations = undefined;
      return map;
    })().finally(() => {
      this.pendingMutations = undefined;
      this.indexPromise = undefined;
    });
    return this.indexPromise;
  }
  async list(options?: { prefix?: string; cursor?: string; limit?: number }) {
    const prefix = options?.prefix ?? '';
    const limit = Math.max(1, Math.min(1000, options?.limit ?? 1000));
    const map = await this.ensureIndex();
    const matched = [...map.values()].filter(item => !prefix || item.key.startsWith(prefix));
    matched.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const start = options?.cursor ? matched.findIndex(item => item.key > options.cursor!) : 0;
    const slice = start === -1 ? [] : matched.slice(start, start + limit);
    const truncated = start !== -1 && start + limit < matched.length;
    return { objects: slice, truncated, cursor: truncated ? slice.at(-1)?.key : undefined };
  }
  async get(key: string) {
    let file: Buffer;
    try { const stat = await lstat(this.path(key)); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 33 * 1024 * 1024) throw new Error('Unsafe object'); file = await readFile(this.path(key)); }
    catch (error) { if (missing(error)) return null; throw error; }
    if (file.length < 8 || magic.some((byte: number, i: number) => file[i] !== byte)) throw new Error('Corrupt object');
    const length = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(4);
    if (length > 65536 || length + 8 > file.length) throw new Error('Corrupt object');
    const metadata = JSON.parse(new TextDecoder().decode(file.subarray(8, 8 + length))), bytes = file.subarray(8 + length);
    if (metadata.key !== key || metadata.size !== bytes.length || metadata.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw new Error('Corrupt object');
    return { key, size: bytes.length, httpMetadata: metadata.httpMetadata,
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      text: async () => new TextDecoder().decode(bytes), json: async <T>() => JSON.parse(new TextDecoder().decode(bytes)) as T,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      try { await unlink(this.path(key)); } catch (error) { if (!missing(error)) throw error; }
      if (this.index) this.index.delete(key);
      else if (this.pendingMutations) this.pendingMutations.set(key, null);
    }
    await this.sync();
  }
  async sync() { const directory = await open(this.directory, 'r'); try { await directory.sync(); } finally { await directory.close(); } }
}
