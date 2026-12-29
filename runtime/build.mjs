import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const sockets = fileURLToPath(new URL('./src/sockets.ts', import.meta.url));
await build({ entryPoints: ['src/server.ts', 'src/cli.ts'], outdir: 'dist', outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm', target: 'node24', sourcemap: true,
  plugins: [{ name: 'node-sockets', setup(builder) { builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: sockets })); } }] });
