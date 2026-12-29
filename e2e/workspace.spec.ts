import { ownerApi } from './owner-api';
import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { setTheme } from './theme';

let testClient = 10;
test.beforeEach(async ({ page }) => {
  // Each isolated browser context represents a distinct test client. Cloudflare
  // sets this header in production; local Wrangler uses the explicit fixture.
  await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': `198.51.100.${testClient++}` });
  await page.goto('/domain');
  await page.getByLabel('所有者密码').fill('local-e2e-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
});

test('域名收件工作区、顶栏对齐、默认原始排版与历史过期码', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => { if (/tracker.invalid|verification.invalid/.test(request.url())) requests.push(request.url()); });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('button').filter({ hasText: '确认你的登录请求' }).click();
  await expect(page.locator('.verification-code')).toHaveText('482913');
  // Top header alignment: brand rail, inbox pane heading, and reader toolbar share one bottom edge.
  const edges = await page.evaluate(() => {
    const rect = (sel: string) => { const r = document.querySelector(sel)!.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
    return { brand: rect('.app-header .brand'), inbox: rect('.pane-heading'), reader: rect('.reader-toolbar') };
  });
  expect(edges.inbox.top).toBe(edges.reader.top);
  expect(edges.inbox.bottom).toBe(edges.reader.bottom);
  expect(edges.brand.bottom).toBe(edges.inbox.bottom);
  // HTML mail defaults to original layout (原始排版) while blocking remote resources.
  await expect(page.getByRole('button', { name: '原始排版', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('strong')).toHaveText('482913');
  const iframe = page.getByTitle('隔离的邮件正文');
  const isolation = await iframe.evaluate(node => {
    const element = node as HTMLIFrameElement;
    return {
      sandboxed: element.hasAttribute('sandbox'), permissions: [...element.sandbox],
      opaque: element.contentWindow !== null && element.contentDocument === null,
      referrer: element.referrerPolicy
    };
  });
  expect(isolation).toMatchObject({ sandboxed: true, opaque: true, referrer: 'no-referrer' });
  // Only the two existing popup tokens are tolerated. Removing either is safe.
  expect(isolation.permissions.filter(token => !['allow-popups', 'allow-popups-to-escape-sandbox'].includes(token))).toEqual([]);
  await expect(frame.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(frame.locator('script,form,input,button')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__mailScriptRan)).toBeUndefined();
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: '纯文本', exact: true }).click();
  await expect(page.locator('.plain-mail')).toBeVisible();
  await page.getByRole('button').filter({ hasText: '登录 Linear 的验证码' }).click();
  await expect(page.locator('.verification')).toHaveCount(0);
  await expect(page.getByText('历史提取结果 · 已过期')).toBeVisible();
  await page.getByText('历史提取结果 · 已过期').click();
  await expect(page.locator('.historical code')).toHaveText('019284');
});

for (const theme of ['light', 'dark']) {
  for (const width of [375, 768, 1440]) {
    test(`${theme} ${width}px 布局、设置及截图`, async ({ page }) => {
      await page.setViewportSize({ width, height: 960 });
      await page.evaluate(t => { localStorage.setItem('vv-theme', t); location.reload(); }, theme);
      await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
      await page.getByRole('button').filter({ hasText: '确认你的登录请求' }).click();
      await expect(page.locator('.verification-code')).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      expect(overflow).toBe(false);
      await mkdir('artifacts/screenshots', { recursive: true });
      await page.screenshot({ path: `artifacts/screenshots/domain-${theme}-${width}.png`, fullPage: true });
      if (width < 768) {
        await expect(page.locator('.mail-list-pane')).toBeHidden();
        await page.getByRole('button', { name: '返回列表' }).click();
        await expect(page.locator('.mail-list-pane')).toBeVisible();
      }
      if (width < 900) await page.getByRole('button', { name: '菜单', exact: true }).click();
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
      await page.screenshot({ path: `artifacts/screenshots/settings-${theme}-${width}.png`, fullPage: true });
      await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '安全', exact: true }).click();
      await expect(page.getByRole('heading', { name: '登录验证器' })).toBeVisible();
      await expect(page.getByRole('heading', { name: '更改密码' })).toBeVisible();
    });
  }
}

