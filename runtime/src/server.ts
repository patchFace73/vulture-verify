import http, { type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { app } from '../../worker/src/worker';
import { cleanup } from '../../worker/src/mail/cleanup';
import { installUrlTransport, normalizeIp } from '../../worker/src/sources/url-http';
import { AppError } from '../../worker/src/errors';
import { schemaStatus } from '../../worker/src/schema';
import { log } from '../../worker/src/log';
import { loadRuntime, secretFile } from './config';
import { staticAssets } from './assets';
import { nodeUrlTransport } from './url-transport';
import { ingest } from './ingest';

// Walk X-Forwarded-For right-to-left, stripping known trusted proxies so
// multi-hop setups (CDN -> reverse proxy -> Node) pick the true edge client IP
// without letting a client spoof or poison the leftmost entries.
export function clientIp(remote: string, forwarded: string | undefined, trusted: Set<string>) {
  const normRemote = normalizeIp(remote) || remote.replace(/^::ffff:/i, '');
  if (!trusted.has(normRemote) || !forwarded) return normRemote;
  const parts = forwarded.split(',');
  let lastTrusted = normRemote;
  for (let i = parts.length - 1; i >= 0; i--) {
    const ip = normalizeIp(parts[i]);
    if (!ip) return lastTrusted;
    if (!trusted.has(ip)) return ip;
    lastTrusted = ip;
  }
  return lastTrusted;
}

function responseHeadersForNode(response: Response): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of response.headers.entries()) {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie') continue;
    out[lower] = value;
  }
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  if (cookies.length) out['set-cookie'] = cookies;
  if (!out['cache-control']) out['cache-control'] = 'no-store';
  out['x-content-type-options'] = 'nosniff';
  out['referrer-policy'] = 'no-referrer';
  out['x-frame-options'] = 'DENY';
  return out;
}

