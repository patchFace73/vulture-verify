import tls from 'node:tls';
import { Readable, Writable } from 'node:stream';
// esbuild maps only cloudflare:sockets to this module in the Node bundle.
export function connect(address: { hostname: string; port: number }, options: { secureTransport: string; allowHalfOpen: boolean }) {
  if (address.hostname !== 'outlook.office365.com' || address.port !== 993 || options.secureTransport !== 'on') throw new Error('Unsupported TLS destination');
  const socket = tls.connect({
    host: address.hostname,
    port: address.port,
    servername: address.hostname,
    rejectUnauthorized: true
  });
  socket.allowHalfOpen = Boolean(options.allowHalfOpen);
  const opened = new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      socket.off('secureConnect', onConnect);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onConnect = () => { cleanup(); resolve(); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onClose = () => { cleanup(); reject(new Error('TLS socket closed before handshake completed')); };
    socket.once('secureConnect', onConnect);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
  const closed = new Promise<void>((resolve, reject) => {
    const onClose = () => { socket.off('error', onError); resolve(); };
    const onError = (error: Error) => { socket.off('close', onClose); reject(error); };
    socket.once('close', onClose);
    socket.once('error', onError);
  });
  void opened.catch(() => {}); void closed.catch(() => {});
  return { readable: Readable.toWeb(socket) as ReadableStream<Uint8Array>, writable: Writable.toWeb(socket) as WritableStream<Uint8Array>, opened, closed,
    close: async () => { socket.destroy(); await closed.catch(() => {}); } };
}
