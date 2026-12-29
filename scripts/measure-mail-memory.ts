// Peak memory of the full domain-mail path (postal-mime parse, extraction, D1 +
// object archive) for one synthetic message, run through the Node runtime
// adapters. One message per child process, so each peak is isolated:
//   pnpm --dir runtime exec node --import tsx ../scripts/measure-mail-memory.ts [--out file.json]
// (tsx lives in the runtime workspace; paths below are relative to the repo root.)
// Node RSS is not the workerd 128 MB isolate limit, but the copies made by our
// own code (raw buffer, decoded parts, encodings) are the same in both.
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..'), self = fileURLToPath(import.meta.url);
const MIB = 1024 * 1024;
const cases = [
  { name: 'body-5MiB', body: 5 * MIB, attachment: 0 }, { name: 'body-20MiB', body: 20 * MIB, attachment: 0 },
  { name: 'attachment-5MiB', body: 0, attachment: 5 * MIB }, { name: 'attachment-20MiB', body: 0, attachment: 20 * MIB }
];
function mime(bodyBytes: number, attachmentBytes: number) {
  const text = bodyBytes ? 'Synthetic retained body line for memory measurement.\r\n'.repeat(Math.ceil(bodyBytes / 54)).slice(0, bodyBytes) : 'Your verification code is 482913.';
  const parts = ['From: Sender <s@example.com>', 'To: m@example.test', 'Subject: memory', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '', '--b', 'Content-Type: text/plain; charset=utf-8', '', text];
  if (attachmentBytes) {
    const b64 = Buffer.alloc(attachmentBytes, 7).toString('base64').replace(/.{76}/g, '$&\r\n');
    parts.push('--b', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="blob.bin"', 'Content-Transfer-Encoding: base64', '', b64);
  }
  parts.push('--b--', '');
  return new TextEncoder().encode(parts.join('\r\n'));
}
async function child(name: string) {
  const c = cases.find(x => x.name === name);
  const { SqliteDatabase } = await import('../runtime/src/sqlite');
  const { FileBucket } = await import('../runtime/src/objects');
  const { receiveDomain } = await import('../worker/src/mail/domain');
  const root = await mkdtemp(join(tmpdir(), 'vv-mem-')); await mkdir(join(root, 'store'));
  const db = new SqliteDatabase(join(root, 'store', 'v.sqlite')); db.migrate(join(repo, 'db/migrations'));
  const bucket = new FileBucket(join(root, 'store', 'objects')); await bucket.init();
  const env = { DB: db, BUCKET: bucket, MASTER_KEY: '1'.repeat(64), APP_ORIGIN: 'https://x.test', DOMAINS: ['example.test'], CATCH_ALL: 'create' } as never;
  // Warm the module graph and SQLite so the baseline excludes one-time setup.
  await receiveDomain(env, 'warm@example.test', mime(0, 0), Date.now());
  const raw = c ? mime(c.body, c.attachment) : mime(0, 0);
  global.gc?.(); const baseline = process.memoryUsage().rss;
  const start = process.resourceUsage().maxRSS * 1024;
  const message = await receiveDomain(env, `m${Date.now()}@example.test`, raw, Date.now());
  const peak = process.resourceUsage().maxRSS * 1024;
  db.close(); await rm(root, { recursive: true, force: true });
  process.stdout.write(JSON.stringify({ name, raw_bytes: raw.length, baseline_rss: baseline, peak_rss: Math.max(peak, start), parse_status: message.parse_status }));
}
// Unconstrained RSS overstates the live set (V8 defers GC when memory is free),
// so the main figure is the smallest heap cap at which the message still
// archives: binary search over --max-old-space-size. ArrayBuffers are external
// to that cap and are reported separately via raw size.
const CAPS = [48, 64, 96, 128, 192, 256, 384, 512];
function run(name: string, cap?: number) {
  const flags = ['--expose-gc', ...(cap ? [`--max-old-space-size=${cap}`] : []), '--import', 'tsx', self, '--child', name];
  return spawnSync(process.execPath, flags, { encoding: 'utf8', maxBuffer: 1e6, timeout: 300_000 });
}
async function main() {
  const out = resolve(repo, process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'artifacts/tests/mail-memory.json');
  const results = [];
  for (const c of cases) {
    const free = run(c.name);
    if (free.status !== 0) throw new Error(`${c.name} failed: ${free.stderr.slice(-400)}`);
    const m = JSON.parse(free.stdout);
    let lo = 0, hi = CAPS.length - 1, min: number | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, ok = run(c.name, CAPS[mid]).status === 0;
      if (ok) { min = CAPS[mid]; hi = mid - 1; } else lo = mid + 1;
    }
    results.push({ name: c.name, raw_mib: +(m.raw_bytes / MIB).toFixed(1), min_heap_cap_mib: min ?? `>${CAPS.at(-1)}`, unconstrained_added_rss_mib: +((m.peak_rss - m.baseline_rss) / MIB).toFixed(1), parse_status: m.parse_status });
  }
  await writeFile(out, JSON.stringify({ at: new Date().toISOString(), node: process.version, caps_tried_mib: CAPS,
    note: 'min_heap_cap_mib = smallest --max-old-space-size that archives the message; the workerd isolate limit is 128 MB including ArrayBuffers (raw/attachment bytes)', results }, null, 2) + '\n');
  console.table(results);
}
if (process.argv.includes('--child')) await child(process.argv[process.argv.indexOf('--child') + 1]); else await main();
