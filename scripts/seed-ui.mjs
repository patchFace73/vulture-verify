// Synthetic data only, written to an isolated local D1 directory.
import { createHash, pbkdf2Sync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
await mkdir(`${root}artifacts/private`, { recursive: true });
const sql = value => `'${String(value).replaceAll("'", "''")}'`;
const now = Date.now(), salt = 'synthetic-ui-test-salt';
const hash = `pbkdf2-sha256:100000:${salt}:${pbkdf2Sync('local-e2e-password', salt, 100000, 32, 'sha256').toString('hex')}`;
const messages = [
  ['fixture-current', 'Acme <security@acme.example>', 'security@acme.example', '确认你的登录请求', '你的登录验证码是 482913。\n\n请在 5 分钟内完成验证。\n如果这不是你本人的操作，请忽略此邮件。', '<p>你的登录验证码是 <strong>482913</strong></p><script>parent.__mailScriptRan=true</script><form action="https://tracker.invalid/form"><input name="secret"><button>提交</button></form><img src="https://tracker.invalid/open"><style>body{background-image:url(https://tracker.invalid/css)}</style><a href="https://verification.invalid/verify/token">验证邮箱</a>', now - 20_000, '482913'],
  ['fixture-history', 'Linear <notifications@linear.example>', 'notifications@linear.example', '登录 Linear 的验证码', 'Your verification code is 019284.\nThis code was sent yesterday and is no longer valid.', '', now - 86400_000, '019284'],
  ['fixture-github', 'GitHub <noreply@github.example>', 'noreply@github.example', '新的设备登录提醒', '你好，我们检测到你的账户在新设备上登录。\n此邮件没有验证码。', '', now - 90000, null]
];
// Preset rules are seeded by migration 0017; restore them after clearing rules so
// local tests see the same list as a fresh install.
const migration = (await readFile(`${root}db/migrations/0017_rule_presets.sql`, 'utf8')).replace(/\r\n/g, '\n');
const presetStart = migration.indexOf('INSERT OR IGNORE INTO vv_rules');
const presetEnd = migration.indexOf(';\n', presetStart);
const presetRules = presetStart >= 0 && presetEnd >= 0 ? migration.slice(presetStart, presetEnd + 1) : migration.slice(presetStart);
let statements = [
  // Only the dedicated e2e-state database is addressed by commands below.
  'DELETE FROM vv_rules;', presetRules, 'DELETE FROM vv_ingest_deliveries;', 'DELETE FROM vv_otp_issuances;', 'DELETE FROM vv_otp_entries;', 'DELETE FROM vv_otp_groups;', "INSERT INTO vv_otp_groups(id,name,created_at) VALUES('','未分组',0);", 'DELETE FROM vv_extractions;',
  'DELETE FROM vv_objects;', 'DELETE FROM vv_cleanup_jobs;', 'DELETE FROM vv_messages;',
  'DELETE FROM vv_receipts;', 'DELETE FROM vv_sender_filters;', 'DELETE FROM vv_refresh_slots;', 'DELETE FROM vv_mailboxes;', 'DELETE FROM vv_credentials;', 'DELETE FROM vv_api_keys;',
  'DELETE FROM vv_sessions;', 'DELETE FROM vv_owner;',
  `INSERT OR IGNORE INTO vv_owner(id,password_hash,created_at) VALUES(1,${sql(hash)},${now});`,
  "DELETE FROM vv_rate_limits;",
  'DELETE FROM vv_audit_events;',
  `INSERT OR IGNORE INTO vv_mailboxes(id,source,address,name,status,created_at) VALUES('fixture-mailbox','domain','personal@example.test','私人邮箱','ready',${now});`
];
for (const [id, sender, from, subject, text, html, received, code] of messages) {
  statements.push(`INSERT OR REPLACE INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,text_body,html_body,parse_status,created_at) VALUES(${sql(id)},'fixture-mailbox',${sql(id)},'domain',${sql(sender)},${sql(from)},${sql(subject)},${sql(text.slice(0, 120))},${received},300,${received + 300000},${sql(text)},${sql(html)},'ok',${now});`);
  statements.push(`INSERT OR REPLACE INTO vv_extractions(message_id,status,code,type,confidence,rule,candidates,created_at) VALUES(${sql(id)},${sql(code ? 'ok' : 'not_found')},${code ? sql(code) : 'NULL'},'numeric',0.85,'builtin:generic-keyword','[]',${now});`);
}
// A separate mailbox the deletion tests may empty without affecting shared fixtures.
// Ids use the production msg_<sha256> shape that bulk endpoints validate.
statements.push(`INSERT OR IGNORE INTO vv_mailboxes(id,source,address,name,status,created_at) VALUES('fixture-trash','domain','trash@example.test','删除测试','ready',${now});`);
for (const [n, subject] of [[1, '删除测试 A'], [2, '删除测试 B'], [3, '删除测试 C']]) {
  const id = `msg_${createHash('sha256').update(`fixture-trash-${n}`).digest('hex')}`;
  statements.push(`INSERT OR REPLACE INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,text_body,parse_status,created_at) VALUES(${sql(id)},'fixture-trash',${sql(`trash-${n}`)},'domain','Example <noreply@example.test>','noreply@example.test',${sql(subject)},'合成邮件',${now - n * 60_000},300,${now - n * 60_000 + 300000},'合成邮件正文','ok',${now});`);
}
await writeFile(`${root}artifacts/private/ui-seed.sql`, statements.join('\n'), { mode: 0o600 });
for (const args of [
  ['d1', 'migrations', 'apply', 'v-verify', '--local', '--persist-to', '../artifacts/private/e2e-state'],
  ['d1', 'execute', 'v-verify', '--local', '--persist-to', '../artifacts/private/e2e-state', '--file', '../artifacts/private/ui-seed.sql']
]) {
  const result = spawnSync('pnpm', ['exec', 'wrangler', ...args], { cwd: `${root}worker`, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, CI: '1' } });
  if (result.status !== 0) process.exit(result.status || 1);
}
console.log('\n本地合成数据已重置。登录 http://127.0.0.1:8788 ，密码：local-e2e-password（只用于本地测试库）');
