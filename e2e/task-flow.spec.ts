import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// The owner's core task: get an address, wait for the mail, copy the code.
// Mail is delivered through the local Email Routing simulator, never by refresh.
let client = 150;
test.use({ permissions: ['clipboard-read', 'clipboard-write'] });
test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': `198.51.100.${client++}` });
  await page.goto('/domain');
  await page.getByLabel('所有者密码').fill('local-e2e-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
});
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
async function deliver(page: Page, to: string, body: string) {
  const raw = `From: Acme <no-reply@acme.example>\r\nTo: ${to}\r\nSubject: Your Acme code\r\nMessage-ID: <${crypto.randomUUID()}@acme.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\n${body}\r\n`;
  const response = await page.request.post(`/cdn-cgi/handler/email?from=no-reply@acme.example&to=${encodeURIComponent(to)}`, { data: raw });
  expect(response.ok()).toBe(true);
}
test('新建地址即复制；来信自动出现；列表行一键复制验证码，不必打开邮件', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  const address = page.locator('.mailbox-address');
  // Wait until the header switches from the seeded mailbox to the new random one.
  await expect(address).not.toHaveText('personal@example.test');
  await expect(address).toContainText('@');
  const value = (await address.textContent())!.trim();
  await expect.poll(() => clipboard(page)).toBe(value);
  await expect(page.getByRole('status').filter({ hasText: '新邮件自动显示' })).toBeVisible();
  await expect(page.getByText('正在等待来信，新邮件会自动出现。')).toBeVisible();
  await deliver(page, value, 'Your verification code is 731905.');
  // No refresh click: the 5 s poll brings it in.
  const chip = page.getByRole('button', { name: /^复制验证码 731905/ });
  await expect(chip).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.reader-empty')).toBeVisible(); // arrival never replaces the reader
  await chip.click();
  await expect.poll(() => clipboard(page)).toBe('731905');
  await page.getByRole('button', { name: '复制地址', exact: true }).first().click();
  await expect.poll(() => clipboard(page)).toBe(value);
  // The reader's copy speaks the same language as the row chip: tool button, countdown bar, green 已复制.
  await page.locator('.mail-row').filter({ hasText: 'Your Acme code' }).click();
  const block = page.locator('.verification');
  await expect(block.locator('.verification-code')).toHaveText('731905');
  await expect(block.locator('.code-chip-bar')).toHaveCount(1);
  await block.getByRole('button', { name: '复制', exact: true }).click();
  await expect(block.getByRole('button', { name: '已复制', exact: true })).toBeVisible();
  await expect(block).toHaveClass(/done/);
  await expect.poll(() => clipboard(page)).toBe('731905');
});
test('侧栏：地址搜索、未读数、按最近来信排序', async ({ page }) => {
  for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf']) {
    await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' }).click();
    await page.getByLabel('邮箱前缀').fill(`flow${name}`);
    await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
    await expect(page.locator('.mailbox-address')).toHaveText(`flow${name}@example.test`);
  }
  await deliver(page, 'flowcharlie@example.test', 'code 482913');
  await page.reload();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
  const sidebar = page.locator('.mail-sidebar');
  const charlie = sidebar.getByRole('button').filter({ hasText: 'flowcharlie@example.test' });
  await expect(charlie.locator('.unread-count')).toHaveText(/^1/);
  // Most recently written-to first among domain mailboxes.
  await expect(sidebar.locator('.mailbox-item').first()).toContainText('flowcharlie@example.test');
  await sidebar.getByPlaceholder('搜索地址').fill('delta');
  await expect(sidebar.getByRole('button').filter({ hasText: 'flowdelta@example.test' })).toBeVisible();
  await expect(sidebar.getByRole('button').filter({ hasText: 'flowecho@example.test' })).toHaveCount(0);
});
test('2FA：TOTP 一次点击取码并复制；HOTP 复制不会推进计数器', async ({ page }) => {
  await page.getByRole('button', { name: '2FA', exact: true }).click();
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill('flow@acme.example');
  await page.getByRole('dialog').getByLabel('服务商').fill('Flow TOTP');
  await page.getByLabel('Base32 secret').fill('JBSWY3DPEHPK3PXP');
  await page.getByRole('button', { name: '保存验证器', exact: true }).click();
  const totp = page.locator('.otp-entry').filter({ hasText: 'Flow TOTP' });
  await totp.getByRole('button', { name: '复制', exact: true }).click();
  await expect(totp.locator('.otp-code')).toHaveText(/^\d{6}$/);
  await expect.poll(() => clipboard(page)).toBe((await totp.locator('.otp-code').textContent())!.trim());
  await expect(totp.getByRole('button', { name: '显示当前码', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  await page.getByRole('combobox', { name: '类型', exact: true }).selectOption('hotp');
  await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill('flow-hotp@acme.example');
  await page.getByRole('dialog').getByLabel('服务商').fill('Flow HOTP');
  await page.getByLabel('Base32 secret').fill('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  await page.getByRole('button', { name: '保存验证器', exact: true }).click();
  const hotp = page.locator('.otp-entry').filter({ hasText: 'Flow HOTP' });
  await expect(hotp.getByRole('button', { name: '复制', exact: true })).toBeDisabled();
  await expect(hotp).toContainText('下一计数 0');
});
test('2FA：搜索后回车直接复制第一个匹配项，↑↓ 切换目标；重复 secret 被拦下并可坚持保存', async ({ page }) => {
  await page.getByRole('button', { name: '2FA', exact: true }).click();
  for (const [name, issuer, secret] of [['one@acme.example', 'Alpha', 'KRSXG5BAMFWHA2DB'], ['two@acme.example', 'Beta', 'KRSXG5BAMJSXIYI']]) {
    await page.getByRole('button', { name: '添加验证器', exact: true }).click();
    await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill(name);
    await page.getByRole('dialog').getByLabel('服务商').fill(issuer);
    await page.getByLabel('Base32 secret').fill(secret);
    await page.getByRole('button', { name: '保存验证器', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
  }
  const search = page.getByPlaceholder('搜索服务商、账户名或备注');
  await expect(page.locator('.otp-search-hint')).toContainText('搜索后按回车');
  await search.fill('acme');
  await expect(page.locator('.otp-search-hint')).toContainText('回车复制「Alpha」');
  await expect(page.locator('.otp-entry.is-target')).toContainText('one@acme.example');
  await search.press('ArrowDown');
  await expect(page.locator('.otp-search-hint')).toContainText('回车复制「Beta」');
  await search.press('Enter');
  const beta = page.locator('.otp-entry').filter({ hasText: 'Beta' });
  await expect(beta.locator('.otp-code')).toHaveText(/^\d{6}$/);
  await expect.poll(() => clipboard(page)).toBe((await beta.locator('.otp-code').textContent())!.trim());
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(page.locator('.otp-entry.is-target')).toHaveCount(0);
  // Same secret as Alpha: refused with the existing entry's name; "仍要保存" keeps both.
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill('copy@acme.example');
  await page.getByRole('dialog').getByLabel('服务商').fill('Gamma');
  await page.getByLabel('Base32 secret').fill('krsxg5bamfwha2db');
  await page.getByRole('button', { name: '保存验证器', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Alpha · one@acme.example');
  // Other tests in this batch may have added entries too: compare counts relatively.
  const entries = page.locator('.otp-entry'), before = await entries.count();
  await page.getByRole('dialog').getByRole('button', { name: '仍要保存', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(entries).toHaveCount(before + 1);
  // Import preview marks the duplicate and skips it by default.
  await page.getByRole('button', { name: '导入 / 扫码图片', exact: true }).click();
  await page.getByLabel('或粘贴导入内容').fill('otpauth://totp/Alpha:again@acme.example?secret=KRSXG5BAMFWHA2DB&issuer=Alpha\notpauth://totp/Fresh:new@acme.example?secret=MFRGGZDFMZTWQ2LK&issuer=Fresh');
  await page.getByRole('button', { name: '脱敏预览', exact: true }).click();
  await expect(page.locator('.import-preview li.is-duplicate')).toHaveCount(1);
  await expect(page.locator('.import-preview')).toContainText('默认跳过');
  await expect(page.locator('.import-preview li.is-duplicate .duplicate-note')).toHaveClass(/existing/);
  await expect(page.locator('.import-preview li.is-duplicate')).toContainText('你已经有这个了');
  await page.getByRole('button', { name: '确认导入 1 项', exact: true }).click();
  await expect(page.locator('.import-preview')).toContainText('已跳过');
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(entries).toHaveCount(before + 2);
});

// Round 2: external sources, API keys, audit, login authenticator.
async function reauthenticate(page: Page) {
  const dialog = page.getByRole('dialog', { name: '确认所有者密码' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('当前密码').fill('local-e2e-password');
  const verified = page.waitForResponse(r => r.url().endsWith('/auth/reauth') && r.request().method() === 'POST');
  await dialog.getByRole('button', { name: '验证并继续', exact: true }).click();
  expect(await (await verified).json()).toMatchObject({ status: 'ok', method: 'password' });
}
const graphBox = (id: string, address: string, state: string) => ({ id, source: 'outlook_graph', address, name: address, status: state, auth_status: state, read_status: state, enabled: 1, deleted_at: null, unread: 0, last_received_at: null, created_at: 0 });
test('外部账号：状态合并成一行；授权失效时侧栏标红并可直接重新导入凭据', async ({ page }) => {
  await page.route('**/api/v1/mailboxes?source=outlook_graph*', route => route.fulfill({ json: { items: [graphBox('fx-ok', 'alice@outlook.example', 'ready'), graphBox('fx-bad', 'bob@outlook.example', 'authorization_expired')] } }));
  await page.route('**/api/v1/mailboxes/fx-*/messages*', route => route.fulfill({ json: { items: [], next_cursor: null, server_time: new Date().toISOString() } }));
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Outlook Graph', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '连接正常' })).toBeVisible();
  await expect(page.getByText('令牌：', { exact: false })).toHaveCount(0);
  const bob = page.locator('.mail-sidebar').getByRole('button', { name: /^bob@outlook\.example/ });
  await expect(bob).toContainText('授权失效，需要重新导入凭据'); // sr-only text behind the red dot
  await bob.click();
  await expect(page.getByRole('status').filter({ hasText: '授权失效，需要重新导入凭据' })).toBeVisible();
  // The empty list repeats the problem where the mail would be, with the same next step.
  const empty = page.locator('.empty-list');
  await expect(empty.getByRole('heading')).toHaveText('授权失效，需要重新导入凭据');
  await expect(empty).toContainText('取件不会成功');
  await expect(page.getByRole('button', { name: '重新导入凭据', exact: true })).toHaveCount(2);
  await empty.getByRole('button', { name: '重新导入凭据', exact: true }).click();
  await expect(page.getByText('粘贴 bob@outlook.example 的新凭据，确认时会覆盖旧凭据。')).toBeVisible();
});
test('外部来源没有账号时只保留引导，不显示一排禁用控件', async ({ page }) => {
  await page.route('**/api/v1/mailboxes?source=imap*', route => route.fulfill({ json: { items: [] } }));
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'IMAP', exact: true }).click();
  await expect(page.getByRole('heading', { name: '从第一个邮箱开始' })).toBeVisible();
  await expect(page.getByRole('button', { name: '取件', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查找', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '测试连接', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '导出账号', exact: true })).toBeDisabled();
});
test('API Key：作用域有中文说明；创建后可复制 Key 和调用示例；列表显示到期信息', async ({ page }) => {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'API', exact: true }).click();
  await expect(page).toHaveURL(/\/developer$/);
  await expect(page.getByRole('checkbox', { name: /^读取邮件和验证码\s*mail:read$/ })).toBeChecked();
  await page.getByLabel('名称').fill('task-flow key');
  await page.getByRole('button', { name: '创建 Key', exact: true }).click();
  await reauthenticate(page);
  await page.getByRole('button', { name: '复制 Key', exact: true }).click();
  await expect.poll(() => clipboard(page)).toMatch(/^vv_[a-f\d]{64}$/);
  const key = await clipboard(page);
  await expect(page.locator('pre.usage')).toContainText(`Authorization: Bearer ${key}`);
  await expect(page.locator('pre.usage')).toContainText('/api/v1/code?address=');
  await page.getByRole('button', { name: '复制示例', exact: true }).click();
  await expect.poll(() => clipboard(page)).toContain('curl -H');
  await expect(page.locator('.settings-list li').filter({ hasText: 'task-flow key' })).toContainText('不过期 · 全部邮箱');
  // Last use is recorded on every call; a fresh key says 从未使用.
  const item = page.locator('.settings-list li').filter({ hasText: 'task-flow key' });
  await expect(item.locator('.key-last-used')).toHaveText('从未使用');
  expect((await page.request.get('/api/v1/mailboxes', { headers: { Authorization: `Bearer ${key}` } })).ok()).toBe(true);
  await page.reload();
  await expect(page.locator('.settings-list li').filter({ hasText: 'task-flow key' }).locator('.key-last-used')).toContainText('最近使用');
});
test('日志：中文操作名，可加载更早的日志；按类别与失败筛选，分页沿用筛选', async ({ page }) => {
  const at = Date.now();
  const first = Array.from({ length: 100 }, (_, i) => ({ id: `a${i}`, actor: 'owner', action: i === 0 ? 'api_key.create' : 'login', resource: null, result: 'ok', created_at: at - i * 1000 }));
  const queries: string[] = [];
  await page.route('**/api/v1/audit*', route => {
    const url = new URL(route.request().url()); queries.push(url.search);
    if (url.searchParams.get('category') === 'export') return route.fulfill({ json: { items: [{ id: 'x1', actor: 'owner', action: 'otp.export', resource: null, result: url.searchParams.get('failed') === '1' ? 'denied' : 'ok', created_at: at - 7000 }] } });
    return route.fulfill({ json: { items: url.searchParams.has('before') ? [{ id: 'old', actor: 'owner', action: 'security.password.update', resource: null, result: 'ok', created_at: at - 500_000 }] : first } });
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '日志', exact: true }).click();
  await expect(page.locator('.settings-list li').first()).toContainText('创建 API Key');
  await expect(page.locator('.settings-list li').first()).toContainText('所有者 · 成功');
  await page.getByRole('button', { name: '加载更早的日志', exact: true }).click();
  await expect(page.locator('.settings-list li')).toHaveCount(101);
  await expect(page.locator('.settings-list li').last()).toContainText('更改密码');
  await expect(page.getByRole('button', { name: '加载更早的日志', exact: true })).toHaveCount(0);
  // Filter by category, then only failures; the request carries both and the list follows.
  await page.getByLabel('日志类别', { exact: true }).selectOption('export');
  await expect(page.locator('.settings-list li')).toHaveCount(1);
  await expect(page.locator('.settings-list li').first()).toContainText('导出 2FA');
  await page.getByLabel('只看失败与拒绝', { exact: true }).check();
  await expect(page.locator('.settings-list li').first()).toContainText('已拒绝');
  expect(queries.at(-1)).toBe('?category=export&failed=1');
});
test('登录验证器：设置时显示本地生成的二维码，密钥可复制（不确认启用）', async ({ page }) => {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '安全', exact: true }).click();
  await page.getByRole('button', { name: '设置登录验证器', exact: true }).click();
  await reauthenticate(page);
  const img = page.getByRole('img', { name: '登录验证器二维码' });
  await expect(img).toBeVisible();
  expect(await img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  await page.getByRole('button', { name: '复制密钥', exact: true }).click();
  await expect.poll(() => clipboard(page)).toMatch(/^[A-Z2-7]{32}$/);
});

// Round 3: next step when no code is found, 2FA entry, sensitive-dialog fields, expiry presets.
test('没识别出验证码时可以“用这封邮件写规则”，规则页带上发件人和这封邮件', async ({ page }) => {
  await page.locator('.mail-sidebar').getByRole('button', { name: /^personal@example\.test/ }).click();
  await page.locator('.mail-row').filter({ hasText: '新的设备登录提醒' }).click();
  await expect(page.getByText('未识别到验证码或验证链接。', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '用这封邮件写规则', exact: true }).click();
  await expect(page).toHaveURL(/\/rules$/);
  const dialog = page.getByRole('dialog', { name: '添加提取规则' });
  await expect(dialog.getByLabel('发件人条件')).toHaveValue('noreply@github.example');
  await expect(dialog.getByText('“测试草稿”会用这封邮件：', { exact: false })).toContainText('新的设备登录提醒');
  await dialog.getByRole('button', { name: '测试草稿', exact: true }).click();
  await expect(dialog.getByRole('region', { name: '草稿测试结果' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.rule-testing .test-mail')).toContainText('新的设备登录提醒');
  await expect(page.getByLabel('使用已归档邮件')).toBeChecked();
});
test('添加验证器：粘贴 otpauth 链接自动填表；验证后查看密钥，5 分钟内导出不再重复询问', async ({ page }) => {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '2FA', exact: true }).click();
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  // A secret no other test in this batch uses, so the duplicate guard stays out of the way.
  await page.getByLabel('Base32 secret').fill('otpauth://totp/Paste%20Co:paste%40example.test?secret=obqx%20g2lm%20mnswy3dp&issuer=Paste%20Co&digits=8');
  await expect(page.getByText('已从链接填入账户、服务和参数')).toBeVisible();
  await expect(page.getByRole('dialog').getByLabel('账户名', { exact: true })).toHaveValue('paste@example.test');
  await expect(page.getByRole('dialog').getByLabel('服务商')).toHaveValue('Paste Co');
  await expect(page.getByLabel('Base32 secret')).toHaveValue('OBQXG2LMMNSWY3DP');
  await expect(page.getByLabel('位数')).toHaveValue('8'); // non-default, so the advanced section opened
  await page.getByRole('button', { name: '保存验证器', exact: true }).click();
  const entry = page.locator('.otp-entry').filter({ hasText: 'paste@example.test' });
  await expect(entry).toContainText('8 位');
  // Viewing secret requires verification even right after login; shows QR and Base32 secret.
  await entry.getByRole('button', { name: '查看密钥 · paste@example.test', exact: true }).click();
  const verify = page.getByRole('dialog', { name: '确认所有者密码' });
  await expect(verify).toBeVisible();
  await verify.getByLabel('当前密码').fill('local-e2e-password');
  await verify.getByRole('button', { name: '验证并继续', exact: true }).click();
  const secretDialog = page.getByRole('dialog', { name: '验证器密钥' });
  await expect(secretDialog).toContainText('OBQXG2LMMNSWY3DP');
  await expect(secretDialog.getByRole('img', { name: '验证器二维码' })).toHaveAttribute('src', /^data:image\/png;base64,/);
  await secretDialog.getByRole('button', { name: '复制密钥', exact: true }).click();
  await expect.poll(() => clipboard(page)).toBe('OBQXG2LMMNSWY3DP');
  await secretDialog.getByRole('button', { name: '关闭', exact: true }).click();
  // Within the 5-minute window, export runs without re-prompting.
  await page.getByLabel('选择 paste@example.test', { exact: true }).check();
  await page.getByRole('button', { name: /^导出所选/ }).click();
  const dialog = page.getByRole('dialog', { name: '导出所选验证器' });
  await expect(dialog.getByLabel('当前密码', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel(/登录动态码/)).toHaveCount(0);
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '导出', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('v-verify-otp.txt');
});
test('导入验证器：截图后直接粘贴二维码图片即可识别', async ({ page }) => {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '2FA', exact: true }).click();
  await page.getByRole('button', { name: '导入 / 扫码图片', exact: true }).click();
  await expect(page.getByText('截图后直接按 Ctrl+V', { exact: false })).toBeVisible();
  const png = (await readFile('e2e/fixtures/otp.png')).toString('base64');
  await page.evaluate(async b64 => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), data = new DataTransfer();
    data.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, png);
  await expect(page.getByLabel('或粘贴导入内容')).toHaveValue(/^otpauth:\/\/totp\//);
});
test('导出账号凭据需要验证：启用登录验证器时只问动态码，未启用时问密码，验证后自动继续', async ({ page }) => {
  await page.route('**/api/v1/mailboxes?source=outlook_graph*', route => route.fulfill({ json: { items: [graphBox('fx-ok', 'alice@outlook.example', 'ready')] } }));
  await page.route('**/api/v1/mailboxes/fx-*/messages*', route => route.fulfill({ json: { items: [], next_cursor: null, server_time: new Date().toISOString() } }));
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Outlook Graph', exact: true }).click();
  let exports = 0;
  // First export answers reauth_required, the retry succeeds.
  await page.route('**/api/v1/outlook/export', route => route.fulfill(exports++ === 0
    ? { status: 403, json: { status: 'error', error: { code: 'reauth_required', message: '请重新验证身份' } } }
    : { json: { format: 'four-field-txt', text: 'alice@outlook.example----p----c----r' } }));
  await page.route('**/api/v1/security', route => route.fulfill({ json: { totp_enabled: true } }));
  let reauthBody: unknown;
  await page.route('**/auth/reauth', route => { reauthBody = route.request().postDataJSON(); return route.fulfill({ json: { status: 'ok', method: 'totp' } }); });
  await page.getByRole('button', { name: '导出账号', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('dialog', { name: '导出账号凭据' }).getByRole('button', { name: '下载', exact: true }).click();
  const verify = page.getByRole('dialog', { name: '输入登录动态码' });
  await expect(verify.getByLabel(/登录动态码/)).toBeVisible();
  await expect(verify.getByLabel('当前密码')).toHaveCount(0);
  await verify.getByLabel(/登录动态码/).fill('123456');
  await verify.getByRole('button', { name: '验证并继续', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('v-verify-graph-credentials.txt');
  expect(reauthBody).toEqual({ totp: '123456' });
  expect(exports).toBe(2);
});
test('创建邮箱：有效期快捷选项填入本地时间', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' }).click();
  const dialog = page.getByRole('dialog', { name: '创建域名邮箱' });
  await dialog.getByRole('group', { name: '快捷有效期' }).getByRole('button', { name: '1 天', exact: true }).click();
  const value = await dialog.getByLabel('地址过期时间').inputValue();
  expect(value).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
  expect(Math.abs(new Date(value).getTime() - (Date.now() + 86400_000))).toBeLessThan(120_000);
  await dialog.getByRole('button', { name: '不过期', exact: true }).click();
  await expect(dialog.getByLabel('地址过期时间')).toHaveValue('');
});
test('2FA：收藏分组置顶、编辑收藏项不污染新建表单、导入预览勾选子集', async ({ page }) => {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '2FA', exact: true }).click();
  await page.getByRole('button', { name: '导入 / 扫码图片', exact: true }).click();
  await page.getByLabel('或粘贴导入内容').fill([
    'otpauth://totp/SubA:a@example.test?secret=KNQW4ZDBNZTXG43F&issuer=SubA',
    'otpauth://totp/SubB:b@example.test?secret=NBSWY3DPFQQHO33S&issuer=SubB'
  ].join('\n'));
  await page.getByRole('button', { name: '脱敏预览', exact: true }).click();
  const previewDialog = page.getByRole('dialog', { name: '导入验证器' });
  await previewDialog.locator('.import-preview li').filter({ hasText: 'SubB' }).getByRole('checkbox').uncheck();
  await previewDialog.getByRole('button', { name: '确认导入 1 项', exact: true }).click();
  await previewDialog.getByRole('button', { name: '完成', exact: true }).click();
  const subA = page.locator('.otp-entry').filter({ hasText: 'a@example.test' });
  await expect(subA).toBeVisible();
  await expect(page.locator('.otp-entry').filter({ hasText: 'b@example.test' })).toHaveCount(0);
  await subA.getByRole('button', { name: '收藏 a@example.test', exact: true }).click();
  const favSection = page.locator('.otp-section[aria-label="收藏"]');
  await expect(favSection).toBeVisible();
  await expect(favSection.locator('.otp-entry').filter({ hasText: 'a@example.test' })).toBeVisible();
  await expect(subA.getByRole('button', { name: '取消收藏 a@example.test', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // Opening edit on a favorited entry and cancelling must not leave is_favorite=true on a new entry.
  await subA.getByRole('button', { name: '编辑', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '编辑验证器' })).toBeHidden();
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  const addDialog = page.getByRole('dialog', { name: '添加验证器' });
  await addDialog.getByLabel('账户名', { exact: true }).fill('c@example.test');
  await addDialog.getByLabel('服务商').fill('SubC');
  await addDialog.getByLabel('Base32 secret').fill('ORUGS4ZANFZSAYJA');
  await addDialog.getByRole('button', { name: '保存验证器', exact: true }).click();
  const subC = page.locator('.otp-entry').filter({ hasText: 'c@example.test' });
  await expect(subC).toBeVisible();
  await expect(subC.getByRole('button', { name: '收藏 c@example.test', exact: true })).toHaveAttribute('aria-pressed', 'false');
});

// ISSUE-004: two native clicks in one JS task, before Vue can flush :disabled.
async function submitTwice(page: Page, button: string, path: string, needsReauth = false) {
  const submit = page.getByRole('button', { name: button, exact: true });
  await expect(submit).toBeEnabled();
  const statuses: Promise<number | undefined>[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith(path)) {
      statuses.push(request.response().then(response => response?.status()));
    }
  });
  const created = page.waitForResponse(response =>
    response.request().method() === 'POST' && response.url().endsWith(path) && response.status() === 201);
  await submit.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
  if (needsReauth) await reauthenticate(page);
  const response = await created;
  expect(await Promise.all(statuses)).toEqual(needsReauth ? [403, 201] : [201]);
  return response;
}

for (const verified of [true, false]) {
  test(`ISSUE-004 创建 Key 同帧双击只生成一个可见凭据（${verified ? '重验有效期内' : '需重验'}）`, async ({ page }) => {
    await page.getByRole('button', { name: 'API', exact: true }).click();
    const name = page.getByLabel('名称', { exact: true });
    if (verified) {
      await name.fill('First key');
      await page.getByRole('button', { name: '创建 Key', exact: true }).click();
      await reauthenticate(page);
      await expect(page.getByText('First key', { exact: true })).toBeVisible();
    }
    const label = verified ? 'DupKey Demo' : 'DupKey Reauth';
    await name.fill(label);
    await expect(page.getByRole('checkbox', { name: /mail:read/ })).toBeChecked();
    const created = await submitTwice(page, '创建 Key', '/api/v1/api-keys', !verified);
    await expect(page.locator('.settings-list li').filter({ hasText: label })).toHaveCount(1);
    const shown = await page.locator('.secret-once .secret-row code').innerText();
    expect(shown.length > 0 && shown === (await created.json()).key).toBe(true);
  });
}

test('ISSUE-004 保存规则同帧双击只添加一条规则', async ({ page }) => {
  await page.getByRole('button', { name: '提取规则', exact: true }).click();
  await page.getByRole('button', { name: '添加规则', exact: true }).click();
  await page.getByLabel('规则名称', { exact: true }).fill('Single PIN');
  await submitTwice(page, '保存规则', '/api/v1/rules');
  await expect(page.locator('.rules-all > li').filter({ hasText: 'Single PIN' })).toHaveCount(1);
});

test('ISSUE-004 添加过滤同帧双击只添加一条黑名单', async ({ page }) => {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '发件人过滤' }).click();
  await page.getByLabel('发件人', { exact: true }).fill('once@example.test');
  await submitTwice(page, '添加过滤', '/api/v1/sender-filters');
  await expect(page.locator('.settings-list li').filter({ hasText: 'once@example.test' })).toHaveCount(1);
});

test('ISSUE-004 保存验证器同帧双击只创建一次，关窗后无重复密钥错误', async ({ page }) => {
  await page.getByRole('button', { name: '2FA', exact: true }).click();
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加验证器' });
  await dialog.getByLabel('账户名', { exact: true }).fill('once@example.test');
  await dialog.getByLabel('服务商').fill('Once');
  await dialog.getByLabel('Base32 secret').fill('ONUW4Z3MMUWXIZLT');
  await submitTwice(page, '保存验证器', '/api/v1/otp/entries');
  await expect(dialog).toBeHidden();
  await expect(page.locator('.otp-entry').filter({ hasText: 'once@example.test' })).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
