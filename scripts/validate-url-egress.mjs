// Deploy only the isolated, binding-free probe. A short-lived random secret is
// deleted in finally; the public report contains statuses and synthetic data only.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, unlink } from 'node:fs/promises';
const diagnostic = process.argv[2] === '--rate-limit';
const ipv6 = process.argv[2] === '--ipv6';
if (process.argv[2] && !diagnostic && !ipv6) throw new Error('Unknown probe mode');
const label = diagnostic ? 'rate-limit' : 'url-egress';
const name = `v-verify-${label}-probe`;
const config = diagnostic ? 'wrangler.rate-limit-probe.toml' : 'wrangler.url-egress.toml';
const configText = await readFile(`worker/${config}`, 'utf8');
if (!configText.includes(`name = "${name}"`) || /\[(?:\[)?(?:r2_buckets|services|vars)/.test(configText)) throw new Error('Probe configuration must be isolated');
if (diagnostic ? !configText.includes('database_id = "36fac765-842d-4e49-ba48-91fd5c320167"') : /d1_databases/.test(configText)) throw new Error('Probe database must be isolated');
const key = randomBytes(32).toString('hex');
const secretPath = `artifacts/private/${label}-probe-key`;
const evidence = { at: new Date().toISOString(), checks: [], cleanup: {} };
async function wrangler(args, input) {
  return await new Promise((resolve, reject) => {
    const child = spawn('pnpm', ['--dir', 'worker', 'exec', 'wrangler', ...args, '--config', config], { stdio: ['pipe','pipe','pipe'] });
    let stdout = ''; child.stdout.on('data', b => stdout += b); child.stderr.resume();
    child.on('error', () => reject(new Error('wrangler_spawn_failed')));
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`wrangler_${args[0]}_failed`)));
    child.stdin.end(input);
  });
}
let origin, secretAttempted = false, failed = false;
try {
  const deployed = await wrangler(['deploy', '--minify']);
  origin = deployed.match(new RegExp(`https://v-verify-${label}-probe\\.[a-z0-9-]+\\.workers\\.dev`))?.[0];
  if (!origin) throw new Error('probe_origin_missing');
  evidence.origin = origin;
  evidence.version = deployed.match(/Current Version ID:\s*([a-f0-9-]+)/)?.[1] || null;
  await writeFile(secretPath, key, { mode: 0o600 });
  secretAttempted = true;
  await wrangler(['secret', 'put', 'PROBE_KEY'], key + '\n');
  const deployments = JSON.parse(await wrangler(['deployments', 'list', '--json']));
  const latest = deployments.sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0];
  evidence.test_deployment = { id: latest.id, created_on: latest.created_on, versions: latest.versions };
  const unauthorized = await fetch(origin + '/auth-check', { method: 'POST', signal: AbortSignal.timeout(30000) });
  evidence.checks.push({ name: 'unauthorized', http: unauthorized.status, passed: unauthorized.status === 404 });
  await unauthorized.body?.cancel();
  let response;
  if (ipv6) {
    let ready = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const auth = await fetch(origin + '/auth-check', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000) });
      ready = auth.status === 204; await auth.body?.cancel();
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    if (!ready) throw new Error('secret_propagation_failed');
    evidence.ipv6 = [];
    for (let index = 0; index < 11; index++) {
      const reply = await fetch(origin + '/ipv6?case=' + index, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000) });
      evidence.ipv6.push({ case: index, outer_http: reply.status, ...(reply.ok ? await reply.json() : {}) });
    }
    // This is evidence gathering; 403/1102 remains unproven, not a passing gate.
    evidence.diagnostic_only = true;
    evidence.security_gate_passed = false;
    failed = evidence.ipv6.some(row => row.outer_http !== 200);
  } else {
    for (let attempt = 0; attempt < 4; attempt++) {
      response = await fetch(origin + '/run', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(240000) });
      if (response.status !== 404 || attempt === 3) break;
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    evidence.probe_http = response.status;
    if (!response.ok) {
      const text = await response.text();
      evidence.platform_error = text.match(/(?:error code:|Error)\s*(\d{4})/)?.[1] || null;
      throw new Error('probe_request_failed');
    }
    evidence.probe = await response.json();
    if (!evidence.probe.passed || evidence.checks.some(c => !c.passed)) failed = true;
  }
} catch (e) {
  failed = true; evidence.error = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : 'probe_failed';
} finally {
  if (secretAttempted) {
    try {
      await wrangler(['secret', 'delete', 'PROBE_KEY'], 'y\n');
      evidence.cleanup.secret_deleted = true;
      let response;
      evidence.cleanup.propagation_statuses = [];
      for (let attempt = 0; attempt < 6; attempt++) {
        response = await fetch(origin + '/auth-check', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000) });
        evidence.cleanup.propagation_statuses.push(response.status);
        await response.body?.cancel();
        if (response.status === 404) break;
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
      evidence.cleanup.revoked_key_http = response.status;
      if (response.status !== 404) failed = true;
      else await unlink(secretPath);
    } catch { failed = true; evidence.cleanup.error = 'cleanup_failed'; }
  }
  evidence.passed = !failed;
  await writeFile(`artifacts/tests/${ipv6 ? 'url-egress-ipv6-diagnostic' : label}-remote.json`, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence, null, 2));
  if (failed) process.exitCode = 1;
}
