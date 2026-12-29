import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
export default defineConfig({
  plugins: [cloudflareTest({ main: './src/worker.ts', miniflare: {
    compatibilityDate: '2026-10-01', d1Databases: ['DB'], r2Buckets: ['BUCKET'],
    bindings: { DOMAINS: ['example.test'], INGEST_URL: 'https://node.public.tld/internal/ingest', INGEST_TOKEN: '2'.repeat(64), TEST_MIGRATIONS: await readD1Migrations('./migrations') }
  } })],
  test: { setupFiles: ['./test/setup.ts'], testTimeout: 20000 }
});
