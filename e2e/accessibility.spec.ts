import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdir, writeFile } from 'node:fs/promises';

// Synthetic local data. Upstream errors below are explicit UI fixtures, not
// evidence of Graph/IMAP/URL connectivity. The API itself remains real otherwise.
const run = process.env.A17_RUN || 'final';
// Deterministic per run: Playwright restarts the worker after a failure, which
// would reset a counter and make later runs share one IP (10 logins / 5 min).
const RUNS = ['light-375', 'light-768', 'light-1440', 'dark-375', 'dark-768', 'dark-1440'];
for (const theme of ['light', 'dark']) for (const width of [375, 768, 1440]) {
  test(`A17 ${theme} ${width}: pages, dialogs, errors and WCAG`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height: 960 });
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme as 'light' | 'dark' });
    await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': `198.51.100.${100 + RUNS.indexOf(`${theme}-${width}`)}` });
    await page.addInitScript(t => { if (window === window.top) localStorage.setItem('vv-theme', t); }, theme);
    const dir = `artifacts/screenshots/a17-${run}/${theme}-${width}`;
    await mkdir(dir, { recursive: true });
    const records: any[] = [];
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    async function capture(state: string) {
      const modal = /^(remote-resource-consent|mailbox-policy|mailbox-create|outlook-import|outlook-preview-error|imap-import|imap-preview-error|url-edit|url-unknown-time|otp-edit|otp-export|otp-import|otp-preview|rules-edit|rules-error|command-palette)$/.test(state);
      if (modal) {
        if (state === 'command-palette') {
          await expect(page.getByRole('dialog', { name: '快速操作', exact: true })).toBeVisible();
        } else {
          await expect(page.locator('.app-dialog')).toBeVisible();
          await expect.poll(() => page.locator('.app-dialog').evaluate(el => /transition-(enter|leave)/.test(el.className))).toBe(false);
        }
        if (width <= 1100) await expect(page.locator('.mail-navigation-drawer')).toBeHidden();
      }
      await page.screenshot({ path: `${dir}/${state}.png`, fullPage: !modal && state !== 'settings-audit', animations: 'disabled' });
      const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      // Mail HTML intentionally forbids script execution, including axe's
      // injected script. Audit the shell; verify isolated mail visually and
      // with explicit read-only DOM assertions rather than weakening sandbox.
      const result = await new AxeBuilder({ page }).exclude('iframe').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
      records.push({ state, layout, passes: result.passes.length,
        violations: result.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map(n => ({ target: n.target, summary: n.failureSummary })) })),
        incomplete: result.incomplete.map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) })) });
    }
    async function closeDialog() {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
    }
    async function nav(name: string) {
      // Phones open the single menu drawer instead of a sideways-scrolling nav.
      if (width < 900) await page.getByRole('button', { name: '菜单', exact: true }).click();
      await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name, exact: true }).click();
    }
    async function sidebar() { if (width <= 1100) await page.getByRole('button', { name: '邮箱', exact: true }).click(); }
    try {
      await page.goto('/domain');
      await expect(page.getByRole('heading', { name: '回到工作空间' })).toBeVisible();
      await capture('login');
      await page.getByLabel('所有者密码').fill('incorrect-synthetic-password');
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('alert')).toBeVisible();
      await page.getByText('使用登录验证器或恢复码', { exact: true }).click();
      await capture('login-error-and-recovery');
      await page.getByLabel('所有者密码').fill('local-e2e-password');
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
      await expect(page.locator('.mail-row')).toHaveCount(3);
      await expect(page.locator('.mail-rows')).toHaveAttribute('aria-busy', 'false');
      await capture('domain-list');
      await page.getByRole('button').filter({ hasText: '确认你的登录请求' }).click();
      await expect(page.locator('.reader h1')).toHaveText('确认你的登录请求');
      await expect(page.locator('.reader')).toHaveAttribute('aria-busy', 'false');
      await expect(page.frameLocator('iframe').locator('strong')).toHaveText('482913');
      await capture('domain-html');
      await page.getByRole('button', { name: '纯文本', exact: true }).click();
      await capture('domain-reader');
      await page.getByRole('button', { name: '原始排版', exact: true }).click();
      await page.getByRole('button', { name: '加载外部资源…', exact: true }).click();
      await capture('remote-resource-consent');
      await closeDialog();
      if (width < 768) await page.getByRole('button', { name: '返回列表', exact: true }).click();
      await sidebar();
      if (width <= 1100) await capture('mailbox-drawer');
      await page.locator('.mail-sidebar:visible').getByRole('button', { name: '邮箱策略', exact: true }).click();
      await capture('mailbox-policy');
      await closeDialog();
      await sidebar();
      await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' }).click();
      await capture('mailbox-create');
      await closeDialog();

      for (const [label, channel] of [['Outlook Graph', 'outlook'], ['IMAP', 'imap']]) {
        await nav(label);
        await expect(page.getByRole('heading', { name: /全部邮件/ })).toBeVisible();
        await capture(`${channel}-workspace`);
        await sidebar();
        await page.locator('.mail-sidebar:visible').getByRole('button', { name: '导入账号', exact: true }).click();
        await capture(`${channel}-import`);
        await page.getByLabel('或粘贴账号').fill(`audit-${theme}-${width}@example.com----synthetic-password----client-id-123----synthetic-refresh-token\nbroken-row`);
        await page.getByRole('button', { name: '预览导入', exact: true }).click();
        await expect(page.getByRole('heading', { name: '确认导入内容' })).toBeVisible();
        await capture(`${channel}-preview-error`);
        await closeDialog();
      }
      await nav('URL 邮箱');
      await capture('url-workspace');
      await sidebar();
      await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '添加来源' }).click();
      await capture('url-edit');
      await page.getByLabel('来源名称', { exact: true }).fill('Audit source');
      await page.getByLabel('邮件 URL', { exact: true }).fill('https://mail.example.com/response');
      await page.getByText('使用脱敏样本预览', { exact: true }).click();
      await page.getByLabel('响应样本', { exact: true }).fill('{"id":"audit","subject":"登录验证","text":"code 001122"}');
      await page.getByRole('button', { name: '测试样本', exact: true }).click();
      await expect(page.getByRole('region', { name: '映射预览' })).toContainText('收件时间未知');
      await page.getByRole('region', { name: '映射预览' }).scrollIntoViewIfNeeded();
      await capture('url-unknown-time');
      await closeDialog();

      await nav('2FA');
      await expect(page.getByRole('heading', { name: '2FA 验证器' })).toBeVisible();
      await capture('otp-workspace');
      await page.getByRole('button', { name: '添加验证器', exact: true }).click();
      await capture('otp-edit');
      await page.getByRole('dialog').getByLabel('账户名', { exact: true }).fill(`audit-${theme}-${width}`);
      // One secret per run: the six runs share a database and a repeated secret is refused.
      const secrets: Record<string, string> = { 'light-375': 'MF2WI2LUFVWGSZ3IOQWTGNZV', 'light-768': 'MF2WI2LUFVWGSZ3IOQWTONRY', 'light-1440': 'MF2WI2LUFVWGSZ3IOQWTCNBUGA', 'dark-375': 'MF2WI2LUFVSGC4TLFUZTONI', 'dark-768': 'MF2WI2LUFVSGC4TLFU3TMOA', 'dark-1440': 'MF2WI2LUFVSGC4TLFUYTINBQ' };
      await page.getByLabel('Base32 secret').fill(secrets[`${theme}-${width}`]);
      await page.getByRole('button', { name: '保存验证器', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeHidden();
      const entry = page.locator('.otp-entry').filter({ hasText: `audit-${theme}-${width}` });
      await entry.getByRole('button', { name: '显示当前码', exact: true }).click();
      await expect(entry.locator('.otp-code')).toHaveText(/^\d{6}$/);
      await capture('otp-code');
      await page.getByLabel(`选择 audit-${theme}-${width}`, { exact: true }).check();
      await page.getByRole('button', { name: /^导出所选/ }).click();
      await capture('otp-export');
      await closeDialog();
      await page.getByRole('button', { name: '导入 / 扫码图片', exact: true }).click();
      await capture('otp-import');
      await page.getByLabel('或粘贴导入内容').fill(`otpauth://totp/Audit:test?secret=${secrets[`${theme}-${width}`]}&issuer=Audit`);
      await page.getByRole('button', { name: '脱敏预览', exact: true }).click();
      await expect(page.locator('.import-preview')).toBeVisible();
      await expect(page.locator('.import-preview li.is-duplicate')).toHaveCount(1); // same secret as the entry saved above
      await capture('otp-preview');
      await closeDialog();

      await nav('提取规则');
      await expect(page.getByRole('heading', { name: '提取规则', exact: true })).toBeVisible();
      await capture('rules-workspace');
      await page.getByRole('button', { name: '添加规则', exact: true }).click();
      await capture('rules-edit');
      await page.getByLabel('规则名称', { exact: true }).fill('Audit rule');
      await page.getByLabel('提取正则', { exact: true }).fill('(a)\\1');
      await page.getByRole('button', { name: '测试草稿', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('RE2');
      await page.getByRole('button', { name: '测试草稿', exact: true }).scrollIntoViewIfNeeded();
      await capture('rules-error');
      await closeDialog();

      await nav('API');
      await expect(page.getByRole('navigation', { name: 'API 分类' })).toBeVisible();
      await capture('developer-keys');
      await page.getByRole('navigation', { name: 'API 分类' }).getByRole('button', { name: '接口文档', exact: true }).click();
      await expect(page.getByRole('heading', { name: '鉴权', exact: true })).toBeVisible();
      await capture('developer-docs');

      await page.keyboard.press('Control+k');
      await capture('command-palette');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: '快速操作', exact: true })).toBeHidden();

      await nav('设置');
      await expect(page.getByLabel('新邮件验证码有效期', { exact: false })).not.toHaveValue('');
      await capture('settings-retention');
      for (const [label, state] of [['发件人过滤', 'filters'], ['安全', 'security'], ['日志', 'audit'], ['数据库', 'database'], ['维护', 'maintenance'], ['Worker 配置', 'worker'], ['外观与动效', 'appearance']]) {
        await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: label, exact: true }).click();
        await capture(`settings-${state}`);
      }
      // Exercise actual error presentation without making network calls to a
      // real third-party mailbox or changing production credentials.
      await page.route('**/api/v1/mailboxes?source=outlook_graph*', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'upstream_unavailable', message: '测试夹具：服务暂时不可用，请稍后重试。' } }) }));
      await nav('Outlook Graph');
      await expect(page.getByRole('alert')).toBeVisible();
      await capture('source-error-fixture');
    } finally {
      await writeFile(`artifacts/tests/a17-${run}-${theme}-${width}.json`, JSON.stringify({ theme, width, errors, records }, null, 2));
    }
    expect(errors).toEqual([]);
    expect(records.filter(r => r.layout.scrollWidth > r.layout.width || r.violations.length)).toEqual([]);
  });
}
