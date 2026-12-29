import { test, expect, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';

let client = 180;
async function login(page: Page, theme: string) {
  await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': `198.51.100.${client++}` });
  await page.addInitScript(t => { if (window === window.top) localStorage.setItem('vv-theme', t); }, theme);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/domain');
  await page.getByLabel('所有者密码').fill('local-e2e-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.mail-rows')).toHaveAttribute('aria-busy', 'false');
}
for (const theme of ['light', 'dark']) {
  test(`对比度 ${theme}: 正文、按钮和表单边界`, async ({ page }) => {
    await login(page, theme);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.getByLabel('邮件保留天数', { exact: true })).toBeVisible();
    const colors = await page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      const input = getComputedStyle(document.querySelector('input[type=number]')!);
      const primary = getComputedStyle(document.querySelector('button.primary')!);
      return { text: root.getPropertyValue('--text').trim(), muted: root.getPropertyValue('--muted').trim(), surfaces: ['--surface', '--background', '--hover'].map(p => root.getPropertyValue(p).trim()), border: input.borderTopColor, input: input.backgroundColor, primaryText: primary.color, primary: primary.backgroundColor };
    });
    const luminance = (value: string) => {
      const hex = value.replace('#', '');
      const components = value.startsWith('#') ? (hex.length === 3 ? [...hex].map(x => x + x) : hex.match(/../g)!).map(x => parseInt(x, 16)) : value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
      const [r, g, b] = components.map(c => { const v = c / 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
      return r * .2126 + g * .7152 + b * .0722;
    };
    const pair = (name: string, foreground: string, background: string, minimum: number) => {
      const a = luminance(foreground), b = luminance(background);
      return { name, foreground, background, minimum, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
    };
    const pairs = colors.surfaces.flatMap(bg => [pair('正文', colors.text, bg, 4.5), pair('次级文字', colors.muted, bg, 4.5)]);
    pairs.push(pair('表单边界', colors.border, colors.input, 3), pair('主按钮文字', colors.primaryText, colors.primary, 4.5));
    await writeFile(`artifacts/tests/a17-contrast-${theme}.json`, JSON.stringify({ theme, pairs }, null, 2));
    for (const result of pairs) expect(result.ratio, JSON.stringify(result)).toBeGreaterThanOrEqual(result.minimum);
  });
  test(`桌面键盘 ${theme}: 跳过导航与列表宽度`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await login(page, theme);
    const skip = page.getByRole('link', { name: '跳到主要内容', exact: true });
    await skip.focus(); await expect(skip).toBeInViewport();
    await page.keyboard.press('Enter'); await expect(page.getByRole('main')).toBeFocused();
    const separator = page.getByRole('separator', { name: '调整列表宽度', exact: true });
    await separator.focus(); await page.keyboard.press('ArrowRight');
    await expect(separator).toHaveAttribute('aria-valuenow', '380');
    expect((await page.locator('.mail-list-pane').boundingBox())!.width).toBe(380);
    await page.keyboard.press('End');
    expect((await page.locator('.mail-list-pane').boundingBox())!.width).toBe(480);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Width and sidebar collapse persist across reloads; collapsing hands the column to the list/reader.
    await page.getByRole('button', { name: '收起邮箱侧栏', exact: true }).click();
    await expect(page.locator('.mail-sidebar')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('button', { name: '展开邮箱侧栏', exact: true })).toBeVisible();
    expect((await page.locator('.mail-list-pane').boundingBox())!.width).toBe(480);
    await page.getByRole('button', { name: '展开邮箱侧栏', exact: true }).click();
    await expect(page.locator('.mail-sidebar')).toBeVisible();
  });
  test(`键盘 ${theme}: 手机阅读返回、抽屉打开弹窗与短横屏长表单`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await login(page, theme);
    const row = page.getByRole('button').filter({ hasText: '确认你的登录请求' });
    await row.focus(); await page.keyboard.press('Enter');
    await expect(page.locator('.reader')).toHaveAttribute('aria-busy', 'false');
    await expect.poll(() => page.locator('.reader').evaluate(el => el.contains(document.activeElement))).toBe(true);
    await page.getByRole('button', { name: '返回列表', exact: true }).click();
    await expect(row).toBeFocused();
    const drawerTrigger = page.getByRole('button', { name: '邮箱', exact: true });
    // Icon button: the name stays for assistive tech, the heading keeps its width.
    await expect(drawerTrigger.locator('svg')).toHaveCount(1);
    expect(await drawerTrigger.evaluate(el => [...el.childNodes].filter(n => n.nodeType === 3 && n.textContent!.trim()).length)).toBe(0);
    await drawerTrigger.click();
    await page.locator('.mail-sidebar:visible .new-mailbox').filter({ hasText: '创建邮箱' }).click();
    const dialog = page.locator('.app-dialog');
    await expect(dialog).toBeVisible();
    await expect(page.locator('.mail-navigation-drawer')).toBeHidden();
    await expect.poll(() => dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      const focus = await dialog.evaluate(el => ({ inside: el.contains(document.activeElement), active: document.activeElement?.outerHTML }));
      expect(focus, `Tab ${i}`).toMatchObject({ inside: true });
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(drawerTrigger).toBeFocused();
    await page.setViewportSize({ width: 812, height: 375 });
    await page.getByRole('button', { name: '菜单', exact: true }).click();
    await page.getByRole('button', { name: '2FA', exact: true }).click();
    const add = page.getByRole('button', { name: '添加验证器', exact: true });
    await add.click();
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(375);
    // Tab through every field and verify focused controls scroll into view.
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press('Tab');
      const focus = await dialog.evaluate(el => {
        const active = document.activeElement as HTMLElement;
        const r = active.getBoundingClientRect();
        const content = el.querySelector('.dialog-content')!.getBoundingClientRect();
        return { active: active.outerHTML, top: r.top, bottom: r.bottom, contentTop: content.top, contentBottom: content.bottom, inside: el.contains(active), visible: r.top >= 0 && r.bottom <= innerHeight && (active.closest('.dialog-heading') !== null || r.top >= content.top && r.bottom <= content.bottom), outline: getComputedStyle(active).outlineStyle };
      });
      expect(focus, `Tab ${i}: ${JSON.stringify(focus)}`).toMatchObject({ inside: true, visible: true }); expect(focus.outline).not.toBe('none');
    }
    await page.screenshot({ path: `artifacts/screenshots/a17-final/keyboard-${theme}-landscape.png`, fullPage: true });
    await page.keyboard.press('Escape'); await expect(add).toBeFocused();
  });
  test(`文字放大 ${theme}: 200% 与系统主题变化`, async ({ page, browser }) => {
    await page.setViewportSize({ width: 768, height: 960 });
    await login(page, theme);
    // Browser text-only enlargement simulation: double each computed font
    // once, without transforming pixels or claiming a native zoom test.
    const enlarge = async () => page.evaluate(() => {
      const elements = [...document.querySelectorAll<HTMLElement>('body *')];
      const sizes = elements.map(el => parseFloat(getComputedStyle(el).fontSize));
      elements.forEach((el, i) => el.style.fontSize = `${sizes[i] * 2}px`);
    });
    await page.getByRole('button', { name: '菜单', exact: true }).click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.getByLabel('新邮件验证码有效期', { exact: false })).not.toHaveValue('');
    await enlarge();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: '保存设置', exact: true }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('button', { name: '保存设置', exact: true })).toBeInViewport();
    // Full-page captures can paint offscreen fixed content at the document
    // scroll offset. Prove the unfocused skip link is outside the real viewport.
    expect(await page.locator('.skip-link').evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `artifacts/screenshots/a17-final/text-200-${theme}-viewport.png` });
    await page.screenshot({ path: `artifacts/screenshots/a17-final/text-200-${theme}.png`, fullPage: true });
    await page.reload();
    // A stored choice survives a system change (login() stored `theme`).
    await page.emulateMedia({ colorScheme: theme === 'light' ? 'dark' : 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    // Without a stored choice (a fresh browser) the theme follows the system.
    const fresh = await (await browser.newContext()).newPage();
    await fresh.goto('/');
    await fresh.emulateMedia({ colorScheme: 'dark' });
    await expect(fresh.locator('html')).toHaveAttribute('data-theme', 'dark');
    await fresh.emulateMedia({ colorScheme: 'light' });
    await expect(fresh.locator('html')).toHaveAttribute('data-theme', 'light');
    await fresh.context().close();
  });
}

test('SelectMenu 展开时按 Tab 将焦点移至下一控件而非 document.body', async ({ page }) => {
  await login(page, 'light');
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '2FA', exact: true }).click();
  await expect(page.getByRole('heading', { name: '2FA 验证器' })).toBeVisible();
  const trigger = page.getByRole('button', { name: /^按服务商筛选/ });
  await trigger.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('listbox')).toBeHidden();
  const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
  expect(activeTag).not.toBe('BODY');
  expect(activeTag).not.toBe('HTML');
});

test('CommandPalette 焦点 Tab 移至结果区后 Enter 仍可执行高亮项', async ({ page }) => {
  await login(page, 'light');
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '快速操作', exact: true });
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('提取规则');
  await expect(palette.getByRole('option', { name: /提取规则/ }).first()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Tab');
  await expect(palette.locator('.palette-scroll')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.getByRole('heading', { name: '提取规则', exact: true })).toBeVisible();
});
