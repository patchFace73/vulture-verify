import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

export default defineConfig({
  plugins: [cloudflareTest({
    main: './src/worker.ts',
    miniflare: {
      compatibilityDate: '2026-10-01', compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'], r2Buckets: ['BUCKET'],
      bindings: {
        MASTER_KEY: '1'.repeat(64), APP_ORIGIN: 'https://verify.test',
        DOMAINS: ['example.test'], CATCH_ALL: 'create',
        TEST_MIGRATIONS: await readD1Migrations('../db/migrations')
      }
    }
  })],
  test: { setupFiles: ['./test/setup.ts'], testTimeout: 20_000, maxWorkers: 2 }
});
