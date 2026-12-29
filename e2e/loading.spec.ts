import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdir, writeFile } from 'node:fs/promises';
let client = 230;
for (const theme of ['light', 'dark']) for (const width of [375, 768, 1440]) {
  test(`A17 loading ${theme} ${width}: 保留邮件列表并显示加载反馈`, async ({ page }) => {
    await page.setViewportSize({ width, height: 960 });
    await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': `198.51.100.${client++}` });
    await page.addInitScript(t => { if (window === window.top) localStorage.setItem('vv-theme', t); }, theme);
    await page.goto('/domain');
    await page.getByLabel('所有者密码').fill('local-e2e-password');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('.mail-row')).toHaveCount(3);
    await expect(page.locator('.mail-rows')).toHaveAttribute('aria-busy', 'false');
    const rows = await page.locator('.mail-row').count();
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    // Deliberately delay the real local response; never contact an upstream.
    await page.route(/\/api\/v1\/mailboxes\/fixture-mailbox\/messages\?/, async route => { await delayed; await route.continue(); });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await expect(page.getByRole('button', { name: '刷新中…', exact: true })).toBeDisabled();
    await expect(page.locator('.mail-rows')).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('.mail-row')).toHaveCount(rows);
    try {
      const dir = `artifacts/screenshots/a17-final/${theme}-${width}`;
      await mkdir(dir, { recursive: true });
      await page.screenshot({ path: `${dir}/mail-loading-fixture.png`, fullPage: true });
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
      const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      await writeFile(`artifacts/tests/a17-final-loading-${theme}-${width}.json`, JSON.stringify({ theme, width, errors: [], records: [{ state: 'mail-loading-fixture', layout, passes: result.passes.length, violations: result.violations, incomplete: result.incomplete.map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) })) }] }, null, 2));
      expect(result.violations).toEqual([]); expect(layout.scrollWidth).toBeLessThanOrEqual(width);
    } finally { release(); }
    await expect(page.locator('.mail-rows')).toHaveAttribute('aria-busy', 'false');
  });
}
