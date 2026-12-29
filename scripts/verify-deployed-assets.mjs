import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
const { origin } = JSON.parse(await readFile('artifacts/private/cloudflare-bootstrap.json', 'utf8'));
const distRoot = 'frontend/dist';
const localIndex = await readFile(join(distRoot, 'index.html'));
// Recursively discover every built static file (including async route/dialog
// chunks, /theme-init.js, /favicon.svg, fonts and vendor icons).
async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}
const allFiles = (await walk(distRoot)).sort();
const paths = ['/', ...allFiles
  .map(file => '/' + relative(distRoot, file).split(sep).join('/'))
  .filter(path => path !== '/index.html')];
const hash = b => createHash('sha256').update(b).digest('hex');
// Zones with Cloudflare bot protection ("JavaScript detections") inject one
// inline <script> loading /cdn-cgi/challenge-platform/... into HTML at the edge.
// Remove exactly that block (and only if it is that block) before comparing.
const CF_JSD = /<script>\(function\(\)\{function c\(\)\{[\s\S]*?\/cdn-cgi\/challenge-platform\/scripts\/jsd\/main\.js[\s\S]*?<\/script>/;
const withoutEdgeInjection = body => { const text = body.toString('utf8'), match = text.match(CF_JSD); return { body: match ? Buffer.from(text.replace(match[0], '')) : body, injected: Boolean(match) }; };
const checks = new Array(paths.length);
let cursor = 0;
async function worker() {
  while (cursor < paths.length) {
    const idx = cursor++;
    const path = paths[idx];
    const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    const raw = Buffer.from(await response.arrayBuffer());
    const { body: remote, injected } = path === '/' ? withoutEdgeInjection(raw) : { body: raw, injected: false };
    const expected = path === '/' ? localIndex : await readFile(join(distRoot, path.slice(1)));
    checks[idx] = { path, http: response.status, bytes: raw.length, sha256: hash(remote), ...(injected ? { cloudflare_jsd_removed: true } : {}), passed: response.status === 200 && hash(remote) === hash(expected) };
  }
}
await Promise.all(Array.from({ length: Math.min(8, paths.length) }, worker));
const evidence = { at: new Date().toISOString(), origin, total: checks.length, checks, passed: checks.length > 1 && checks.every(x => x.passed) };
await writeFile('artifacts/tests/a17-egress-deployed-assets.json', JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify({ at: evidence.at, origin, total: evidence.total, passed: evidence.passed, failed: checks.filter(x => !x.passed) }, null, 2));
if (!evidence.passed) process.exitCode = 1;
