import { ownerApi } from './owner-api';
import { setTheme } from './theme';
import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// PRD 4.10 / docs/design/fronted.md: sidebar management and
// select mode, batch policy/export, folder switch, URL import/export, 2FA by
// provider, API page, settings tabs, password change.
let client = 200;
test.use({ permissions: ['clipboard-read', 'clipboard-write'] });
test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': `198.51.100.${client++}` });
  await page.goto('/domain');
  await page.getByLabel('所有者密码').fill('local-e2e-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
});
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name, exact: true }).click();
const sidebar = (page: Page) => page.locator('.mail-sidebar');

test('左栏顺序：管理操作在地址列表上方，显示历史连接在列表下方；删除与清空在中间栏搜索上方', async ({ page }) => {
  const y = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!.y;
  const manage = page.getByRole('group', { name: '邮箱管理' });
  const history = page.getByRole('checkbox', { name: '显示历史连接' });
  const addresses = sidebar(page).getByRole('button', { name: /@example\.test/ });
  await expect(addresses.first()).toBeVisible();
  for (const row of await addresses.all()) {
    expect(await y(manage)).toBeLessThan(await y(row));
    expect(await y(row)).toBeLessThan(await y(history));
  }
  await expect(page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' })).toBeVisible();
  await expect(sidebar(page).getByRole('button', { name: '邮箱策略', exact: true })).toBeVisible();
  await expect(sidebar(page).getByRole('button', { name: /导出/ })).toHaveCount(0); // domain: create + policy only
  const actions = page.getByRole('group', { name: '当前邮箱' });
  await expect(actions.getByRole('button', { name: '清空历史邮件…', exact: true })).toBeVisible();
  await expect(actions.getByRole('button', { name: '删除此邮箱…', exact: true })).toBeVisible();
  expect(await y(actions)).toBeLessThan(await y(page.locator('.search-form')));
  expect(await y(actions)).toBeGreaterThan(await y(page.locator('.mailbox-address')));
});

test('域名邮箱：选择两个地址后批量停用，只改动选中的项', async ({ page }) => {
  const api = await ownerApi(page);
  const ids: string[] = [];
  try {
    for (const prefix of ['policyone', 'policytwo', 'policycontrol']) {
      ids.push((await api('/mailboxes', 'POST', { prefix })).id);
    }
    await page.reload();
    const selectPair = async () => {
      await sidebar(page).getByRole('button', { name: '选择', exact: true }).click();
      for (const name of [/^policyone@/, /^policytwo@/]) await sidebar(page).getByRole('button', { name }).click();
    };
    await selectPair();
    await expect(page.getByRole('toolbar', { name: '批量选择' })).toContainText('已选 2 个');
    await sidebar(page).getByRole('button', { name: /^邮箱策略\s*2$/ }).click();
    const dialog = page.getByRole('dialog', { name: '批量邮箱策略（2 个）' });
    await expect(dialog.getByRole('combobox', { name: /^新邮件有效期/ })).toHaveValue('keep');
    // Nothing changed yet: the save button says so and is disabled.
    await expect(dialog.getByRole('button', { name: '尚无改动', exact: true })).toBeDisabled();
    await dialog.getByLabel('收件或取件').selectOption('0');
    await expect(dialog.getByRole('button', { name: '保存 1 项改动', exact: true })).toBeEnabled();
    // Touching the expiry field counts as a change; the inline "恢复为不修改" takes it back.
    await dialog.getByRole('button', { name: '1 小时', exact: true }).click();
    await expect(dialog.getByRole('button', { name: '保存 2 项改动', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: '恢复为不修改', exact: true }).click();
    await dialog.getByRole('button', { name: '保存 1 项改动', exact: true }).click();
    await expect(page.getByText('已更新 2 个邮箱的策略')).toBeVisible();
    for (const name of [/^policyone@/, /^policytwo@/]) await expect(sidebar(page).getByRole('button', { name })).toContainText('已停用');
    await expect(page.getByRole('toolbar', { name: '批量选择' })).toHaveCount(0); // select mode ends after saving
    const states = async () => {
      const { items } = await api('/mailboxes?source=domain');
      return ids.map(id => items.find((row: { id: string }) => row.id === id)?.enabled);
    };
    expect(await states()).toEqual([0, 0, 1]);
    await expect(sidebar(page).getByRole('button', { name: /^policycontrol@/ })).not.toContainText('已停用');
    await selectPair();
    await sidebar(page).getByRole('button', { name: /^邮箱策略\s*2$/ }).click();
    await page.getByRole('dialog').getByLabel('收件或取件').selectOption('1');
    await page.getByRole('dialog').getByRole('button', { name: '保存 1 项改动', exact: true }).click();
    await expect(sidebar(page).getByRole('button', { name: /^policyone@/ })).not.toContainText('已停用');
    expect(await states()).toEqual([1, 1, 1]);
  } finally {
    if (ids.length) await api('/mailboxes/delete', 'POST', { ids, history: 'delete' });
  }
});

const graphBox = (id: string, address: string) => ({ id, source: 'outlook_graph', address, name: address, status: 'ready', auth_status: 'ready', read_status: 'ready', enabled: 1, deleted_at: null, unread: 0, last_received_at: null, created_at: 0 });
test('Graph：标题即文件夹切换（默认全部邮件）；选择后批量导出账号', async ({ page }) => {
  await page.route('**/api/v1/mailboxes?source=outlook_graph*', route => route.fulfill({ json: { items: [graphBox('fx-a', 'a@outlook.example'), graphBox('fx-b', 'b@outlook.example')] } }));
  const folders: string[] = [];
  await page.route('**/api/v1/mailboxes/fx-*/messages*', route => { folders.push(new URL(route.request().url()).searchParams.get('folder') ?? ''); return route.fulfill({ json: { items: [], next_cursor: null, server_time: new Date().toISOString() } }); });
  let exported: unknown;
  await page.route('**/api/v1/outlook/export', route => { exported = route.request().postDataJSON(); return route.fulfill({ json: { format: 'four-field-txt', text: 'a\nb' } }); });
  await nav(page, 'Outlook Graph');
  const folder = page.getByRole('button', { name: /^文件夹/ });
  await expect(folder).toHaveAttribute('aria-haspopup', 'listbox');
  await expect(folder).toContainText('全部邮件');
  await expect(sidebar(page).getByRole('group', { name: '文件夹' })).toHaveCount(0); // no separate folder column
  // Keyboard path: open with ↓, move to 垃圾邮件, choose with Enter.
  await folder.focus(); await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('listbox', { name: '文件夹' })).toBeVisible();
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  await expect(page.getByRole('listbox', { name: '文件夹' })).toHaveCount(0);
  await expect(folder).toContainText('垃圾邮件');
  await expect(folder).toBeFocused();
  await expect.poll(() => folders.at(-1)).toBe('junkemail');
  await expect(sidebar(page).getByRole('button', { name: '导入账号', exact: true })).toBeVisible();
  await sidebar(page).getByRole('button', { name: '选择', exact: true }).click();
  await sidebar(page).getByRole('button', { name: /^a@outlook\.example/ }).click();
  await sidebar(page).getByRole('button', { name: /^b@outlook\.example/ }).click();
  await sidebar(page).getByRole('button', { name: /^导出账号\s*2$/ }).click();
  const dialog = page.getByRole('dialog', { name: '导出账号凭据' });
  await expect(dialog).toContainText('共 2 个');
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载', exact: true }).click();
  await download;
  expect(exported).toEqual({ ids: ['fx-a', 'fx-b'] });
});

test('URL 邮箱：添加来源里可以手动填写或导入 JSON；导入预览隐藏请求头值，导入后可导出', async ({ page }) => {
  await nav(page, 'URL 邮箱');
  await expect(sidebar(page).getByRole('button', { name: '导入来源', exact: true })).toHaveCount(0); // one entry point
  await sidebar(page).getByRole('button', { name: '添加来源', exact: true }).click();
  await page.getByRole('button', { name: '导入 JSON', exact: true }).click();
  const text = JSON.stringify({ items: [{ name: 'Imported URL', address: 'imported@url.example', config: { url: 'https://mail.example.com/api', headers: { Authorization: 'Bearer hidden-value' }, mapping: { subject: 'subject', text: 'text' } } }] });
  await page.getByLabel('或粘贴 JSON').fill(text);
  await page.getByRole('button', { name: '预览导入', exact: true }).click();
  await expect(page.locator('.import-preview')).toContainText('请求头 Authorization');
  await expect(page.locator('.import-preview')).not.toContainText('hidden-value');
  await page.getByRole('button', { name: '确认导入 1 个来源', exact: true }).click();
  await expect(page.getByText('已导入 · 尚未取件')).toBeVisible();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(sidebar(page).getByRole('button', { name: /^Imported URL/ })).toBeVisible();
  await expect(page.getByRole('group', { name: '当前邮箱' }).getByRole('button', { name: '编辑来源', exact: true })).toBeVisible();
  await sidebar(page).getByRole('button', { name: '导出来源', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('dialog', { name: '导出 URL 来源' }).getByRole('button', { name: '下载', exact: true }).click();
  const verify = page.getByRole('dialog', { name: '确认所有者密码' });
  await verify.getByLabel('当前密码').fill('local-e2e-password');
  await verify.getByRole('button', { name: '验证并继续', exact: true }).click();
  const file = JSON.parse(await readFile((await (await download).path())!, 'utf8'));
  expect(file.items[0]).toMatchObject({ name: 'Imported URL', config: { headers: { Authorization: 'Bearer hidden-value' } } });
});

test('API 页：与 2FA、规则同级；接口文档示例使用当前站点地址', async ({ page }) => {
  await nav(page, 'API');
  await expect(page.getByRole('heading', { name: 'API', exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: 'API 分类' }).getByRole('button', { name: '接口文档', exact: true }).click();
  await expect(page.getByRole('heading', { name: '鉴权' })).toBeVisible();
  const origin = new URL(page.url()).origin;
  await expect(page.locator('.docs-endpoint').first()).toContainText(`${origin}/api/v1/code?address=`);
  await page.locator('.docs-example button').first().click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(`${origin}/api/v1/code`);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'API', exact: true })).toBeVisible(); // /developer survives reload
});

test('设置：标签为有效期与保留、发件人过滤、安全、日志、数据库、维护、Worker 配置、外观与动效；立即清理在维护分页；没有 API Key', async ({ page }) => {
  await nav(page, '设置');
  const tabs = page.getByRole('navigation', { name: '设置分类' }).getByRole('button');
  await expect(tabs).toHaveText(['有效期与保留', '发件人过滤', '安全', '日志', '数据库', '维护', 'Worker 配置', '外观与动效']);
  // The retention tab is the form only; cleanup lives on its own tab (reachable from the inline link too).
  await expect(page.getByRole('heading', { name: '立即清理' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存设置', exact: true })).toBeVisible();
  await page.locator('.settings-section').getByRole('button', { name: '维护', exact: true }).click();
  await expect(page.getByRole('heading', { name: '定时清理' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '立即清理' })).toBeVisible();
  await expect(page.getByText('上次运行')).toBeVisible();
  await page.locator('.maintenance-list li').filter({ hasText: '删除旧日志' }).getByRole('button', { name: '删除…', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '删除旧日志' })).toContainText('90 天前');
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  await tabs.filter({ hasText: '数据库' }).click();
  await expect(page.getByText('结构已是最新')).toBeVisible();
  await expect(page.locator('.docs-table')).toContainText('vv_rules');
  await tabs.filter({ hasText: 'Worker 配置' }).click();
  await expect(page.getByRole('main')).toContainText('MASTER_KEY');
  await expect(page.getByRole('main')).toContainText('已配置');
  await expect(page.getByRole('main')).not.toContainText('1111111111111111'); // never the value
});

test('改密码：旧密码、新密码、确认新密码；不一致或旧密码错误时提示', async ({ page }) => {
  await nav(page, '设置');
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '安全', exact: true }).click();
  await page.getByLabel('旧密码').fill('local-e2e-password');
  await page.getByRole('textbox', { name: /^新密码/ }).fill('another-password-1');
  await page.getByLabel('确认新密码').fill('another-password-2');
  await page.getByRole('button', { name: '更新密码并退出其他会话', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('两次输入的新密码不一致');
  await page.getByLabel('旧密码').fill('wrong-old-password');
  await page.getByLabel('确认新密码').fill('another-password-1');
  await page.getByRole('button', { name: '更新密码并退出其他会话', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('旧密码错误');
});

test('改密码勾选一并撤销全部现有 API Key 后旧 Key 立即 401，并恢复测试密码', async ({ page }) => {
  await nav(page, 'API');
  await page.getByLabel('名称', { exact: true }).fill('RevokeOnPassChange');
  await page.getByRole('button', { name: '创建 Key', exact: true }).click();
  const verify = page.getByRole('dialog', { name: '确认所有者密码' });
  await verify.getByLabel('当前密码').fill('local-e2e-password');
  await verify.getByRole('button', { name: '验证并继续', exact: true }).click();
  const key = (await page.locator('.secret-once .secret-row code').textContent())!.trim();
  expect(key).toMatch(/^vv_/);
  expect((await page.request.get('/api/v1/mailboxes', { headers: { Authorization: `Bearer ${key}` } })).status()).toBe(200);
  await nav(page, '设置');
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '安全', exact: true }).click();
  const api = await ownerApi(page);
  let changed = false;
  async function submitPassword(temporary: boolean) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/v1/security/password') && r.request().method() === 'POST'),
      page.getByRole('button', { name: '更新密码并退出其他会话', exact: true }).click()
    ]);
    expect(response.status()).toBe(200);
    changed = temporary;
    expect(await response.json()).toMatchObject({ status: 'ok' });
  }
  try {
    await page.getByLabel('旧密码').fill('local-e2e-password');
    await page.getByRole('textbox', { name: /^新密码/ }).fill('temp-new-password-123');
    await page.getByLabel('确认新密码').fill('temp-new-password-123');
    await page.getByLabel('一并撤销全部现有 API Key').check();
    await submitPassword(true);
    await expect(page.getByText('密码已更新，其他会话已退出并已撤销全部 API Key', { exact: true })).toBeVisible();
    expect((await page.request.get('/api/v1/mailboxes', { headers: { Authorization: `Bearer ${key}` } })).status()).toBe(401);
    // Restore shared local E2E password so subsequent tests in this batch can log in.
    await page.getByLabel('旧密码').fill('temp-new-password-123');
    await page.getByRole('textbox', { name: /^新密码/ }).fill('local-e2e-password');
    await page.getByLabel('确认新密码').fill('local-e2e-password');
    await submitPassword(false);
    await expect(page.getByText('密码已更新，其他会话已退出', { exact: true })).toBeVisible();
  } finally {
    if (changed) await api('/security/password', 'POST', {
      current_password: 'temp-new-password-123', password: 'local-e2e-password'
    });
  }
});

