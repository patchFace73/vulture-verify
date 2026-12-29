import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { publicAddress, type UrlTransport } from '../../worker/src/sources/url-http';
import { AppError, assert } from '../../worker/src/errors';
import { withinDeadline } from '../../worker/src/sources/http';
export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
export async function pinnedAddresses(host: string, deadline: number, resolver: Resolver = host => lookup(host, { all: true, verbatim: true })) {
  host = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  let addresses: { address: string; family: number }[];
  try { addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await withinDeadline(resolver(host), deadline); }
  catch (error) { if (error instanceof AppError) throw error; throw new AppError('url_dns_failed', 'URL 域名解析失败', 502); }
  assert(addresses.length > 0, 'url_dns_failed', 'URL 没有可用公网地址', 502);
  assert(addresses.every(item => publicAddress(item.address) && isIP(item.address) === item.family), 'url_private_target', 'URL 解析到内网或保留地址');
  return addresses;
}
function connectPinned(url: URL, target: { address: string; family: number }, headers: Headers, signal: AbortSignal, connectDeadline: number, fullDeadline = connectDeadline): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let timeoutError: AppError | null = null;
    let bodyTimer: ReturnType<typeof setTimeout> | null = null;
    let connected = false;
    const abortForTimeout = () => {
      timeoutError = new AppError('upstream_timeout', '上游请求超时', 504);
      request.destroy(timeoutError);
    };
    const connectTimer = setTimeout(abortForTimeout, Math.max(1, connectDeadline - Date.now()));
    const clearTimers = () => {
      clearTimeout(connectTimer);
      if (bodyTimer) { clearTimeout(bodyTimer); bodyTimer = null; }
    };
    const promoteToFullDeadline = () => {
      if (connected) return;
      connected = true;
      clearTimeout(connectTimer);
      // Once TCP/TLS connects, give waiting for headers AND reading body the
      // full wall-clock deadline so dual-stack hosts do not abort slow valid GETs.
      if (!bodyTimer) bodyTimer = setTimeout(abortForTimeout, Math.max(1, fullDeadline - Date.now()));
    };
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'GET', headers: Object.fromEntries(headers), agent: false, signal,
      // Do not consult DNS a second time. Preserve URL hostname for Host/SNI.
      family: target.family,
      lookup: (_host, _options, callback) => callback(null, target.address, target.family)
    }, response => {
      promoteToFullDeadline();
      const responseHeaders = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2) responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
      const status = response.statusCode || 502;
      // Never attach zlib decoders to bodiless/redirect/error responses: a 304/204
      // carrying Content-Encoding: gzip has 0 bytes and raises an unhandled Z_BUF_ERROR
      // that crashes the Node process, and agent: false closes error sockets directly.
      if (status < 200 || status >= 300 || status === 204 || status === 205) {
        clearTimers();
        response.destroy();
        resolve(new Response(null, { status, headers: responseHeaders }));
        return;
      }
      const encodings = (responseHeaders.get('content-encoding') || '')
        .split(',')
        .map(part => part.trim().toLowerCase())
        .filter(part => part && part !== 'identity');
      if (encodings.length > 1) {
        clearTimers();
        response.destroy();
        reject(new AppError('upstream_encoding', 'URL 响应编码不支持', 502));
        return;
      }
      const encoding = encodings[0];
      let body: Readable = response;
      if (encoding) {
        const decoder = (encoding === 'gzip' || encoding === 'x-gzip') ? createGunzip() : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : null;
        if (!decoder) { clearTimers(); response.destroy(); reject(new AppError('upstream_encoding', 'URL 响应编码不支持', 502)); return; }
        response.once('error', error => decoder.destroy(timeoutError ?? error));
        decoder.once('close', () => { if (!response.complete) response.destroy(); });
        body = response.pipe(decoder);
        responseHeaders.delete('content-encoding');
        responseHeaders.delete('content-length');
      }
      // Backpressure-aware ReadableStream with settled guard so late zlib
      // events after cancel() can never throw an uncaught controller error.
      let settled = false;
      let onData: ((chunk: Buffer | Uint8Array | string) => void) | null = null;
      let onEnd: (() => void) | null = null;
      let onError: ((err: Error) => void) | null = null;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (onData) body.off('data', onData);
        if (onEnd) body.off('end', onEnd);
        if (onError) body.off('error', onError);
      };
      const webStream = new ReadableStream<Uint8Array>({
        start(controller) {
          onData = chunk => {
            if (settled) return;
            const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            controller.enqueue(bytes);
            if (!settled && (controller.desiredSize ?? 1) <= 0) body.pause();
          };
          onEnd = () => {
            if (settled) return;
            cleanup();
            controller.close();
          };
          onError = err => {
            if (settled) return;
            cleanup();
            controller.error(timeoutError ?? err);
          };
          body.on('data', onData);
          body.once('end', onEnd);
          body.once('error', onError);
        },
        pull() {
          if (!settled) body.resume();
        },
        cancel() {
          cleanup();
          body.destroy();
          response.destroy();
        }
      });
      resolve(new Response(webStream, { status, headers: responseHeaders }));
    });
    const event = url.protocol === 'https:' ? 'secureConnect' : 'connect';
    request.once('socket', socket => {
      const connecting = socket.connecting || ('secureConnecting' in socket && Boolean((socket as { secureConnecting?: boolean }).secureConnecting));
      if (!connecting) promoteToFullDeadline();
      else socket.once(event, promoteToFullDeadline);
    });
    request.once('close', clearTimers);
    request.once('error', err => { clearTimers(); reject(timeoutError ?? err); });
    request.end();
  });
}
export async function fetchPinned(
  url: URL,
  headers: Headers,
  signal: AbortSignal,
  deadline: number,
  addresses: { address: string; family: number }[],
  connector = connectPinned
): Promise<Response> {
  let lastError: unknown;
  // Fall back across verified public addresses (e.g., IPv6 black-hole in an
  // IPv4-only Docker container -> try verified IPv4) using per-address budgets.
  for (let i = 0; i < addresses.length; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new AppError('upstream_timeout', '上游请求超时', 504);
    const attemptDeadline = i < addresses.length - 1
      ? Math.min(deadline, Date.now() + Math.max(1500, Math.floor(remaining / (addresses.length - i))))
      : deadline;
    try { return await connector(url, addresses[i], headers, signal, attemptDeadline, deadline); }
    catch (error) {
      if (error instanceof AppError && error.code === 'upstream_timeout' && i < addresses.length - 1 && Date.now() < deadline && !signal.aborted) {
        lastError = error;
        continue;
      }
      if (error instanceof AppError) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof AppError ? lastError : new AppError('upstream_network', 'URL 上游连接失败', 502);
}
export const nodeUrlTransport: UrlTransport = async (url, headers, signal, deadline) => {
  const addresses = await pinnedAddresses(url.hostname, deadline);
  return fetchPinned(url, headers, signal, deadline, addresses);
};
