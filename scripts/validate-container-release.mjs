// Isolated QEMU VM only: incremental checks for the 2026-10-20 release on the
// existing restored volume. Synthetic mail only; secrets are read over SSH into
// memory and never written to the evidence file.
import { checkGithubRule } from './lib/check-github-rule.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const origin = 'http://127.0.0.1:18797', output = 'artifacts/tests/container-release.json';
const evidence = { at: new Date().toISOString(), environment: 'isolated QEMU Alpine / Docker Compose / project_restored volume', checks: [] };
const quote = v => "'" + v.replaceAll("'", "'\\''") + "'";
const ssh = command => execFileSync('sh', [process.env.CONTAINER_SSH_SCRIPT || 'artifacts/private/container-vm/ssh-release.sh', command], { encoding: 'utf8', timeout: 180000, maxBuffer: 2e6, stdio: ['ignore', 'pipe', 'pipe'] });
const project = command => ssh('cd /mnt/verify/project && ' + command);
const sql = query => JSON.parse(project('docker exec project-verify-1 node --input-type=module -e ' + quote(`import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync('/data/store/verify.sqlite'); try { console.log(JSON.stringify(db.prepare(${JSON.stringify(query)}).all())); } finally { db.close(); }`)));
let cookie = '', csrf = '';
async function request(path, { method = 'GET', body, expected = 200, owner = true, headers = {}, raw } = {}) {
  const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(60000), body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), headers: {
    Origin: origin, Connection: 'close', ...(owner && cookie ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}),
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers } });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, expected, `${method} ${path}: ${data.error?.code || ''}`);
  return { response, data };
}
async function check(name, fn) {
  try { const detail = await fn(); evidence.checks.push({ name, passed: true, ...(detail ? { detail } : {}) }); }
  catch (e) { evidence.checks.push({ name, passed: false, error: String(e.message).slice(0, 300) }); throw e; }
}
const forwarded = (to, code) => [
  'From: Forwarder <forwarder@icloud.example>', `To: ${to}`, 'Subject: Your temporary login code', 'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="b"', '', '--b', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '',
  `转发邮件来自： 发件人： Example <noreply@example.com> 主题： Your temporary login code Enter this temporary verification code to continue: ${code} Didn't request a verification code? You can ignore this email.`,
  '--b', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '',
  `<div>转发邮件来自：</div><blockquote type="cite"><p>Enter this temporary verification code to continue:</p><p>${code}</p></blockquote>`, '--b--', ''].join('\r\n');
const plain = (from, to, body) => `From: <${from}>\r\nTo: ${to}\r\nSubject: synthetic\r\n\r\n${body}\r\n`;
let token = '', domain = '';
const ingest = (to, mime, expected = 200) => request('/internal/ingest', { method: 'POST', owner: false, expected, raw: mime, headers: {
  Authorization: `Bearer ${token}`, 'Content-Type': 'message/rfc822', 'X-Envelope-To': to, 'X-Delivery-Id': randomUUID().replaceAll('-', ''), 'X-Received-At': String(Date.now()) } });
