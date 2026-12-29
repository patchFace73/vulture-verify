import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright specs use cwd-relative screenshots, reports and QR input. Keep
// generated files out of the tracked historical evidence and the code stamp.
const cwd = resolve('artifacts/verify/browser');
const reports = resolve(cwd, 'artifacts/tests');
const json = resolve(reports, 'browser-results.json');
const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
await mkdir(reports, { recursive: true });
await mkdir(resolve(cwd, 'e2e/fixtures'), { recursive: true });
await copyFile('e2e/fixtures/otp.png', resolve(cwd, 'e2e/fixtures/otp.png'));

// Real login has a global 30 attempts / 5 min limit. Keep batches below it
// with fresh, isolated local fixtures; never weaken production rate limits.
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) process.exit(result.status || 1);
};
await rm(resolve(reports, 'browser-suite-summary.json'), { force: true });
run('pnpm', ['--dir', 'frontend', 'build']);
const batches = [
  ['interactions', ['e2e/workspace.spec.ts']],
  ['task-flow', ['e2e/task-flow.spec.ts']],
  ['management', ['e2e/management.spec.ts']],
  ['station', ['e2e/station.spec.ts']],
  ['a17', ['e2e/accessibility.spec.ts', 'e2e/keyboard.spec.ts', 'e2e/loading.spec.ts']]
];
const results = [];
for (const [name, specs] of batches) {
  run('node', ['scripts/seed-ui.mjs']);
  run(process.execPath, [cli, 'test', '--config', resolve('playwright.config.ts'), ...specs], {
    cwd, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: json }
  });
  const report = `browser-${name}-results.json`;
  await copyFile(json, resolve(reports, report));
  results.push({ name, specs, report, passed: true });
}
await writeFile(resolve(reports, 'browser-suite-summary.json'), JSON.stringify({ batches: results }, null, 2));