for (const theme of ['light', 'dark']) {
  test(`URL ${theme} 字段映射、未知时间预览、保存与编辑`, async ({ page }) => {
    await setTheme(page, theme);
    await page.getByRole('button', { name: 'URL 邮箱', exact: true }).click();
    await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '添加来源' }).click();
    await page.getByLabel('来源名称', { exact: true }).fill(`URL ${theme}`);
    await page.getByLabel('邮件 URL', { exact: true }).fill('https://mail.example.com/response?token=synthetic-secret');
    await page.getByText('使用脱敏样本预览', { exact: true }).click();
    await page.getByLabel('响应样本', { exact: true }).fill(JSON.stringify({ id: `sample-${theme}`, subject: '登录验证', text: 'code 001122', date: new Date(Date.now() - 60000).toISOString() }));
    await page.getByRole('button', { name: '测试样本', exact: true }).click();
    await expect(page.getByRole('region', { name: '映射预览' })).toContainText('收件时间未知');
    await expect(page.getByRole('region', { name: '映射预览' })).toContainText('001122');
    await page.getByRole('button', { name: '应用识别到的字段路径' }).click();
    await expect(page.getByLabel('我已确认所选字段代表邮件收件时间', { exact: false })).not.toBeChecked();
    await page.getByLabel('我已确认所选字段代表邮件收件时间', { exact: false }).check();
    await page.getByRole('button', { name: '测试样本', exact: true }).click();
    await expect(page.getByRole('region', { name: '映射预览' })).toContainText('可信收件时间已识别');
    await page.screenshot({ path: `artifacts/screenshots/url-mapping-${theme}.png`, fullPage: true });
    await page.setViewportSize({ width: 375, height: 960 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await page.screenshot({ path: `artifacts/screenshots/url-mapping-${theme}-375.png`, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: '保存来源', exact: true }).click();
    await expect(page.getByRole('button', { name: `URL ${theme}`, exact: true })).toBeVisible();
    await page.getByRole('button', { name: `URL ${theme}`, exact: true }).click();
    await page.getByRole('group', { name: '当前邮箱' }).getByRole('button', { name: '编辑来源', exact: true }).click();
    await expect(page.getByLabel('替换 URL（留空保留）', { exact: false })).toHaveValue('');
    await expect(page.getByLabel('收件时间字段', { exact: true })).toHaveValue('date');
    await expect(page.locator('body')).not.toContainText('synthetic-secret');
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });
}

test('创建邮箱、主题持久化、退出后会话失效', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' }).click();
  await page.getByLabel('邮箱前缀').fill(`browser${Date.now()}`);
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.getByRole('heading', { name: '收件箱是空的' })).toBeVisible();
  await setTheme(page, 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('heading', { name: '回到工作空间' })).toBeVisible();
  expect((await page.request.get('/auth/session')).status()).toBe(401);
});

for (const theme of ['light', 'dark']) {
  test(`Graph 独立入口与 ${theme} 导入预览`, async ({ page }) => {
    await setTheme(page, theme);
    await page.getByRole('button', { name: 'Outlook Graph', exact: true }).click();
    await expect(page).toHaveURL(/\/outlook$/);
    await page.locator('.mail-sidebar:visible').getByRole('button', { name: '导入账号', exact: true }).click();
    await page.getByLabel('或粘贴账号').fill(`${theme}@example.com----synthetic-password----client-id-123----synthetic-refresh-token\nbroken-row`);
    await page.getByRole('button', { name: '预览导入' }).click();
    await expect(page.getByRole('heading', { name: '确认导入内容' })).toBeVisible();
    await expect(page.locator('.import-preview')).not.toContainText('synthetic-password');
    await expect(page.locator('.import-preview')).not.toContainText('synthetic-refresh-token');
    await expect(page.locator('.import-preview')).toContainText('第 2 行');
    await page.screenshot({ path: `artifacts/screenshots/graph-import-${theme}.png`, fullPage: true });
    await page.getByRole('button', { name: '确认导入 1 个账号' }).click();
    await expect(page.getByText('已导入 · 尚未验证取件', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '完成', exact: true }).click();
    await expect(page.getByRole('button', { name: `${theme}@example.com`, exact: true })).toBeVisible();
    await page.getByRole('button', { name: `${theme}@example.com`, exact: true }).click();
    await page.screenshot({ path: `artifacts/screenshots/graph-${theme}.png`, fullPage: true });
    await page.getByRole('button', { name: '导出账号', exact: true }).click();
    // Login does not count as verification: first export prompts to re-verify.
    await expect(page.getByRole('dialog', { name: '导出账号凭据' }).getByLabel('当前密码')).toHaveCount(0);
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('dialog', { name: '导出账号凭据' }).getByRole('button', { name: '下载', exact: true }).click();
    const verify = page.getByRole('dialog', { name: '确认所有者密码' });
    await verify.getByLabel('当前密码').fill('local-e2e-password');
    await verify.getByRole('button', { name: '验证并继续', exact: true }).click();
    const download = await downloadPromise;
    expect(await readFile((await download.path())!, 'utf8')).toBe(`${theme}@example.com----synthetic-password----client-id-123----synthetic-refresh-token`);
  });
}