const cleanup = { filters: [] };
try {
  const stripQuotes = v => {
    const t = v.replace(/\r$/, '').trim();
    return (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')) ? t.slice(1, -1) : t;
  };
  const env = Object.fromEntries(project('cat .env').split(/\r?\n/).filter(l => /^[A-Z_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), stripQuotes(l.slice(l.indexOf('=') + 1))]));
  assert.equal(env.APP_ORIGIN, origin, 'VM .env APP_ORIGIN must be the tunnel origin');
  domain = JSON.parse(env.DOMAINS || '[]')[0]; assert.ok(domain, 'VM .env needs a domain');
  token = project('cat .secrets/ingest_token').trim();
  const password = project('cat .secrets/owner_password').trim();
  await check('镜像与运行容器一致，安全设置保留', async () => {
    const [image, running, user, ro, caps] = project('docker image inspect v-verify:local --format "{{.Id}}" && docker inspect project-verify-1 --format "{{.Image}}|{{.Config.User}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.CapDrop}}"').trim().split(/\n|\|/);
    assert.equal(running, image); assert.equal(user, '10001:10001'); assert.equal(ro, 'true'); assert.equal(caps, '[ALL]');
    return { image };
  });
  await check('健康、未授权 401、no-store', async () => {
    const health = await request('/health', { owner: false });
    assert.equal(health.data.runtime, 'node');
    const denied = await request('/api/v1/mailboxes', { owner: false, expected: 401 });
    assert.ok(denied.response.headers.get('cache-control').split(',').every(v => v.trim() === 'no-store'));
  });
  await check('所有者登录；缺 CSRF 的写入 403', async () => {
    const login = await request('/auth/login', { method: 'POST', owner: false, body: { password } });
    const cookies = typeof login.response.headers.getSetCookie === 'function' ? login.response.headers.getSetCookie() : [login.response.headers.get('set-cookie') || ''];
    const sessionLine = cookies.find(h => /^\s*vv_session=/.test(h)) || cookies[0] || '';
    cookie = sessionLine.split(';')[0].trim(); csrf = login.data.csrf;
    await request('/api/v1/mailboxes', { method: 'POST', body: { prefix: 'csrfprobe' }, expected: 403, headers: { 'X-CSRF-Token': 'wrong' } });
  });
  await check('迁移 0012–0024 已应用，新表与索引存在；旧卷历史仍可读', async () => {
    const applied = sql("SELECT name FROM vv_runtime_migrations WHERE name >= '0012' ORDER BY name").map(r => r.name);
    assert.ok(applied.includes('0019_audit_hardening.sql'), '0019_audit_hardening.sql must be applied');
    assert.ok(applied.includes('0020_query_and_index_hardening.sql'), '0020_query_and_index_hardening.sql must be applied');
    assert.ok(applied.includes('0021_slot_state_and_credential_index.sql'), '0021_slot_state_and_credential_index.sql must be applied');
    assert.ok(applied.includes('0022_slot_claim_and_cleanup_indexes.sql'), '0022_slot_claim_and_cleanup_indexes.sql must be applied');
    assert.ok(applied.includes('0023_otp_mailbox_fk_index.sql'), '0023_otp_mailbox_fk_index.sql must be applied');
    assert.ok(applied.includes('0024_custom_ext_retention_index.sql'), '0024_custom_ext_retention_index.sql must be applied');
    const objects = sql("SELECT name FROM sqlite_master WHERE name IN ('vv_sender_filters','vv_messages_retention','vv_messages_tombstone','vv_messages_unscrubbed','vv_messages_list','vv_otp_entries_secret_hmac','vv_mailboxes_credential','vv_otp_entries_mailbox','vv_mailboxes_custom_ext_retention') ORDER BY name").map(r => r.name);
    assert.equal(objects.length, 9);
    const before = sql('SELECT count(*) AS n FROM vv_messages WHERE deleted_at IS NULL')[0].n;
    assert.ok(before > 0, 'restored volume keeps prior mail');
    return { applied, prior_live_messages: before };
  });
  let box, messageId;
  await check('iCloud 式转发邮件经认证投递入口归档并提取验证码', async () => {
    box = (await request('/api/v1/mailboxes', { method: 'POST', expected: 201, body: { prefix: `rel${Date.now().toString(36)}`, domain } })).data;
    messageId = (await ingest(box.address, forwarded(box.address, '482913'))).data.message_id;
    const detail = (await request(`/api/v1/messages/${messageId}`)).data;
    assert.equal(detail.extraction.status, 'ok'); assert.equal(detail.extraction.code, '482913');
    return { rule: detail.extraction.rule, confidence: detail.extraction.confidence };
  });
  await check('发件人黑名单拒收，且不会为未登记地址建档', async () => {
    const blocked = `blocked-${randomUUID().slice(0, 8)}.example`;
    const created = (await request('/api/v1/sender-filters', { method: 'POST', expected: 201, body: { action: 'block', sender: `@${blocked}` } })).data;
    cleanup.filters.push(created.id);
    const rejected = await ingest(box.address, plain(`x@${blocked}`, box.address, 'code 111111'), 422);
    assert.equal(rejected.data.code, 'sender_rejected');
    const fresh = `new${Date.now().toString(36)}@${domain}`;
    await ingest(fresh, plain(`x@${blocked}`, fresh, 'code 111111'), 422);
    assert.equal(sql(`SELECT count(*) AS n FROM vv_mailboxes WHERE address='${fresh}'`)[0].n, 0);
    await request(`/api/v1/sender-filters/${created.id}`, { method: 'DELETE' }); cleanup.filters.pop();
  });
  await check('删除单封后 404，重投同一原文不复活', async () => {
    await request(`/api/v1/messages/${messageId}`, { method: 'DELETE' });
    await request(`/api/v1/messages/${messageId}`, { expected: 404 });
    const again = await ingest(box.address, forwarded(box.address, '482913'));
    assert.equal(again.data.message_id, messageId);
    await request(`/api/v1/messages/${messageId}`, { expected: 404 });
    assert.ok(sql(`SELECT deleted_at FROM vv_messages WHERE id='${messageId}'`)[0].deleted_at !== null);
  });
  await check('预置规则可停用并恢复启用', () => checkGithubRule(request));
  await check('登出后会话 401', async () => {
    await request('/auth/logout', { method: 'POST' });
    await request('/api/v1/mailboxes', { expected: 401 });
    cookie = '';
  });
} finally {
  if (cookie) {
    for (const id of cleanup.filters) await request(`/api/v1/sender-filters/${id}`, { method: 'DELETE' }).catch(() => {});
    await request('/auth/logout', { method: 'POST' }).catch(() => {});
  } else if (cleanup.filters.length) evidence.cleanup_pending = cleanup.filters.length;
  evidence.passed = evidence.checks.length > 0 && evidence.checks.every(c => c.passed);
  await writeFile(output, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ passed: evidence.passed, checks: evidence.checks.map(c => `${c.passed ? 'ok' : 'FAIL'} ${c.name}`) }, null, 1));
}
