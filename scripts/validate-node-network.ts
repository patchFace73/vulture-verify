import { connect } from '../runtime/src/sockets.ts';
import { pinnedAddresses, nodeUrlTransport } from '../runtime/src/url-transport.ts';
import { readBounded, withinDeadline } from '../worker/src/sources/http.ts';

// Real protocol probe without mailbox credentials or response body logging.
let failed = false;
const url = new URL('https://1.1.1.1/cdn-cgi/trace');
const deadline = Date.now() + 15000, abort = new AbortController();
try {
  const addresses = await pinnedAddresses(url.hostname, deadline);
  const response = await withinDeadline(nodeUrlTransport(url, new Headers(), abort.signal, deadline), deadline, () => abort.abort());
  const body = await readBounded(response, 1024 * 1024, deadline);
  console.log(JSON.stringify({ probe: 'node_pinned_https', status: 'connected', hostname: url.hostname, public_addresses: addresses.length, http_status: response.status, bytes: body.length, certificate_verification: true }));
} catch (error) { failed = true; console.log(JSON.stringify({ probe: 'node_pinned_https', status: 'failed', code: (error as any).code || (error as Error).name })); }
finally { abort.abort(); }
const socket = connect({ hostname: 'outlook.office365.com', port: 993 }, { secureTransport: 'on', allowHalfOpen: false });
try {
  await withinDeadline(socket.opened, Date.now() + 15000, () => void socket.close());
  const reader = socket.readable.getReader();
  try {
    const first = await withinDeadline(reader.read(), Date.now() + 10000, () => void socket.close());
    const greeting = new TextDecoder().decode(first.value);
    if (!greeting.startsWith('* OK')) throw new Error('imap_greeting');
    console.log(JSON.stringify({ probe: 'node_imap_tls', status: 'connected', hostname: 'outlook.office365.com', certificate_verification: true, imap_greeting: 'OK', authentication: 'not_attempted' }));
  } finally { reader.releaseLock(); }
} catch (error) { failed = true; console.log(JSON.stringify({ probe: 'node_imap_tls', status: 'failed', code: (error as any).code || (error as Error).name })); }
finally { await socket.close(); }
if (failed) process.exitCode = 1;
