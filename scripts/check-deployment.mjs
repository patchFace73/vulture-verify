import { lstat, readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { checkDeployment } from './lib/deployment-readiness.mjs';
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('Usage: node scripts/check-deployment.mjs --config PRIVATE.json [--output REPORT.json]\nConfig: origin, owner_password, optional totp OR recovery_code. Recovery codes are consumed on login.\nHTTPS required except loopback. No source refresh or data export. Report contains status/counts only.');
} else {
  try {
    const options = {};
    for (let i = 0; i < args.length; i += 2) {
      if (!['--config', '--output'].includes(args[i]) || !args[i + 1] || options[args[i]]) throw new Error();
      options[args[i]] = args[i + 1];
    }
    if (!options['--config']) throw new Error();
    const stat = await lstat(options['--config']);
    if (!stat.isFile() || stat.size > 16384) throw new Error();
    const output = options['--output'] || 'artifacts/tests/deployment-readiness.json';
    try { await lstat(output); throw new Error('report_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await mkdir(dirname(output), { recursive: true });
    const result = await checkDeployment(JSON.parse(await readFile(options['--config'], 'utf8')));
    await writeFile(output, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
  } catch { console.error('Readiness check failed; verify private config, network and a NEW report path. No secret details are printed.'); process.exitCode = 1; }
}
