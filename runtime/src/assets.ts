import { readFile, lstat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};
export function staticAssets(directory: string) {
  const root = resolve(directory);
  return { async fetch(request: Request) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
    let path: string; try { path = decodeURIComponent(new URL(request.url).pathname); } catch { return new Response('Bad path', { status: 400 }); }
    if (path.includes('\0') || path.includes('\\') || path.split('/').some(part => part.startsWith('.'))) return new Response('Not found', { status: 404 });
    const extension = /\.[a-z0-9]+$/i.exec(path)?.[0].toLowerCase();
    if (!extension) path = '/index.html';
    const target = resolve(root, '.' + path);
    if (!target.startsWith(root + sep)) return new Response('Not found', { status: 404 });
    try {
      const stat = await lstat(target); if (!stat.isFile() || stat.isSymbolicLink()) return new Response('Not found', { status: 404 });
      const cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store';
      return new Response(request.method === 'HEAD' ? null : await readFile(target), {
        headers: { 'Content-Type': mime[extension || '.html'] || 'application/octet-stream', 'Content-Length': String(stat.size), 'Cache-Control': cache }
      });
    } catch { return new Response('Not found', { status: 404 }); }
  } };
}
