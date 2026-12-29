import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './e2e', workers: 1, fullyParallel: false,
  reporter: [['list'], ['json', { outputFile: 'artifacts/tests/browser-results.json' }]],
  use: { baseURL: 'http://127.0.0.1:8788', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    command: 'pnpm --dir worker exec wrangler dev --port 8788 --ip 127.0.0.1 --persist-to ../artifacts/private/e2e-state --var APP_ORIGIN:http://127.0.0.1:8788 --var MASTER_KEY:1111111111111111111111111111111111111111111111111111111111111111',
    url: 'http://127.0.0.1:8788/health', reuseExistingServer: false, timeout: 60_000
  }
});
