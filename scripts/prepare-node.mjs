// Prepare a NEW private Node deployment directory. Never initialize a database
// or replace existing credentials. Passwords and keys are written only to files.
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('Usage: node scripts/prepare-node.mjs --directory NEW_PRIVATE_DIR --origin ORIGIN [--domains domain1,domain2]\nCreates .env, .secrets and backups for local Node. Existing directories are refused. No database or cloud writes.');
} else {
  try {
    const options = {};
    for (let i = 0; i < args.length; i += 2) {
      if (!['--directory', '--origin', '--domains'].includes(args[i]) || !args[i + 1] || options[args[i]]) throw new Error();
      options[args[i]] = args[i + 1];
    }
    if (!options['--directory'] || !options['--origin']) throw new Error();
    const dir = resolve(options['--directory']);
    // Node env-file paths are quoted; refuse ambiguous path syntax.
    if (/[\r\n"'`\\]/.test(dir)) throw new Error();
    const origin = new URL(options['--origin']);
    if (origin.origin !== options['--origin'] || origin.username || origin.password ||
      !(origin.protocol === 'https:' || origin.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname))) throw new Error();
    const domains = options['--domains'] ? options['--domains'].split(',').map(d => d.trim().toLowerCase()) : [];
    if (domains.some(d => d.length > 253 || !d.includes('.') || d.split('.').some(l => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) || new Set(domains).size !== domains.length) throw new Error();
    const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
    if (/[\r\n"'`\\]/.test(root)) throw new Error();
    await mkdir(dir, { mode: 0o700 }); // Intentionally no recursive/existing path acceptance.
    await mkdir(join(dir, '.secrets'), { mode: 0o700 });
    await mkdir(join(dir, 'backups'), { mode: 0o700 });
    for (const [name, value] of [['master_key', randomBytes(32).toString('hex')], ['ingest_token', randomBytes(32).toString('hex')], ['owner_password', randomBytes(24).toString('base64url')]]) {
      await writeFile(join(dir, '.secrets', name), value + '\n', { mode: 0o600, flag: 'wx' });
    }
    const entries = {
      APP_ORIGIN: origin.origin, HOST: '127.0.0.1', PORT: origin.protocol === 'http:' ? origin.port || '80' : '3000',
      DOMAINS: JSON.stringify(domains), CATCH_ALL: 'reject',
      DATA_DIR: join(dir, 'data'), MIGRATIONS_DIR: join(root, 'db/migrations'), ASSETS_DIR: join(root, 'frontend/dist'),
      MASTER_KEY_FILE: join(dir, '.secrets/master_key'), OWNER_PASSWORD_FILE: join(dir, '.secrets/owner_password'), INGEST_TOKEN_FILE: join(dir, '.secrets/ingest_token')
    };
    await writeFile(join(dir, '.env'), Object.entries(entries).map(([key, value]) => `${key}='${value}'`).join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    console.log('Prepared a new private Node configuration. Credentials are in .secrets; no database was initialized. Follow docs/runbooks/docker.md for init/start and backups.');
  } catch { console.error('Preparation failed. Check origin/domains and use a NEW directory under an existing parent. Existing paths are never replaced; inspect any partially created directory locally.'); process.exitCode = 1; }
}