async function start() {
  const state = await loadRuntime(), { env, database, bucket } = state;
  env.ASSETS = staticAssets(resolve(process.env.ASSETS_DIR || '../frontend/dist')) as unknown as Fetcher;
  installUrlTransport(nodeUrlTransport);
  const token = secretFile('INGEST_TOKEN_FILE', false);
  if (token && !/^[0-9a-f]{64,128}$/i.test(token)) throw new Error('Invalid ingest token');
  const rawTrusted = (process.env.TRUSTED_PROXIES || '').split(',').map(s => s.trim()).filter(Boolean);
  if (rawTrusted.some(ip => !isIP(ip.replace(/^\[|\]$/g, '')))) throw new Error('Invalid trusted proxy');
  const trusted = new Set(rawTrusted.map(ip => normalizeIp(ip)!));
  const port = Number(process.env.PORT || 3000), maxConcurrent = Number(process.env.MAX_CONCURRENT_REQUESTS || 64);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 1024) throw new Error('Invalid server limits');
  let inFlight = 0, lingering = 0, shuttingDown = false, maintenance: Promise<unknown> | undefined;
  const pending = new Set<Promise<void>>();
  const activeLingers = new Set<() => void>();
  const server = http.createServer({ maxHeaderSize: 32 * 1024, requestTimeout: 60000, headersTimeout: 15000 }, (incoming, outgoing) => {
    if (shuttingDown || inFlight >= maxConcurrent) { outgoing.writeHead(503, { 'Retry-After': '1', 'Connection': 'close' }); outgoing.end(() => incoming.destroy()); return; }
    inFlight++;
    const work = handle(incoming).finally(() => { inFlight--; pending.delete(work); }); pending.add(work);
    async function handle(input: IncomingMessage) {
      const controller = new AbortController();
      let timedOut = false;
      let timeoutReject: ((err: AppError) => void) | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => { timeoutReject = reject; });
      void timeoutPromise.catch(() => {});
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        timeoutReject?.(new AppError('request_timeout', '请求处理超时', 504));
      }, 65000);
      const clientGone = () => input.aborted || outgoing.destroyed || outgoing.writableEnded;
      input.once('aborted', () => controller.abort());
      outgoing.once('close', () => { if (!outgoing.writableFinished) controller.abort(); });
      let bodyFinished = false, forceClose = false;
      // Bounded RFC 9112 §9.6 lingering close: drain up to 64 KiB (or 1.5 s)
      // after an early response (e.g. 422/413) so WAN RTT does not lose it to
      // TCP RST, capped by `maxConcurrent` so slow clients cannot exhaust FDs.
      const lingerClose = () => {
        if (shuttingDown || lingering >= maxConcurrent || bodyFinished || input.complete || input.destroyed) {
          if (!input.destroyed) input.destroy();
          return;
        }
        lingering++;
        let discarded = 0, cleaned = false;
        const onData = (chunk: Buffer) => {
          discarded += chunk.length;
          if (discarded > 65536) cleanup();
        };
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          clearTimeout(lingerTimer);
          activeLingers.delete(cleanup);
          lingering--;
          input.off('data', onData);
          input.off('end', cleanup);
          input.off('close', cleanup);
          input.off('error', cleanup);
          if (!input.destroyed) input.destroy();
        };
        activeLingers.add(cleanup);
        const lingerTimer = setTimeout(cleanup, 1500);
        lingerTimer.unref?.();
        input.on('data', onData);
        input.once('end', cleanup);
        input.once('close', cleanup);
        input.once('error', cleanup);
        input.resume();
      };
      const flushEnd = (payload?: string, signal?: AbortSignal) => new Promise<void>(resolve => {
        let done = false;
        const onAbort = () => { outgoing.destroy(); finish(); };
        const writeTimer = setTimeout(() => { outgoing.destroy(); finish(); }, 5000);
        writeTimer.unref?.();
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(writeTimer);
          signal?.removeEventListener('abort', onAbort);
          outgoing.off('close', finish);
          outgoing.off('error', finish);
          resolve();
        };
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        outgoing.once('close', finish);
        outgoing.once('error', finish);
        if (payload !== undefined) outgoing.end(payload, finish);
        else outgoing.end(finish);
      });
      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(input.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        headers.set('CF-Connecting-IP', clientIp(input.socket.remoteAddress || '', headers.get('x-forwarded-for') || undefined, trusted));
        headers.delete('x-forwarded-for'); headers.delete('forwarded');
        const path = input.url || '/'; if (!path.startsWith('/') || path.startsWith('//')) throw new AppError('invalid_path', '请求路径无效');
        const url = new URL(env.APP_ORIGIN + path), delivery = url.pathname === '/internal/ingest';
        const max = delivery ? 25 * 1024 * 1024 : 6 * 1024 * 1024;
        const length = Number(headers.get('content-length') || 0); if (!Number.isFinite(length) || length > max) throw new AppError('body_too_large', '请求体过大', 413);
        const hasBody = !['GET', 'HEAD'].includes(input.method || 'GET');
        const carriesBody = length > 0 || headers.has('transfer-encoding');
        const mayHaveBody = carriesBody;
        if (!hasBody && carriesBody) forceClose = true;
        let size = 0;
        let iterator: AsyncIterator<Buffer> | null = null;
        const body = hasBody ? new ReadableStream<Uint8Array>({
          async pull(stream) {
            try {
              if (!iterator) {
                iterator = input[Symbol.asyncIterator]();
              }
              if (controller.signal.aborted) { stream.error(new Error('Cancelled')); return; }
              const next = await iterator.next();
              if (next.done) { bodyFinished = true; stream.close(); return; }
              const chunk = next.value as Uint8Array;
              size += chunk.length;
              if (size > max) {
                // Pause instead of destroying the socket immediately so the
                // HTTP 413 JSON response can be flushed before closing.
                forceClose = true;
                input.pause();
                stream.error(new AppError('body_too_large', '请求体过大', 413));
                return;
              }
              stream.enqueue(chunk);
            } catch (error) { stream.error(error); }
          },
          cancel() { forceClose = true; input.pause(); }
        }) : undefined;
        const request = new Request(url, { method: input.method, headers, signal: controller.signal, ...(body ? { body, duplex: 'half' } : {}) } as RequestInit);
        let response: Response;
        const inMaintenance = env.MAINTENANCE_MODE === 'true';
        if (url.pathname === '/health') {
          if (!['GET', 'HEAD'].includes(input.method || 'GET')) throw new AppError('method_not_allowed', '仅接受 GET 或 HEAD', 405);
          if (inMaintenance) {
            response = Response.json({ status: 'maintenance', service: 'v-verify', runtime: 'node' });
          } else {
            database.handle.prepare('SELECT 1').get(); await access(bucket.directory, constants.R_OK | constants.W_OK);
            const schema = await schemaStatus(env);
            response = schema.ok ? Response.json({ status: 'ok', service: 'v-verify', runtime: 'node' })
              : Response.json({ status: 'schema_behind', service: 'v-verify', runtime: 'node', required: schema.required, applied: schema.applied }, { status: 503 });
          }
        } else if (delivery) {
          if (inMaintenance) {
            response = Response.json({ status: 'error', error: { code: 'maintenance', message: '服务正在维护，请稍后重试' }, server_time: new Date().toISOString() }, { status: 503, headers: { 'Retry-After': '60' } });
          } else {
            if (input.method !== 'POST') throw new AppError('method_not_allowed', '仅接受 POST', 405);
            const workPromise = ingest(request, env, token);
            void workPromise.then(r => { if (timedOut) void r.body?.cancel().catch(() => {}); }, () => {});
            response = await Promise.race([workPromise, timeoutPromise]);
          }
        } else {
          const workPromise = Promise.resolve(app.fetch(request, env));
          void workPromise.then(r => { if (timedOut) void r.body?.cancel().catch(() => {}); }, () => {});
          response = await Promise.race([workPromise, timeoutPromise]);
        }
        if (clientGone()) {
          void response.body?.cancel().catch(() => {});
          if (forceClose) lingerClose();
          return;
        }
        if (timedOut) {
          void response.body?.cancel().catch(() => {});
          outgoing.writeHead(504, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'x-frame-options': 'DENY',
            'connection': 'close'
          });
          await flushEnd(JSON.stringify({ status: 'error', error: { code: 'request_timeout', message: '请求处理超时' }, server_time: new Date().toISOString() }));
          lingerClose();
          return;
        }
        const outHeaders = responseHeadersForNode(response);
        if (forceClose || (mayHaveBody && (!bodyFinished || !input.complete))) {
          forceClose = true;
          outHeaders.connection = 'close';
        }
        outgoing.writeHead(response.status, outHeaders);
        if (!response.body || input.method === 'HEAD') {
          void response.body?.cancel().catch(() => {});
          await flushEnd(undefined, controller.signal);
          if (forceClose) lingerClose();
          return;
        }
        await pipeline(Readable.fromWeb(response.body as never), outgoing, { signal: controller.signal });
        if (forceClose) lingerClose();
      } catch (error) {
        if (!outgoing.headersSent && !clientGone()) {
          const appErr = timedOut
            ? new AppError('request_timeout', '请求处理超时', 504)
            : error instanceof AppError ? error
              : error instanceof Error && error.cause instanceof AppError ? error.cause : null;
          const headers: OutgoingHttpHeaders = {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'x-frame-options': 'DENY',
            'connection': 'close'
          };
          if (appErr?.status === 429) headers['retry-after'] = String(appErr.retryAfter ?? 60);
          outgoing.writeHead(appErr ? appErr.status : 500, headers);
          await flushEnd(JSON.stringify({ status: 'error', error: { code: appErr ? appErr.code : 'internal_error', message: appErr ? appErr.message : '请求失败' }, server_time: new Date().toISOString() }));
          lingerClose();
        } else {
          outgoing.destroy();
          if (forceClose) lingerClose();
        }
      } finally { clearTimeout(timer); }
    }
  });
  server.keepAliveTimeout = 5000; server.maxRequestsPerSocket = 100;
  const cron = setInterval(() => {
    if (maintenance || shuttingDown) return;
    if (env.MAINTENANCE_MODE === 'true') { log('cleanup', { outcome: 'skipped', reason: 'maintenance' }); return; }
    maintenance = (async () => {
      const schema = await schemaStatus(env);
      if (!schema.ok) { log('cleanup', { outcome: 'skipped', reason: 'schema_behind', required: schema.required, applied: schema.applied }); return; }
      log('cleanup', { outcome: 'done', ...await cleanup(env) });
    })().catch(() => { log('cleanup', { outcome: 'error' }); }).finally(() => { maintenance = undefined; });
  }, 3600000); cron.unref();
  async function stop() {
    if (shuttingDown) return; shuttingDown = true; clearInterval(cron);
    server.close();
    for (const cleanup of [...activeLingers]) cleanup();
    const force = setTimeout(() => { server.closeAllConnections(); }, 70000); force.unref();
    await Promise.allSettled([...pending, ...(maintenance ? [maintenance] : [])]);
    clearTimeout(force); server.closeAllConnections(); state.close(); console.log('Stopped');
  }
  process.once('SIGTERM', () => { void stop(); }); process.once('SIGINT', () => { void stop(); });
  server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`V Verify listening on port ${port}`));
}
start().catch(error => {
  const detail = error instanceof Error ? error.message.slice(0, 120) : 'unknown error';
  console.error(`Runtime startup failed (${detail}); check configuration and data lock`);
  process.exitCode = 1;
});