for (const theme of ['light', 'dark']) {
  test(`IMAP ${theme} 独立导入、状态与手机布局`, async ({ page }) => {
    await setTheme(page, theme);
    await page.getByRole('button', { name: 'IMAP', exact: true }).click();
    await expect(page).toHaveURL(/\/imap$/);
    await page.locator('.mail-sidebar:visible').getByRole('button', { name: '导入账号', exact: true }).click();
    await expect(page.getByText('导入仅建立 IMAP 连接。', { exact: false })).toBeVisible();
    await page.getByLabel('或粘贴账号').fill(`imap-${theme}@example.com----synthetic-password----client-id-123----synthetic-refresh`);
    await page.getByRole('button', { name: '预览导入', exact: true }).click();
    await expect(page.locator('.import-preview')).not.toContainText('synthetic-refresh');
    await page.getByRole('button', { name: '确认导入 1 个账号' }).click();
    await page.getByRole('button', { name: '完成', exact: true }).click();
    await expect(page.getByRole('button', { name: '测试连接', exact: true })).toHaveCount(0); // fetching is the connection test
    await expect(page.getByRole('status').filter({ hasText: '尚未取件，点“取件”验证连接' })).toBeVisible();
    await page.screenshot({ path: `artifacts/screenshots/imap-${theme}-1440.png`, fullPage: true });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole('button', { name: '邮箱', exact: true }).click();
    await page.locator('.mail-sidebar:visible').getByRole('button', { name: '导入账号', exact: true }).click();
    await expect(page.getByLabel('或粘贴账号')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await page.screenshot({ path: `artifacts/screenshots/imap-import-${theme}-375.png`, fullPage: true, animations: 'disabled' });
  });
}

for (const theme of ['light', 'dark']) {
  test(`业务 OTP ${theme} 按服务商分组、HOTP 显式生成、导出和二维码导入`, async ({ page }) => {
    const api = await ownerApi(page);
    const entries = async (): Promise<{ id: string }[]> => (await api('/otp/entries')).items;
    const initial = new Set((await entries()).map(row => row.id));
    try {
      // Exercise both clean creation and an intentional conflict independently of test order.
      const duplicate = theme === 'dark' ? await api('/otp/entries', 'POST', {
        name: 'HOTP-control', issuer: 'Control', kind: 'hotp', secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
      }) : null;
      await setTheme(page, theme);
      await page.getByRole('button', { name: '2FA', exact: true }).click();
      await expect(page).toHaveURL(/\/otp$/);
      await expect(page.getByRole('button', { name: '管理分组', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: '添加验证器', exact: true }).click();
      await expect(page.getByRole('dialog').getByLabel('关联邮箱')).toHaveCount(0);
      await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill(`HOTP-${theme}`);
      await page.getByRole('dialog').getByLabel('服务商').fill(`RFC 测试验证器 ${theme}`);
      await page.getByLabel('Base32 secret').fill('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
      await page.getByRole('combobox', { name: '类型', exact: true }).selectOption('hotp');
      await page.getByLabel('备注', { exact: true }).fill('仅用于合成验证');
      await page.getByRole('button', { name: '保存验证器', exact: true }).click();
      const region = page.getByRole('region', { name: `RFC 测试验证器 ${theme}` });
      if (duplicate) {
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('alert')).toContainText('HOTP-control');
        await dialog.getByRole('button', { name: '仍要保存', exact: true }).click();
        await expect(region).toBeVisible();
        await api('/otp/entries/' + duplicate.id + '?confirm=delete', 'DELETE');
      }
      const entry = page.locator('.otp-entry').filter({ hasText: `HOTP-${theme}` });
      await expect(region).toContainText(`HOTP-${theme}`);
      await page.getByRole('button', { name: /^按服务商筛选/ }).click();
      await page.getByRole('option', { name: new RegExp(`^RFC 测试验证器 ${theme}`) }).click();
      await expect(page.locator('.otp-entry')).toHaveCount(1);
      await page.getByRole('button', { name: /^按服务商筛选/ }).click();
      await page.getByRole('option', { name: /^全部服务商/ }).click();
      await expect(entry).toContainText('尚未显示');
      await entry.getByRole('button', { name: '生成下一码 / 重试' }).click();
      await expect(entry.locator('.otp-code')).toHaveText('755224');
      await expect(entry).toContainText('下一计数 1');
      await page.reload();
      await expect(entry).toContainText('下一计数 1');
      await expect(entry).toContainText('尚未显示');
      await entry.getByRole('button', { name: '生成下一码 / 重试' }).click();
      await expect(entry.locator('.otp-code')).toHaveText('287082');
      await page.getByLabel(`选择 HOTP-${theme}`, { exact: true }).check();
      await page.getByRole('button', { name: /^导出所选\s*1$/ }).click();
      await page.getByLabel('导出格式').selectOption('2fauth');
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('dialog', { name: '导出所选验证器' }).getByRole('button', { name: '导出', exact: true }).click();
      const verify = page.getByRole('dialog', { name: '确认所有者密码' });
      await verify.getByLabel('当前密码').fill('local-e2e-password');
      await verify.getByRole('button', { name: '验证并继续', exact: true }).click();
      const download = await downloadPromise, exported = JSON.parse(await readFile((await download.path())!, 'utf8'));
      expect(exported.schema).toBe(1); expect(exported.data[0].counter).toBe(2);
      await page.getByRole('button', { name: '导入 / 扫码图片', exact: true }).click();
      await page.getByLabel('上传文本或二维码图片').setInputFiles('e2e/fixtures/otp.png');
      await expect(page.getByLabel('或粘贴导入内容')).toHaveValue(/^otpauth:\/\/totp\//);
      await page.getByRole('button', { name: '脱敏预览', exact: true }).click();
      await expect(page.locator('.import-preview')).toContainText('QR 测试');
      await expect(page.locator('.import-preview')).not.toContainText('GEZDGNBV');
      // The QR carries the same secret as the HOTP entry above: flagged as a duplicate, skipped by default, importable on request.
      await expect(page.locator('.import-preview')).toContainText(`RFC 测试验证器 ${theme} · HOTP-${theme}`);
      await expect(page.getByRole('button', { name: '确认导入 0 项', exact: true })).toBeDisabled();
      await page.getByLabel(/^仍导入 1 个 secret 重复的条目/).check();
      await page.getByRole('button', { name: '确认导入 1 项', exact: true }).click();
      await expect(page.locator('.import-preview')).toContainText('导入成功');
      await page.keyboard.press('Escape');
      const totp = page.locator('.otp-entry').filter({ hasText: 'QR 测试' });
      await expect(totp).toHaveCount(1);
      await totp.getByRole('button', { name: '显示当前码', exact: true }).click();
      await expect(totp.locator('.otp-code')).toHaveText(/^\d{8}$/);
      await expect(totp).toContainText('秒后到期');
      await page.screenshot({ path: `artifacts/screenshots/otp-${theme}-1440.png`, fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 375, height: 812 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
      await page.screenshot({ path: `artifacts/screenshots/otp-${theme}-375.png`, fullPage: true, animations: 'disabled' });
    } finally {
      for (const row of await entries()) {
        if (!initial.has(row.id)) await api('/otp/entries/' + row.id + '?confirm=delete', 'DELETE');
      }
    }
  });
}

test('发件人过滤：添加全局黑名单、白名单必须指定邮箱、删除', async ({ page }) => {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '发件人过滤', exact: true }).click();
  await expect(page.getByRole('heading', { name: '发件人过滤' })).toBeVisible();
  await expect(page.getByText('暂无发件人过滤')).toBeVisible();
  await page.getByLabel('匹配方式').selectOption('regex');
  await page.getByLabel('发件人', { exact: true }).fill('.+@(?:[a-z0-9-]+\\.)*spam\\.example');
  await page.getByRole('button', { name: '添加过滤', exact: true }).click();
  const item = page.locator('.settings-list li').filter({ hasText: 'spam\\.example' });
  await expect(item).toContainText('拒收');
  await expect(item).toContainText('全部域名邮箱');
  // An allow list cannot be global: the scope select becomes required.
  await page.getByLabel('动作').selectOption('allow');
  await expect(page.getByLabel('作用范围')).toHaveAttribute('required', '');
  await item.getByRole('button', { name: /^删除过滤 / }).click();
  await expect(page.getByText('暂无发件人过滤')).toBeVisible();
});

test('删除单封、批量选择删除与清空历史，只作用于本地副本；删除后可在撤销条中恢复', async ({ page }) => {
  await page.locator('.mail-sidebar').getByRole('button').filter({ hasText: 'trash@example.test' }).click();
  const rows = page.locator('.mail-row');
  await expect(rows).toHaveCount(3);
  await rows.filter({ hasText: '删除测试 A' }).click();
  await page.getByRole('button', { name: '删除邮件', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('外部邮箱中的上游邮件不受影响');
  await expect(page.getByRole('dialog')).toContainText('撤销');
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole('heading', { name: '未选择邮件' })).toBeVisible();
  // Undo bar above the list (not a corner toast); restoring brings the row back and the bar goes away.
  const undoBar = page.locator('.undo-bar');
  await expect(undoBar).toContainText('已删除 1 封邮件');
  await undoBar.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(rows).toHaveCount(3);
  await expect(undoBar).toHaveCount(0);
  await expect(page.getByText('已恢复这封邮件')).toBeVisible();
  // Delete it again for real this time (dismiss the bar instead of undoing).
  await rows.filter({ hasText: '删除测试 A' }).click();
  await page.getByRole('button', { name: '删除邮件', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(rows).toHaveCount(2);
  await undoBar.getByRole('button', { name: '关闭撤销提示', exact: true }).click();
  await expect(undoBar).toHaveCount(0);
  await page.locator('.mail-list-pane').getByRole('button', { name: '选择', exact: true }).click();
  await rows.filter({ hasText: '删除测试 B' }).click();
  await expect(page.getByRole('toolbar', { name: '批量操作' })).toContainText('已选 1 封');
  await expect(page.getByRole('heading', { name: '未选择邮件' })).toBeVisible(); // selection mode never opens the message
  await page.getByRole('button', { name: '删除所选', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(undoBar).toContainText('已删除 1 封邮件');
  await expect(page.getByRole('toolbar', { name: '批量操作' })).toHaveCount(0); // the batch is done, select mode ends
  await undoBar.getByRole('button', { name: '关闭撤销提示', exact: true }).click();
  await page.getByRole('group', { name: '当前邮箱' }).getByRole('button', { name: '清空历史邮件…', exact: true }).click();
  await expect(page.getByRole('heading', { name: '清空历史邮件' })).toBeVisible();
  await page.getByRole('button', { name: '确认清空历史邮件', exact: true }).click();
  await expect(rows).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '收件箱是空的' })).toBeVisible();
  // The connection and address survive clearing.
  await expect(page.locator('.mail-sidebar').getByRole('button').filter({ hasText: 'trash@example.test' })).toBeVisible();
});

test('预置规则与其他规则同列：可编辑发件人正则、草稿测试、保存、停用和删除；正则默认折叠', async ({ page }) => {
  await page.getByRole('button', { name: '提取规则', exact: true }).click();
  // PRD D004: one list, no grouping and no label saying where a rule came from.
  await expect(page.getByRole('main')).not.toContainText('内置');
  await expect(page.getByRole('main')).not.toContainText('预置规则');
  await expect(page.getByRole('main')).not.toContainText('我的规则');
  await expect(page.locator('.rules-all')).toHaveCount(1);
  await expect(page.locator('.rules-all > li')).toHaveCount(7);
  // The regex is hidden until asked.
  await expect(page.locator('.rules-list code')).toHaveCount(0);
  await page.getByLabel('显示提取正则', { exact: true }).check();
  await expect(page.locator('.rules-list code')).toHaveCount(7);
  await page.getByLabel('显示提取正则', { exact: true }).uncheck();
  await page.getByLabel('样本发件地址', { exact: true }).fill('noreply@notifications.github.com');
  await page.getByLabel('样本文本', { exact: true }).fill('Your verification code: 012345');
  const row = page.locator('.rules-list > li').filter({ has: page.getByText('GitHub 验证码', { exact: true }) });
  await expect(row).toContainText('已启用');
  await row.getByRole('button', { name: /^编辑和测试 / }).click();
  await expect(page.getByRole('heading', { name: '编辑提取规则' })).toBeVisible();
  await expect(page.getByLabel('匹配前统一全角字符', { exact: false })).toBeChecked();
  await page.getByLabel('发件人匹配方式').selectOption('regex');
  await page.getByLabel('发件人条件', { exact: true }).fill('.+@(?:[a-z0-9-]+\\.)*github\\.com');
  await page.getByRole('button', { name: '测试草稿', exact: true }).click();
  // Default @github.com excludes the notifications. subdomain; the regex draft includes it.
  await expect(page.getByRole('region', { name: '草稿测试结果' })).toContainText('唯一命中');
  await expect(page.getByRole('region', { name: '草稿测试结果' })).toContainText('GitHub 验证码');
  await page.getByRole('button', { name: '保存规则', exact: true }).click();
  await expect(row).toContainText('正则');
  await row.getByRole('button', { name: /^停用 / }).click();
  await expect(row).toContainText('已停用');
  await row.getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('button', { name: '确认删除规则', exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(page.locator('.rules-count')).toContainText('共 6 条');
});

for (const theme of ['light', 'dark']) {
  test(`提取规则 ${theme} 草稿验证、保存启停、候选解释和手机布局`, async ({ page }) => {
    await setTheme(page, theme);
    await page.getByRole('button', { name: '提取规则', exact: true }).click();
    await page.getByLabel('样本文本', { exact: true }).fill('PIN: ABC123\ncode 654321');
    await page.getByRole('button', { name: '添加规则', exact: true }).click();
    await page.getByLabel('规则名称', { exact: true }).fill(`PIN-${theme}`);
    await page.getByLabel('发件人条件', { exact: true }).fill('sender@example.com');
    await page.getByLabel('提取正则', { exact: true }).fill('PIN: ([A-Z0-9]{6})');
    await page.getByRole('button', { name: '测试草稿', exact: true }).click();
    await expect(page.getByRole('region', { name: '草稿测试结果' })).toContainText('唯一命中');
    await expect(page.getByRole('region', { name: '草稿测试结果' })).toContainText('ABC123');
    // Earlier tests in this batch add / delete rules, so compare counts relatively.
    const listed = page.locator('.rules-all > li'), before = await listed.count();
    await page.getByRole('button', { name: '保存规则', exact: true }).click();
    const row = page.locator('.rules-list > li').filter({ has: page.getByText(`PIN-${theme}`, { exact: true }) });
    await expect(row).toContainText('已启用');
    // A saved rule joins the same single list as the presets (PRD D004).
    await expect(page.locator('.rules-all')).toHaveCount(1);
    await expect(listed).toHaveCount(before + 1);
    await expect(page.locator('.rules-all').locator('> li').filter({ hasText: `PIN-${theme}` })).toHaveCount(1);
    await page.getByRole('button', { name: '运行规则测试', exact: true }).click();
    await expect(page.getByRole('region', { name: '提取测试结果' })).toContainText('ABC123');
    await expect(page.getByRole('region', { name: '提取测试结果' })).toContainText('优先级 0');
    await page.screenshot({ path: `artifacts/screenshots/rules-${theme}-desktop.png`, fullPage: true, animations: 'disabled' });
    await row.getByRole('button', { name: /^停用 / }).click();
    await expect(row).toContainText('已停用');
    await page.setViewportSize({ width: 375, height: 812 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await row.getByRole('button', { name: /^编辑和测试 / }).click();
    await page.getByLabel('提取正则', { exact: true }).fill('(a)\\1');
    await page.getByRole('button', { name: '测试草稿', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('RE2');
    const modal = page.getByRole('dialog');
    const bounds = await modal.boundingBox();
    expect(bounds!.height).toBeLessThanOrEqual(780);
    await modal.getByRole('button', { name: '测试草稿', exact: true }).scrollIntoViewIfNeeded();
    await expect(modal.getByRole('button', { name: '测试草稿', exact: true })).toBeInViewport();
    await page.screenshot({ path: `artifacts/screenshots/rules-error-${theme}-375.png`, fullPage: true, animations: 'disabled' });
    await page.keyboard.press('Escape');
    await row.getByRole('button', { name: /^删除 / }).click();
    await page.getByRole('button', { name: '确认删除规则', exact: true }).click();
    await expect(row).toHaveCount(0);
  });
}

for (const theme of ['light', 'dark']) {
  test(`邮箱策略 ${theme} 覆盖继承、到期、启停与历史删除选择`, async ({ page }) => {
    await setTheme(page, theme);
    await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' }).click();
    const prefix = `zpolicy${theme}`;
    await page.getByLabel('邮箱前缀').fill(prefix);
    const future = new Date(Date.now() + 3600000), localFuture = new Date(future.getTime() - future.getTimezoneOffset() * 60000).toISOString().slice(0,16);
    await page.getByLabel('地址过期时间', { exact: false }).fill(localFuture);
    await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
    await page.locator('.mail-sidebar').getByRole('button', { name: '邮箱策略', exact: true }).click();
    const modal = page.getByRole('dialog');
    await expect(modal.getByLabel('地址过期时间', { exact: false })).toHaveValue(localFuture);
    await modal.getByLabel('新邮件有效期', { exact: false }).fill('180');
    await modal.getByLabel('邮件保留方式', { exact: false }).selectOption('permanent');
    await modal.getByLabel('提取记录保留时长', { exact: false }).fill('900');
    await modal.getByLabel('提取到期时删除整封邮件', { exact: false }).selectOption('0');
    await modal.getByLabel('收件或取件').selectOption('0');
    await page.setViewportSize({ width: 375, height: 812 });
    await modal.getByRole('button', { name: '保存邮箱策略', exact: true }).scrollIntoViewIfNeeded();
    await expect(modal.getByRole('button', { name: '保存邮箱策略', exact: true })).toBeInViewport();
    await expect(modal.getByText('邮箱策略', { exact: true })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await page.screenshot({ path: `artifacts/screenshots/mailbox-policy-${theme}-375.png`, fullPage: true });
    // Dismiss/wait out the bottom "已创建 …" toast so it cannot intercept the tap at 375×812.
    await page.locator('.n-message').waitFor({ state: 'detached', timeout: 6000 }).catch(() => {});
    await modal.getByRole('button', { name: '保存邮箱策略', exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 960 });
    const boxButton = page.getByRole('button').filter({ has: page.getByText(`${prefix}@example.test`, { exact: true }) });
    await expect(boxButton).toContainText('已停用');
    await page.locator('.mail-sidebar').getByRole('button', { name: '邮箱策略', exact: true }).click();
    await expect(modal.getByLabel('新邮件有效期', { exact: false })).toHaveValue('180');
    await expect(modal.getByLabel('邮件保留方式', { exact: false })).toHaveValue('permanent');
    await expect(modal.getByLabel('提取记录保留时长', { exact: false })).toHaveValue('900');
    await modal.getByLabel('收件或取件').selectOption('1');
    await modal.getByLabel('新邮件有效期', { exact: false }).fill('');
    await modal.getByLabel('邮件保留方式', { exact: false }).selectOption('inherit');
    await modal.getByLabel('提取记录保留时长', { exact: false }).fill('');
    await modal.getByLabel('提取到期时删除整封邮件', { exact: false }).selectOption('inherit');
    await modal.getByRole('button', { name: '保存邮箱策略', exact: true }).click();
    await page.getByRole('group', { name: '当前邮箱' }).getByRole('button', { name: '删除此邮箱…', exact: true }).click();
    await expect(modal.getByLabel('保留历史邮件', { exact: false })).toBeChecked();
    await modal.getByLabel('一并删除本地邮件', { exact: false }).check();
    await expect(modal).toContainText('本地历史删除无法撤销');
    await page.screenshot({ path: `artifacts/screenshots/mailbox-policy-delete-${theme}.png`, fullPage: true });
    await modal.getByLabel('保留历史邮件', { exact: false }).check();
    await modal.getByRole('button', { name: '确认删除此邮箱', exact: true }).click();
    await expect(boxButton).toHaveCount(0);
    await page.getByLabel('显示历史连接', { exact: true }).check();
    await expect(boxButton).toContainText('已删除 · 历史');
    await boxButton.click();
    await expect(page.getByRole('group', { name: '当前邮箱' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '刷新', exact: true })).toBeDisabled();
  });
}

test('HTML 外部资源必须主动确认，授权只限本封邮件且可撤销', async ({ page }) => {
  await page.locator('.mail-sidebar').getByRole('button', { name: /^personal@example\.test/ }).click();
  const secondMail = [
    'From: sender@example.test', 'To: personal@example.test', 'Subject: Second remote image',
    'Message-ID: <' + crypto.randomUUID() + '@example.test>', 'Content-Type: text/html', '',
    '<strong>Second document</strong><img src="https://tracker.invalid/second">'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/handler/email?from=sender%40example.test&to=personal%40example.test',
    { data: secondMail })).ok()).toBe(true);
  await page.reload();
  await page.locator('.mail-sidebar').getByRole('button', { name: /^personal@example\.test/ }).click();
  const requests: string[] = [];
  await page.route('https://tracker.invalid/**', route => route.fulfill({ status: 200, contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7', 'base64') }));
  await page.route('https://verification.invalid/**', route => route.abort());
  page.on('request', request => { if (/tracker.invalid|verification.invalid/.test(request.url())) requests.push(request.url()); });
  await page.getByRole('button').filter({ hasText: '确认你的登录请求' }).click();
  await expect(page.locator('.reader h1')).toHaveText('确认你的登录请求');
  await expect(page.locator('.reader')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('button', { name: '原始排版', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.frameLocator('iframe').locator('strong')).toHaveText('482913');
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: '加载外部资源…', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('IP、设备信息及阅读时间');
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: '加载外部资源…', exact: true }).click();
  await page.getByRole('button', { name: '允许本封邮件加载', exact: true }).click();
  await expect.poll(() => requests.filter(url => url.includes('tracker.invalid')).length).toBeGreaterThanOrEqual(2);
  expect(requests.some(url => url.includes('verification.invalid'))).toBe(false);
  await expect(page.frameLocator('iframe').locator('script,form,input,button')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__mailScriptRan)).toBeUndefined();
  // Switch directly while permission is active, then verify the first letter also resets.
  await page.getByRole('button').filter({ hasText: 'Second remote image' }).click();
  await expect(page.frameLocator('iframe').locator('strong')).toHaveText('Second document');
  await expect(page.getByRole('button', { name: '加载外部资源…', exact: true })).toBeVisible();
  await expect(page.frameLocator('iframe').locator('img[src^="https:"]')).toHaveCount(0);
  await page.getByRole('button').filter({ hasText: '确认你的登录请求' }).click();
  await expect(page.frameLocator('iframe').locator('strong')).toHaveText('482913');
  expect(requests.some(url => url.endsWith('/second'))).toBe(false);
  const blockedCount = requests.length;
  await page.getByRole('button', { name: '加载外部资源…', exact: true }).click();
  await page.getByRole('button', { name: '允许本封邮件加载', exact: true }).click();
  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(blockedCount + 2);
  await page.getByRole('button', { name: '再次阻止外部资源', exact: true }).click();
  const count = requests.length;
  await expect(page.frameLocator('iframe').locator('strong')).toHaveText('482913');
  await page.getByRole('button').filter({ hasText: '登录 Linear 的验证码' }).click();
  await expect(page.locator('.reader h1')).toHaveText('登录 Linear 的验证码');
  await page.getByRole('button').filter({ hasText: '确认你的登录请求' }).click();
  await expect(page.locator('.reader h1')).toHaveText('确认你的登录请求');
  await expect(page.locator('.reader')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('button', { name: '加载外部资源…', exact: true })).toBeVisible();
  await expect(page.frameLocator('iframe').locator('strong')).toHaveText('482913');
  expect(requests).toHaveLength(count);
});

test('手机邮箱抽屉约束键盘焦点、Escape 关闭并恢复焦点', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const trigger = page.getByRole('button', { name: '邮箱', exact: true });
  await trigger.click();
  const drawer = page.locator('.mail-navigation-drawer');
  await expect(drawer).toBeVisible();
  await expect.poll(() => drawer.evaluate(el => el.contains(document.activeElement))).toBe(true);
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    expect(await drawer.evaluate(el => el.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 812, height: 375 });
  await trigger.click();
  await expect(drawer).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await page.getByRole('button', { name: '关闭邮箱导航', exact: true }).click();
  await expect(drawer).toBeHidden();
});

test('沙箱原始排版内联 cid: 图片正常解码渲染且不触发外部资源提示', async ({ page }) => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const boundary = 'cid-bnd';
  const rawMime = [
    'From: Acme <no-reply@acme.example>',
    'To: personal@example.test',
    'Subject: 内联图片验证',
    `Message-ID: <${crypto.randomUUID()}@acme.example>`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/related; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body><p>Code <strong>908172</strong></p><img id="cid-probe" src="cid:inline-logo@acme.example" alt="logo"></body></html>',
    '',
    `--${boundary}`,
    'Content-Type: image/png',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <inline-logo@acme.example>',
    'Content-Disposition: inline; filename="dot.png"',
    '',
    pngBase64,
    '',
    `--${boundary}--`,
    ''
  ].join('\r\n');
  const delivered = await page.request.post('/cdn-cgi/handler/email?from=no-reply%40acme.example&to=personal%40example.test', { data: rawMime });
  expect(delivered.ok()).toBe(true);
  await page.locator('.mail-sidebar').getByRole('button', { name: /^personal@example\.test/ }).click();
  const row = page.getByRole('button').filter({ hasText: '内联图片验证' });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('.reader h1')).toHaveText('内联图片验证');
  await expect(page.getByRole('button', { name: '原始排版', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '加载外部资源…' })).toHaveCount(0);
  const img = page.frameLocator('iframe.html-mail').locator('#cid-probe');
  await expect(img).toBeVisible();
  await expect.poll(() => img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
});

test('5 秒轮询同步未读数与舱门文案，删除/撤销即时更新且不误弹新邮件', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').click();
  await page.getByLabel('邮箱前缀').fill('pollbadge');
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('pollbadge@example.test');
  const row = page.locator('.mail-sidebar:visible').getByRole('button', { name: /^pollbadge@example\.test/ });
  const raw = `From: Acme <no-reply@acme.example>\r\nTo: pollbadge@example.test\r\nSubject: Poll sync\r\nMessage-ID: <${crypto.randomUUID()}@acme.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\nYour code is 554433.\r\n`;
  expect((await page.request.post('/cdn-cgi/handler/email?from=no-reply%40acme.example&to=pollbadge%40example.test', { data: raw })).ok()).toBe(true);
  await expect(row.locator('.unread-count')).toHaveText(/^1/, { timeout: 15_000 });
  await expect(page.locator('.mail-row')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('.hatch-caption')).toContainText(/[1-9]\d* 封未读/);
  const captionBefore = await page.locator('.hatch-caption').textContent();
  await page.locator('.mail-list-pane').getByRole('button', { name: '选择', exact: true }).click();
  await page.getByRole('button', { name: '全选本页', exact: true }).click();
  await page.getByRole('button', { name: '删除所选', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(row.locator('.unread-count')).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).unexpectedArrivals = 0;
    window.addEventListener('vv-mail-arrived', () => (window as any).unexpectedArrivals++);
  });
  await page.locator('.undo-bar').getByRole('button', { name: '撤销', exact: true }).click();
  await expect(row.locator('.unread-count')).toHaveText(/^1/);
  await expect(page.locator('.hatch-caption')).toHaveText(captionBefore!);
  const boxId = await row.getAttribute('data-box-id');
  const poll = await page.waitForResponse(r => r.url().endsWith('/mailboxes/' + boxId + '/latest') && r.ok(), { timeout: 15000 });
  expect(await poll.json()).toMatchObject({ unread: 1 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await page.evaluate(() => (window as any).unexpectedArrivals)).toBe(0);
  await expect(page.getByText(/收到 \d+ 封新邮件/)).toHaveCount(0);
});

test('待机画面点击当前已打开邮箱卫星唤醒后仍保留内联 cid: 图片', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 960 });
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const boundary = 'standby-cid-bnd';
  const rawMime = [
    'From: Acme <no-reply@acme.example>',
    'To: personal@example.test',
    'Subject: 待机唤醒图片',
    `Message-ID: <${crypto.randomUUID()}@acme.example>`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/related; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body><p>Code <strong>246810</strong></p><img id="standby-cid" src="cid:dot@acme.example" alt="dot"></body></html>',
    '',
    `--${boundary}`,
    'Content-Type: image/png',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <dot@acme.example>',
    'Content-Disposition: inline; filename="dot.png"',
    '',
    pngBase64,
    '',
    `--${boundary}--`,
    ''
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/handler/email?from=no-reply%40acme.example&to=personal%40example.test', { data: rawMime })).ok()).toBe(true);
  await page.locator('.mail-sidebar').getByRole('button', { name: /^personal@example\.test/ }).click();
  const row = page.getByRole('button').filter({ hasText: '待机唤醒图片' });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  const img = page.frameLocator('iframe.html-mail').locator('#standby-cid');
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '快速操作', exact: true });
  await palette.getByRole('combobox').fill('待机');
  await palette.getByRole('option', { name: /进入待机画面/ }).click();
  const standby = page.getByRole('dialog', { name: '待机画面' });
  await expect(standby).toBeVisible();
  await expect.poll(() => standby.evaluate(el => el.className.includes('curtain-'))).toBe(false);
  const sat = standby.locator('.satellite').filter({ hasText: 'personal@example.test' }).first();
  await expect(sat).toBeVisible();
  await sat.locator('.emblem').click();
  await expect(standby).toBeHidden();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
});

test('带非空搜索词切换到空域名邮箱后，5 秒轮询仍自动展示匹配新邮件', async ({ page }) => {
  await page.locator('.mail-sidebar:visible .new-mailbox').click();
  await page.getByLabel('邮箱前缀').fill('searchpoll');
  await page.getByRole('dialog').getByRole('button', { name: '创建邮箱', exact: true }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('searchpoll@example.test');
  // Go to personal first, set a non-empty subject filter, then switch to empty searchpoll.
  await page.locator('.mail-sidebar:visible').getByRole('button', { name: /^personal@example\.test/ }).click();
  await page.locator('#subject-search').fill('AcmeSearch');
  await page.locator('#subject-search').press('Enter');
  await page.locator('.mail-sidebar:visible').getByRole('button', { name: /^searchpoll@example\.test/ }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('searchpoll@example.test');
  await expect(page.locator('.mail-rows')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.mail-row')).toHaveCount(0);
  const raw = `From: Acme <no-reply@acme.example>\r\nTo: searchpoll@example.test\r\nSubject: AcmeSearch code\r\nMessage-ID: <${crypto.randomUUID()}@acme.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\nYour code is 654987.\r\n`;
  expect((await page.request.post('/cdn-cgi/handler/email?from=no-reply%40acme.example&to=searchpoll%40example.test', { data: raw })).ok()).toBe(true);
  await expect(page.locator('.mail-row')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('.mail-row').first()).toContainText('AcmeSearch code');
});