test('主题开关：顶栏里圆钮在胶囊中上下、左右边距相等（不被顶栏按钮样式拉高）', async ({ page }) => {
  const toggle = page.getByRole('switch', { name: '深色模式', exact: true });
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    await expect.poll(() => toggle.evaluate((track, dark) => {
      const t = track.getBoundingClientRect();
      const k = track.querySelector('[aria-hidden="true"]')!.getBoundingClientRect();
      const top = k.top - t.top, bottom = t.bottom - k.bottom;
      const edge = dark ? t.right - k.right : k.left - t.left;
      return t.height === 30 && top > 0 && k.width === k.height &&
        Math.abs(top - bottom) < 0.5 && Math.abs(top - edge) < 0.5;
    }, theme === 'dark')).toBe(true);
  }
});

test('2FA：表头复选框全选当前筛选结果；添加后新条目被选中高亮并进入视野', async ({ page }) => {
  await nav(page, '2FA');
  // Distinct secrets: the same secret twice is refused (duplicate guard) unless explicitly kept.
  for (const [name, issuer, secret] of [['one@acme.example', 'Acme', 'ONSWG4TFOQQDC==='], ['two@acme.example', 'Acme', 'ONSWG4TFOQQDE==='], ['three@other.example', 'Other', 'ONSWG4TFOQQDG===']]) {
    await page.getByRole('button', { name: '添加验证器', exact: true }).click();
    await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill(name);
    await page.getByRole('dialog').getByLabel('服务商').fill(issuer);
    await page.getByRole('dialog').getByLabel('Base32 secret').fill(secret);
    await page.getByRole('button', { name: '保存验证器', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
  }
  // The entry saved last is highlighted and visible without scrolling by hand.
  const last = page.locator('.otp-entry').filter({ hasText: 'three@other.example' });
  await expect(last).toHaveClass(/just-added/);
  await expect(last).toBeInViewport();
  // 全选本页 respects the provider filter: only the two Acme entries are picked.
  await page.getByRole('button', { name: /^按服务商筛选/ }).click();
  await page.getByRole('option', { name: /^Acme/ }).click();
  await expect(page.locator('.otp-entry')).toHaveCount(2);
  await page.getByRole('checkbox', { name: '全选本页' }).check();
  await expect(page.getByRole('button', { name: /^导出所选/ })).toContainText('2');
  await expect(page.getByLabel('选择 one@acme.example')).toBeChecked();
  await expect(page.getByLabel('选择 two@acme.example')).toBeChecked();
  await page.getByRole('checkbox', { name: '全选本页' }).uncheck();
  await expect(page.getByRole('button', { name: /^导出所选/ })).toBeDisabled();
  // Adding an entry outside the active filter clears the filter so the new row is shown.
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill('four@third.example');
  await page.getByRole('dialog').getByLabel('服务商').fill('Third');
  await page.getByRole('dialog').getByLabel('Base32 secret').fill('ONSWG4TFOQQDI===');
  await page.getByRole('button', { name: '保存验证器', exact: true }).click();
  await expect(page.locator('.otp-entry').filter({ hasText: 'four@third.example' })).toHaveClass(/just-added/);
  await expect(page.getByRole('button', { name: /^按服务商筛选/ })).toContainText('全部服务商');
});

test('导入账号后打开第一个新账号；创建域名邮箱后该邮箱被选中并高亮', async ({ page }) => {
  await nav(page, 'Outlook Graph');
  await page.locator('.mail-sidebar:visible').getByRole('button', { name: '导入账号', exact: true }).click();
  await page.getByLabel('或粘贴账号').fill('newgraph@example.com----synthetic-password----client-id-123----synthetic-refresh');
  await page.getByRole('button', { name: '预览导入', exact: true }).click();
  await page.getByRole('button', { name: '确认导入 1 个账号' }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('newgraph@example.com');
  await expect(sidebar(page).getByRole('button', { name: /^newgraph@example\.com/ })).toHaveClass(/active/);
  await nav(page, '域名邮箱');
  await page.locator('.mail-sidebar:visible .new-mailbox').click();
  await page.getByLabel('邮箱前缀').fill('opennew');
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('opennew@example.test');
  const row = sidebar(page).getByRole('button', { name: /^opennew@example\.test/ });
  await expect(row).toHaveClass(/active/);
  await expect(row).toHaveClass(/just-added/);
});

test('侧栏未读数随已读状态即时变化：打开邮件、标为未读、批量标为已读', async ({ page }) => {
  // Deliver two mails to a fresh address so the badge starts at 2.
  await page.locator('.mail-sidebar:visible .new-mailbox').click();
  await page.getByLabel('邮箱前缀').fill('unreadbadge');
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('unreadbadge@example.test');
  for (const body of ['Your code is 111111.', 'Your code is 222222.']) {
    const raw = `From: Acme <no-reply@acme.example>\r\nTo: unreadbadge@example.test\r\nSubject: Badge test\r\nMessage-ID: <${crypto.randomUUID()}@acme.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\n${body}\r\n`;
    expect((await page.request.post('/cdn-cgi/handler/email?from=no-reply@acme.example&to=unreadbadge%40example.test', { data: raw })).ok()).toBe(true);
  }
  await page.reload();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
  const row = sidebar(page).getByRole('button', { name: /^unreadbadge@example\.test/ });
  const badge = row.locator('.unread-count');
  await expect(badge).toHaveText(/^2/);
  // After the reload the workspace may show another mailbox; open this one.
  await row.click();
  await expect(page.locator('.mailbox-address')).toHaveText('unreadbadge@example.test');
  await expect(page.locator('.mail-row')).toHaveCount(2);
  // Opening a mail marks it read: badge drops without any refresh.
  await page.locator('.mail-row').first().click();
  await expect(page.locator('.reader h1')).toHaveText('Badge test');
  await expect(badge).toHaveText(/^1/);
  // Mark it unread again: badge goes back up.
  await page.getByRole('button', { name: '标为未读', exact: true }).click();
  await expect(badge).toHaveText(/^2/);
  // Bulk mark both read: badge disappears.
  await page.locator('.mail-list-pane').getByRole('button', { name: '选择', exact: true }).click();
  await page.getByRole('button', { name: '全选本页', exact: true }).click();
  await page.getByRole('button', { name: '标为已读', exact: true }).click();
  await expect(badge).toHaveCount(0);
});

test('未读数记在操作时的邮箱上：打开邮件后立刻切到别的邮箱，只扣原邮箱的角标，且与服务器一致', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').click();
  await page.getByLabel('邮箱前缀').fill('badgerace');
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('badgerace@example.test');
  const raw = `From: Acme <no-reply@acme.example>\r\nTo: badgerace@example.test\r\nSubject: Race\r\nMessage-ID: <${crypto.randomUUID()}@acme.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\ncode 123456\r\n`;
  expect((await page.request.post('/cdn-cgi/handler/email?from=no-reply@acme.example&to=badgerace%40example.test', { data: raw })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
  const race = sidebar(page).getByRole('button', { name: /^badgerace@example\.test/ });
  const personal = sidebar(page).getByRole('button', { name: /^personal@example\.test/ });
  await expect(race.locator('.unread-count')).toHaveText(/^1/);
  const personalBefore = await personal.locator('.unread-count').textContent().catch(() => '0');
  await race.click();
  await expect(page.locator('.mail-row')).toHaveCount(1);
  // Hold the read-state PATCH so the mailbox switch happens while it is in flight.
  let release!: () => void; const held = new Promise<void>(r => { release = r; });
  await page.route('**/api/v1/messages/*', async route => { if (route.request().method() === 'PATCH') await held; await route.continue(); });
  await page.locator('.mail-row').first().click();
  await expect(page.locator('.reader h1')).toHaveText('Race');
  await personal.click();
  await expect(page.locator('.mailbox-address')).toHaveText('personal@example.test');
  release();
  // The PATCH is not cancelled by the switch: the mail is read on the server,
  // the badge left badgerace only, and a reload shows the same.
  await expect(race.locator('.unread-count')).toHaveCount(0);
  expect(await personal.locator('.unread-count').textContent().catch(() => '0')).toBe(personalBefore);
  await page.unroute('**/api/v1/messages/*');
  await page.reload();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
  await expect(sidebar(page).getByRole('button', { name: /^badgerace@example\.test/ }).locator('.unread-count')).toHaveCount(0);
});

test('URL 导入成功后用右上角关闭弹窗，新来源仍然出现并被打开', async ({ page }) => {
  await nav(page, 'URL 邮箱');
  await sidebar(page).getByRole('button', { name: '添加来源', exact: true }).click();
  await page.getByRole('button', { name: '导入 JSON', exact: true }).click();
  await page.getByLabel('或粘贴 JSON').fill(JSON.stringify({ name: 'Closed by X', address: 'closedx@url.example', config: { url: 'https://mail.example.com/api', mapping: { subject: 'subject', text: 'text' } } }));
  await page.getByRole('button', { name: '预览导入', exact: true }).click();
  await page.getByRole('button', { name: '确认导入 1 个来源', exact: true }).click();
  await expect(page.getByText('已导入 · 尚未取件')).toBeVisible();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('Closed by X');
});

test('会话失效：任何 401 回到登录面板并提示，重新登录后停在原页面', async ({ page, context }) => {
  // Let the page's own first request finish, or it (not the save below) meets the 401.
  const loaded = page.waitForResponse('**/api/v1/otp/entries');
  await nav(page, '2FA');
  await expect(page).toHaveURL(/\/otp$/);
  await (await loaded).finished();
  await context.clearCookies(); // the server will answer 401 to the next cookie request
  await page.getByRole('button', { name: '添加验证器', exact: true }).click();
  await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill('expired@acme.example');
  await page.getByLabel('Base32 secret').fill('ONSWG4TFOQQDK===');
  await page.getByRole('button', { name: '保存验证器', exact: true }).click();
  await expect(page.getByRole('heading', { name: '回到工作空间' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('登录已失效');
  await expect(page).toHaveURL(/\/otp$/);
  await page.getByLabel('所有者密码').fill('local-e2e-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '2FA 验证器' })).toBeVisible();
});

test('邮件列表键盘：↑↓ / j k 切换行，c 复制焦点行的验证码，Enter 打开；输入框内不拦截', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').click();
  await page.getByLabel('邮箱前缀').fill('keynav');
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('keynav@example.test');
  for (const [subject, code] of [['First', '111222'], ['Second', '333444']]) {
    const raw = `From: Acme <no-reply@acme.example>\r\nTo: keynav@example.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@acme.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\nYour verification code is ${code}.\r\n`;
    expect((await page.request.post('/cdn-cgi/handler/email?from=no-reply@acme.example&to=keynav%40example.test', { data: raw })).ok()).toBe(true);
  }
  await expect(page.locator('.mail-row')).toHaveCount(2, { timeout: 15_000 });
  await page.locator('.mail-rows').focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.mail-row').first()).toBeFocused(); // newest first
  await page.keyboard.press('j');
  await expect(page.locator('.mail-row').nth(1)).toBeFocused();
  await page.keyboard.press('c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('111222');
  await page.keyboard.press('Enter');
  await expect(page.locator('.reader h1')).toHaveText('First');
  await page.keyboard.press('k');
  await expect(page.locator('.mail-row').first()).toBeFocused();
  await page.locator('#subject-search').focus();
  await page.keyboard.type('jk');
  await expect(page.locator('#subject-search')).toHaveValue('jk');
  await expect(page.getByText('切换邮件')).toHaveCount(0); // hint only shows while no mail is open
});

test('域名地址过期预告：卡片与侧栏提前显示剩余时间；批量标为已读后退出选择模式', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').click();
  await page.getByLabel('邮箱前缀').fill('expsoon');
  await page.getByRole('button', { name: '1 小时', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('expsoon@example.test');
  await expect(page.locator('.expiry-notice')).toContainText(/地址 (1 小时|\d+ 分钟)后过期/);
  await expect(page.locator('.expiry-notice')).toHaveClass(/soon/);
  await expect(sidebar(page).getByRole('button', { name: /^expsoon@example\.test/ }).locator('.expiry-soon')).toHaveText('1 小时后过期');
  await page.locator('.expiry-notice').getByRole('button', { name: '修改', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '邮箱策略' })).toBeVisible();
  await page.keyboard.press('Escape');
  // Select mode ends after a bulk action (trash@ has msg_… ids the bulk endpoints accept; personal@ holds plain fixture ids).
  await sidebar(page).getByRole('button', { name: /^trash@example\.test/ }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('trash@example.test');
  await page.locator('.mail-list-pane').getByRole('button', { name: '选择', exact: true }).click();
  await page.getByRole('button', { name: '全选本页', exact: true }).click();
  await page.getByRole('button', { name: '标为已读', exact: true }).click();
  await expect(page.getByText(/已将 \d+ 封标为已读/)).toBeVisible();
  await expect(page.getByRole('toolbar', { name: '批量操作' })).toHaveCount(0);
});

test('设置：秒数快捷值填入字段；日志类别含“邮件删除与恢复”并能筛出删除记录', async ({ page }) => {
  // Produce a deletion log entry first.
  await sidebar(page).getByRole('button', { name: /^trash@example\.test/ }).click();
  await page.locator('.mail-row').first().click();
  await page.getByRole('button', { name: '删除邮件', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.locator('.undo-bar').getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.getByText('已恢复这封邮件')).toBeVisible();
  await nav(page, '设置');
  await page.getByRole('group', { name: '保留时间快捷值' }).getByRole('button', { name: '7 天', exact: true }).click();
  await expect(page.getByLabel('提取记录保留时间', { exact: false })).toHaveValue('604800');
  await page.getByRole('group', { name: '有效期快捷值' }).getByRole('button', { name: '3 分钟', exact: true }).click();
  await expect(page.getByLabel('新邮件验证码有效期', { exact: false })).toHaveValue('180');
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '日志', exact: true }).click();
  await page.getByLabel('日志类别', { exact: true }).selectOption('mail');
  const rows = page.locator('.settings-list li');
  await expect(rows.first()).toContainText('撤销删除邮件');
  await expect(rows.first()).toContainText('1 封');
  await expect(rows.nth(1)).toContainText('删除邮件');
  await expect(page.locator('.settings-list')).not.toContainText('msg_');
});
