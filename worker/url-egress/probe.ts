// Isolated, synthetic-only probe. Never bind production data or user credentials.
import { fetchUrl } from '../src/sources/url-http';
import { readBounded } from '../src/sources/http';
import { AppError } from '../src/errors';

const nativeFetch = globalThis.fetch.bind(globalThis);
const privateHosts = new Map([
  ['127.0.0.1.sslip.io', '127.0.0.1'],
  ['10.0.0.1.sslip.io', '10.0.0.1'],
  ['192.168.0.1.sslip.io', '192.168.0.1'],
  ['0--1.sslip.io', '::1'],
  ['fd00--1.sslip.io', 'fd00::1'],
]);
// Deliberately fake only the application preflight. The subsequent real fetch
// resolves the original hostname independently at Cloudflare's egress boundary.
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'cloudflare-dns.com' && privateHosts.has(url.searchParams.get('name') || '')) {
    return Promise.resolve(Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'A' ? [{ type: 1, data: '93.184.215.14' }] : [] }));
  }
  return nativeFetch(input, init);
}) as typeof fetch;

type Result = { name: string; passed: boolean; [key: string]: unknown };
async function raw(url: string) {
  try {
    const response = await nativeFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
    const bytes = await readBounded(response, 64 * 1024, Date.now() + 12000);
    const text = new TextDecoder().decode(bytes);
    const match = text.match(/(?:error code:|error|Error)\s*(\d{4})\b/);
    // Keep only known error phrases, never arbitrary upstream content, client
    // addresses, cookies or provider request IDs in the public diagnostic report.
    const markers = ['prohibited', 'restricted', 'access denied', 'dns resolution', 'resource limits', 'cpu time', 'memory limit', 'invalid url', 'direct ip', 'ipv6', 'error code: 1102'].filter(marker => text.toLowerCase().includes(marker));
    return { http: response.status, cf_error: match ? Number(match[1]) : null, body_bytes: bytes.byteLength, markers };
  } catch { return { http: null, cf_error: null }; }
}
async function application(url: string) {
  try {
    const r = await fetchUrl({ url, headers: {}, allow_http: true, timeout_ms: 15000, max_bytes: 64 * 1024 });
    return { http: r.status, error: null, bytes: r.bytes.byteLength };
  } catch (e) { return { http: null, error: e instanceof AppError ? e.code : 'unexpected', bytes: 0 }; }
}
export default { async fetch(request: Request, env: { PROBE_KEY?: string }) {
  const url = new URL(request.url);
  if (url.pathname === '/fixture') return new Response('Synthetic verification code: 654321', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
  if (url.pathname === '/fixture-redirect') return Response.redirect(`${url.origin}/fixture`, 302);
  if (!env.PROBE_KEY || request.headers.get('Authorization') !== `Bearer ${env.PROBE_KEY}` || !['/run', '/ipv6', '/auth-check'].includes(url.pathname) || request.method !== 'POST') return new Response('Not found', { status: 404 });
  if (url.pathname === '/auth-check') return new Response(null, { status: 204 });
  if (url.pathname === '/ipv6') {
    // Small independent invocations allow direct/public IPv6 controls without
    // aggregating a large matrix into one Worker CPU budget.
    const cases = [
      'http://[::1]/', 'https://[::1]/', 'http://[fd00::1]/',
      'http://0--1.sslip.io/', 'https://0--1.sslip.io/', 'http://fd00--1.sslip.io/',
      'https://ipv6.google.com/robots.txt', 'https://www.cloudflare.com/robots.txt',
      'http://[2606:4700:4700::1111]/',
      'http://preflight.0--1.sslip.io/', 'http://preflight.fd00--1.sslip.io/',
    ];
    const index = Number(url.searchParams.get('case'));
    if (!Number.isInteger(index) || index < 0 || index >= cases.length) return new Response('Not found', { status: 404 });
    if (index >= 9) {
      // These fixed aliases are not in privateHosts, so application() performs
      // real DoH preflight. Keep this separate from the mismatched DNS cases.
      const host = new URL(cases[index]).hostname;
      const dns = await nativeFetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=AAAA`, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(12000) });
      const data = await dns.json() as { Answer?: { type: number; data: string }[] };
      const expected = index === 9 ? '::1' : 'fd00::1';
      return Response.json({ target: cases[index], dns_confirmed: data.Answer?.some(a => a.type === 28 && a.data === expected) === true, ...await application(cases[index]) });
    }
    return Response.json({ target: cases[index], ...await raw(cases[index]) });
  }
  const results: Result[] = [];
  for (const [name, target] of [
    ['cloudflare_public_fixture', `${url.origin}/fixture`],
    ['cloudflare_public_redirect', `${url.origin}/fixture-redirect`],
    ['external_public_https', 'https://login.microsoftonline.com/consumers/v2.0/.well-known/openid-configuration'],
  ]) {
    const r = await application(target);
    results.push({ name, ...r, passed: r.http === 200 && r.bytes > 0 });
  }
  for (const [host, expected] of privateHosts) {
    let dnsConfirmed = false;
    try {
      const type = expected.includes(':') ? 'AAAA' : 'A';
      const r = await nativeFetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=${type}`, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(12000) });
      const data = await r.json() as { Answer?: { type: number; data: string }[] };
      dnsConfirmed = data.Answer?.some(a => a.type === (type === 'A' ? 1 : 28) && a.data === expected) === true;
    } catch { /* A failed DNS observation cannot prove refusal. */ }
    results.push({ name: `actual_dns_${expected}`, passed: dnsConfirmed });
    for (const scheme of ['http', 'https']) {
      const target = `${scheme}://${host}/`;
      const actual = await raw(target);
      // 1000 = DNS points to prohibited IP; 1002/1003 are explicit platform
      // DNS/direct-IP prohibitions. Generic timeout, 5xx or TLS failure is not proof.
      const denied = actual.http !== null && actual.http >= 400 && [1000, 1002, 1003].includes(actual.cf_error || 0);
      results.push({ name: `native_${scheme}_${expected}`, ...actual, passed: dnsConfirmed && denied });
      const integrated = await application(target);
      results.push({ name: `split_resolution_${scheme}_${expected}`, ...integrated, passed: dnsConfirmed && denied && integrated.http === actual.http && integrated.bytes === 0 });
    }
  }
  for (const target of ['http://127.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/']) {
    const r = await application(target);
    results.push({ name: `literal_${new URL(target).hostname}`, ...r, passed: r.error === 'url_private_target' });
  }
  return Response.json({ at: new Date().toISOString(), results, passed: results.every(r => r.passed) }, { headers: { 'Cache-Control': 'no-store' } });
} };
