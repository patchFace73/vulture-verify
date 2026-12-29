import { resolve } from 'node:path';
import { loadRuntime, secretFile } from './config';
import { hashPassword } from '../../worker/src/auth/crypto';
import { createBackup, restoreBackup } from './backup';
import { addressPolicy } from '../../worker/src/mail/domain';
async function main() {
  const command = process.argv[2];
  if (command === 'restore') {
    if (!process.argv[3]) throw new Error('Backup path required');
    await restoreBackup(process.argv[3], resolve(process.env.DATA_DIR || './data'));
    console.log('Restore verified and installed; configure original master key and deployment settings before start'); return;
  }
  const state = await loadRuntime({ migrate: command !== 'backup' });
  try {
    if (command === 'init') {
      if (await state.env.DB.prepare('SELECT id FROM vv_owner WHERE id=1').first()) throw new Error('Owner already initialized');
      const password = secretFile('OWNER_PASSWORD_FILE', true, { trimWhitespace: false }); if (password.length < 12 || password.length > 1024) throw new Error('Password must be 12–1024 characters');
      await state.env.DB.prepare('INSERT INTO vv_owner(id,password_hash,created_at) VALUES(1,?,?)').bind(await hashPassword(password), Date.now()).run();
      console.log('Owner initialized');
    } else if (command === 'backup') {
      if (!process.argv[3]) throw new Error('Backup path required');
      await createBackup(state.database, state.bucket.directory, process.argv[3], { domains: state.env.DOMAINS, catch_all: state.env.CATCH_ALL, address_policy: addressPolicy(state.env) });
      console.log('Backup verified; master key is excluded');
    } else throw new Error('Usage: cli.mjs init | backup DESTINATION | restore BACKUP');
  } finally { state.close(); }
}
const SAFE_CLI_ERRORS = new Set([
  'Backup path required',
  'Owner already initialized',
  'Password must be 12–1024 characters',
  'Usage: cli.mjs init | backup DESTINATION | restore BACKUP',
  'Data directory busy or flock unavailable',
  'Restore destination must be empty',
  'Unsafe data directory',
  'Unsafe store',
  'Unexpected object file',
  'Unsafe object file',
  'Unsafe backup directory',
  'Unsafe backup manifest',
  'Invalid master key',
  'Invalid previous master key',
  'Invalid maintenance token',
  'Invalid APP_ORIGIN',
  'Invalid DOMAINS',
  'Invalid CATCH_ALL'
]);
const SAFE_CLI_ERROR_PREFIXES = [
  'Missing ',
  'Invalid ',
  'Applied migration ',
  'Backup ',
  'No migrations'
];
main().catch(error => {
  const msg = error instanceof Error && (SAFE_CLI_ERRORS.has(error.message) || SAFE_CLI_ERROR_PREFIXES.some(p => error.message.startsWith(p)))
    ? error.message
    : 'check arguments, secret files, data lock and backup integrity';
  console.error(`Command failed: ${msg}`);
  process.exitCode = 1;
});
