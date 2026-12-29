import ipaddr from 'ipaddr.js';
import { AppError, assert } from '../errors';
import { boundedJson, readBounded, withinDeadline } from './http';

export interface UrlFetchConfig { url: string; headers: Record<string, string>; allow_http: boolean; timeout_ms: number; max_bytes: number }
export function normalizeIp(ip: string): string | null {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  try { return ipaddr.process(cleaned).toString(); } catch { return null; }
}
export function publicAddress(address: string) {
  try {
    const parsed = ipaddr.parse(address.replace(/^\[|\]$/g, ''));
    if (parsed.range() !== 'unicast') return false;
    if (parsed.kind() === 'ipv6') {
      const v6 = parsed as ipaddr.IPv6;
      if (v6.zoneId) return false;
      const parts = v6.parts;
      // Allow only IANA Global Unicast 2000::/3 (blocks ::/96 IPv4-compatible,
      // 64:ff9b:1::/48 local NAT64, fec0::/10 site-local, etc.).
      if ((parts[0] & 0xe000) !== 0x2000) return false;
      // Exclude RFC 9637 documentation 3fff::/20 and RFC 9602 SRv6 5f00::/16.
      if (parts[0] === 0x3fff && (parts[1] & 0xf000) === 0x0000) return false;
      if (parts[0] === 0x5f00) return false;
    }
    return true;
  } catch { return false; }
}
export function checkUrl(value: string, allowHttp = false) {
  let url: URL;
  try { url = new URL(value); } catch { throw new AppError('invalid_url', 'URL 格式无效'); }
  assert(url.protocol === 'https:' || allowHttp && url.protocol === 'http:', 'url_scheme_forbidden', '仅允许 HTTPS；HTTP 必须由所有者显式启用');
  assert(!url.port, 'url_port_forbidden', '仅允许协议默认端口');
  assert(value.length <= 8192, 'invalid_url', 'URL 过长');
  try { decodeURIComponent(url.username); decodeURIComponent(url.password); } catch { throw new AppError('invalid_url', 'URL 凭据编码无效'); }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (ipaddr.isValid(host)) assert(publicAddress(host), 'url_private_target', '不允许访问内网或保留地址');
  else assert(host.includes('.') && !/(?:^|\.)(?:localhost|local|internal|intranet|home|lan|test|invalid|example|onion)$/.test(host), 'url_private_target', '不允许访问本地或保留主机名');
  return url;
}
export function validateHeaders(value: unknown): Record<string, string> {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'invalid_headers', '请求头必须是 JSON 对象');
  const result: Record<string, string> = {};
  let length = 0;
  for (const [key, val] of Object.entries(value)) {
    assert(/^[!#$%&'*+.^_`|~a-zA-Z0-9-]+$/.test(key) && typeof val === 'string' && !/[\r\n\0]/.test(val), 'invalid_headers', '请求头格式无效');
    assert(!/^(?:host|connection|content-length|transfer-encoding|accept-encoding|upgrade|proxy-.*|cf-.*|x-forwarded-.*|forwarded)$/i.test(key), 'forbidden_header', '不允许覆盖传输或平台请求头');
    length += key.length + val.length;
    assert(length <= 16384, 'invalid_headers', '请求头总大小超过 16 KiB');
    result[key] = val;
  }
  return result;
}
const DNS_CACHE_TTL_MS = 30_000, DNS_CACHE_MAX = 256;
const dnsCache = new Map<string, number>();
export async function resolvePublic(hostname: string, deadline: number): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (ipaddr.isValid(host)) { assert(publicAddress(host), 'url_private_target', '不允许访问内网或保留地址'); return; }
  const cachedUntil = dnsCache.get(host);
  if (cachedUntil && cachedUntil > Date.now()) return;
  const dohTimeout = Math.min(4_000, Math.max(1, deadline - Date.now()));
  const responses = await Promise.all(['A', 'AAAA'].map(async type => {
    const query = new URL('https://cloudflare-dns.com/dns-query');
    query.searchParams.set('name', host); query.searchParams.set('type', type);
    let response: Response;
    try { response = await fetch(query.href, { headers: { Accept: 'application/dns-json' }, redirect: 'manual', signal: AbortSignal.timeout(dohTimeout) }); }
    catch { throw new AppError('url_dns_failed', 'URL 域名解析失败', 502); }
    assert(response.ok, 'url_dns_failed', 'URL 域名解析失败', 502);
    const data = await boundedJson<{ Status: number; Answer?: { type: number; data: string; TTL?: number }[] }>(response, 64 * 1024, Math.min(deadline, Date.now() + dohTimeout));
    assert(data.Status === 0, 'url_dns_failed', 'URL 域名解析失败', 502);
    const rawAnswers = data.Answer || [];
    const addresses = rawAnswers.filter(answer => answer.type === 1 || answer.type === 28);
    // Include CNAME and other Answer records when computing cache TTL so a TTL=0
    // CNAME cannot be cached for 30s behind a long-lived A/AAAA record.
    return { addresses, all: rawAnswers };
  }));
  const answers = responses.flatMap(r => r.addresses);
  const allRecords = responses.flatMap(r => r.all);
  const addresses = answers.map(answer => answer.data);
  assert(addresses.length > 0, 'url_dns_failed', 'URL 没有可用公网地址', 502);
  assert(addresses.every(publicAddress), 'url_private_target', 'URL 解析到内网或保留地址');
  const minTtl = allRecords.reduce((min, a) => {
    const ttl = typeof a.TTL === 'number' && Number.isFinite(a.TTL) ? a.TTL : 0;
    return Math.min(min, ttl);
  }, DNS_CACHE_TTL_MS / 1000);
  if (minTtl > 0) {
    if (dnsCache.size >= DNS_CACHE_MAX) dnsCache.clear();
    dnsCache.set(host, Date.now() + Math.min(DNS_CACHE_TTL_MS, Math.floor(minTtl * 1000)));
  } else {
    dnsCache.delete(host);
  }
}
export type UrlTransport = (url: URL, headers: Headers, signal: AbortSignal, deadline: number) => Promise<Response>;
let runtimeTransport: UrlTransport | undefined;
// Installed once by the standalone runtime before accepting requests.
export function installUrlTransport(transport: UrlTransport) { runtimeTransport = transport; }
export async function fetchUrl(config: UrlFetchConfig, deadline = Date.now() + config.timeout_ms) {
  deadline = Math.min(deadline, Date.now() + config.timeout_ms);
  let url = checkUrl(config.url, config.allow_http), headers = new Headers(validateHeaders(config.headers));
  if (url.username || url.password) {
    const raw = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    const bytes = new TextEncoder().encode(raw);
    headers.set('Authorization', `Basic ${btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''))}`);
    url.username = ''; url.password = '';
  }
  url.hash = '';
  for (let hops = 0; hops <= 3; hops++) {
    // Workers also enforce the actual connection boundary in the egress proxy.
    // Deploy with global_fetch_strictly_public to exclude same-zone origin bypass.
    // This preflight is stricter (rejects mixed public/private answers), not IP pinning.
    if (!runtimeTransport) await resolvePublic(url.hostname, deadline);
    const controller = new AbortController();
    let response: Response;
    try { response = await withinDeadline(runtimeTransport ? runtimeTransport(url, headers, controller.signal, deadline) : fetch(url.href, { headers, redirect: 'manual', signal: controller.signal }), deadline, () => controller.abort()); }
    catch (e) { if (e instanceof AppError) throw e; throw new AppError('upstream_network', 'URL 取件连接失败', 502); }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('Location');
      assert(location && hops < 3, 'url_redirect_limit', 'URL 重定向无效或超过三次', 502);
      let resolved: string;
      try { resolved = new URL(location, url).href; }
      catch { throw new AppError('url_redirect_limit', 'URL 重定向地址无效', 502); }
      const next = checkUrl(resolved, config.allow_http);
      assert(!(url.protocol === 'https:' && next.protocol === 'http:'), 'url_redirect_downgrade', '禁止 HTTPS 重定向到 HTTP');
      assert(!next.username && !next.password, 'url_redirect_credentials', '重定向地址不能携带用户凭据');
      if (next.origin !== url.origin) headers = new Headers();
      url = next; url.hash = '';
      continue;
    }
    const contentType = response.headers.get('Content-Type') || '';
    if (!response.ok) { void response.body?.cancel().catch(() => {}); return { status: response.status, contentType, bytes: new Uint8Array(), retryAfter: response.headers.get('Retry-After') }; }
    // Fetch exposes a decoded stream; count that, never trust Content-Length.
    let bytes: Uint8Array;
    try { bytes = await readBounded(response, config.max_bytes, deadline); }
    catch (e) { if (e instanceof AppError) throw e; throw new AppError('upstream_network', 'URL 正文读取失败', 502); }
    return { status: response.status, contentType, bytes, retryAfter: null };
  }
  throw new AppError('url_redirect_limit', 'URL 重定向次数过多', 502);
}
