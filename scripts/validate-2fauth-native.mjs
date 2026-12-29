// Both apps run locally with synthetic RFC secrets. No production credentials.
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
const OTPAuth = createRequire(new URL('../worker/package.json', import.meta.url))('otpauth');
const root = resolve('.'), scratch = await mkdtemp(join(tmpdir(), 'vv-2fauth-'));
const origin = 'http://127.0.0.1:8794', official = 'http://127.0.0.1:8793';
const token = (await readFile('/tmp/vverify-2fauth/token', 'utf8')).trim();
const password = 'synthetic-native-import-password';
const evidence = { at: new Date().toISOString(), official_version: '8.0.2', official_commit: '2023d6873eafa89d50cc331ca02c4d46acd60913', checks: [] };
let server, vvHeaders, failed = false;
const check = (name, passed, details = {}) => { evidence.checks.push({ name, passed, ...details }); if (!passed) failed = true; };
async function command(file, args, env) {
  const p = spawn(process.execPath, [file, ...args], { env, stdio: 'ignore' });
  const [code] = await once(p, 'exit'); if (code) throw new Error('node_init_failed');
}
async function request(base, path, { method = 'GET', body, auth = true, status = 200 } = {}) {
  const headers = base === official ? { Accept: 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) } : auth ? vvHeaders : { Origin: origin };
  const send = () => fetch(base + path, { method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  let r = await send();
  for (let attempt = 0; base === official && r.status === 429 && attempt < 2; attempt++) {
    const seconds = Number(r.headers.get('retry-after'));
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60) break;
    evidence.official_rate_limit_waits = (evidence.official_rate_limit_waits || 0) + 1;
    await r.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    r = await send();
  }
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { check(`${base === official ? 'official' : 'vverify'}_json_response`, false, { path: path.split('?')[0], http: r.status, content_type: r.headers.get('content-type'), bytes: text.length }); throw new Error('invalid_response_json'); }
  if (r.status !== status) { check(`${base === official ? 'official' : 'vverify'}_${path.split('?')[0]}_${method}`, false, { http: r.status, expected: status, error_fields: Object.keys(data.errors || {}) }); throw new Error('http_contract_failed'); }
  return { r, data };
}
function parameters(row, expected) {
  return row.otp_type === expected.kind && row.account === expected.name && (row.service ?? '') === expected.issuer && row.algorithm.toUpperCase() === expected.algorithm && row.digits === expected.digits && (expected.kind === 'totp' ? row.period === expected.period : row.counter === expected.counter) && row.secret.replace(/=+$/, '') === expected.secret;
}
const entries = [];
for (const algorithm of ['SHA1', 'SHA256', 'SHA512']) for (const digits of [6, 8, 10]) entries.push({ name: `Native ${algorithm} ${digits}`, issuer: '示例 & Fixture', kind: 'totp', secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm, digits, period: digits === 8 ? 45 : 30, counter: 0 });
for (const counter of [0, 42]) entries.push({ name: `Native HOTP ${counter}`, issuer: 'Fixture', kind: 'hotp', secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 6, period: 30, counter });
if (process.argv.includes('--boundaries')) {
  entries.splice(0, entries.length,
    { ...entries[0], name: 'Seven digit one second', digits: 7, period: 1 },
    { ...entries[0], name: 'Nine digit one day', algorithm: 'SHA512', digits: 9, period: 86400 },
    { ...entries[0], name: 'Empty issuer', issuer: '' },
    { ...entries[0], name: 'HTML &quot; account', issuer: 'HTML &amp; &lt; Fixture' },
    ...['SHA256', 'SHA512'].map(algorithm => ({ ...entries[9], name: `Large HOTP ${algorithm}`, algorithm, digits: 10, counter: 9007199254740989 }))
  );
}
try {
  await writeFile(join(scratch, 'master'), '1'.repeat(64), { mode: 0o600 });
  await writeFile(join(scratch, 'password'), password, { mode: 0o600 });
  const env = { ...process.env, DATA_DIR: join(scratch, 'data'), MASTER_KEY_FILE: join(scratch, 'master'), OWNER_PASSWORD_FILE: join(scratch, 'password'), APP_ORIGIN: origin, DOMAINS: '[]', CATCH_ALL: 'reject', MIGRATIONS_DIR: join(root, 'db/migrations'), ASSETS_DIR: join(root, 'frontend/dist'), PORT: '8794', HOST: '127.0.0.1' };
  await command(join(root, 'runtime/dist/cli.mjs'), ['init'], env);
  server = spawn(process.execPath, [join(root, 'runtime/dist/server.mjs')], { env, stdio: ['ignore','pipe','ignore'] });
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('node_readiness_failed')), 10000); server.stdout.on('data', b => { if (String(b).includes('listening')) { clearTimeout(timer); resolve(); } }); server.once('exit', () => { clearTimeout(timer); reject(new Error('node_start_failed')); }); });
  const login = await request(origin, '/auth/login', { method: 'POST', body: { password }, auth: false });
  vvHeaders = { Origin: origin, Cookie: login.r.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': login.data.csrf };
  check('vverify_owner_login', true);
  await request(official, '/api/v1/twofaccounts', { auth: false, status: 401 }); check('official_rejects_unauthenticated', true);
  await request(official, '/api/v1/user'); check('official_passport_authentication', true);
  await request(official, '/api/v1/user/preferences/getOfficialIcons', { method: 'PUT', body: { value: false }, status: 201 });
  check('official_disable_optional_icon_fetch', true);
  const ids = [];
  for (const entry of entries) ids.push((await request(origin, '/api/v1/otp/entries', { method: 'POST', body: { ...entry, allow_duplicate: true }, status: 201 })).data.id);
  await request(origin, '/auth/reauth', { method: 'POST', body: { password } }); check('vverify_export_reauthentication', true);
  const exported = (await request(origin, '/api/v1/otp/export', { method: 'POST', body: { ids, format: '2fauth' } })).data.text;
  const suffix = process.argv.includes('--boundaries') ? '-boundaries' : '';
  await writeFile(`artifacts/tests/2fauth-vverify-synthetic-export${suffix}.json`, exported + '\n');
  const migration = (await request(official, '/api/v1/twofaccounts/migration?withSecret=true', { method: 'POST', body: { payload: exported } })).data;
  const rows = Array.isArray(migration) ? migration : migration.data;
  check('official_migration_count', rows?.length === entries.length, { expected: entries.length, actual: rows?.length });
  if (!Array.isArray(rows)) throw new Error('official_migration_shape');
  const officialIds = [];
  for (let i = 0; i < entries.length; i++) {
    const expected = entries[i], row = rows[i];
    const same = row && parameters(row, expected);
    check(`official_preview_${i}`, same, { kind: expected.kind, algorithm: expected.algorithm, digits: expected.digits, ...(expected.kind === 'hotp' ? { expected_counter: expected.counter, actual_counter: row?.counter } : { expected_period: expected.period, actual_period: row?.period }) });
    if (!same) continue;
    const fields = Object.fromEntries(['otp_type','account','service','secret','digits','algorithm','period','counter','icon'].map(k => [k,row[k]]));
    const saved = (await request(official, '/api/v1/twofaccounts', { method: 'POST', body: fields, status: 201 })).data;
    const id = (saved.data || saved).id; officialIds.push(id);
    const read = (await request(official, `/api/v1/twofaccounts/${id}?withSecret=true`)).data;
    check(`official_persisted_${i}`, parameters(read.data || read, expected));
    const otp = (await request(official, `/api/v1/twofaccounts/${id}/otp`)).data;
    const options = { secret: OTPAuth.Secret.fromBase32(expected.secret), algorithm: expected.algorithm, digits: expected.digits };
    const code = expected.kind === 'totp' ? new OTPAuth.TOTP({ ...options, period: expected.period }).generate({ timestamp: otp.generated_at * 1000 }) : new OTPAuth.HOTP(options).generate({ counter: expected.counter });
    check(`official_otp_${i}`, otp.password === code, { kind: expected.kind, generated_at: otp.generated_at ?? null });
  }
  const back = (await request(official, `/api/v1/twofaccounts/export?ids=${officialIds.join(',')}`)).data;
  const native = back.app ? back : back.data;
  await writeFile(`artifacts/tests/2fauth-official-synthetic-export${suffix}.json`, JSON.stringify(native, null, 2) + '\n');
  check('official_export_schema', native.schema === 1 && native.app === '2fauth_v8.0.2' && native.data.length === officialIds.length);
  const preview = (await request(origin, '/api/v1/otp/import', { method: 'POST', body: { text: JSON.stringify(native) } })).data;
  check('vverify_official_export_preview', preview.errors.length === 0 && preview.items.length === officialIds.length);
  const imported = (await request(origin, '/api/v1/otp/import', { method: 'POST', body: { text: JSON.stringify(native), confirm: true, include_duplicates: true } })).data;
  check('vverify_official_export_import', imported.items.length === officialIds.length && imported.items.every(x => x.status === 'imported'));
  const roundtrip = JSON.parse((await request(origin, '/api/v1/otp/export', { method: 'POST', body: { ids: imported.items.map(x => x.id), format: '2fauth' } })).data.text);
  check('roundtrip_preserves_all_exported_fields', native.data.every((row, i) => ['otp_type','account','digits','algorithm','period','counter'].every(k => row[k] === roundtrip.data[i][k]) && (row.service ?? '') === roundtrip.data[i].service && row.secret.replace(/=+$/, '') === roundtrip.data[i].secret), { empty_issuer_equivalence: 'native null and V Verify empty string both mean no issuer' });
  // Native HOTP GET advances its counter; the roundtrip must preserve that new
  // value, while V Verify only advances on explicit POST.
  check('native_hotp_counter_advanced_once', native.data.filter(x => x.otp_type === 'hotp').every(x => x.counter === entries.find(e => e.name === x.account).counter + 1));
  for (const [name, patch, error] of [
    ['colon', { name: 'team:account' }, '2fauth_incompatible_label'],
    ['steam', { issuer: 'Steam' }, '2fauth_incompatible_issuer'],
  ]) {
    const id = (await request(origin, '/api/v1/otp/entries', { method: 'POST', body: { ...entries[0], ...patch, allow_duplicate: true }, status: 201 })).data.id;
    const rejected = await request(origin, '/api/v1/otp/export', { method: 'POST', body: { ids: [id], format: '2fauth' }, status: 400 });
    check(`vverify_rejects_incompatible_${name}`, rejected.data.error?.code === error && !rejected.data.text);
    const uri = await request(origin, '/api/v1/otp/export', { method: 'POST', body: { ids: [id], format: 'uris' } });
    check(`vverify_keeps_uri_export_${name}`, uri.data.text.startsWith('otpauth://'));
  }
} catch (e) { failed = true; evidence.error = /^[a-z_]+$/.test(e.message || '') ? e.message : 'validation_failed'; evidence.error_type = e.name; evidence.error_location = e.stack?.split('\n').find(x => x.includes('validate-2fauth-native.mjs'))?.trim(); }
finally {
  if (vvHeaders) { try { await request(origin, '/auth/logout', { method: 'POST', body: {} }); check('vverify_logout', true); } catch { check('vverify_logout', false); } }
  if (server && server.exitCode === null) { server.kill('SIGTERM'); await once(server, 'exit'); }
  await rm(scratch, { recursive: true, force: true });
  evidence.passed = !failed;
  await writeFile(`artifacts/tests/2fauth-native${process.argv.includes('--boundaries') ? '-boundaries' : ''}-validation.json`, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence, null, 2)); if (failed) process.exitCode = 1;
}
