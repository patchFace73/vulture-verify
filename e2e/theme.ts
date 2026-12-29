import { expect, type Page } from '@playwright/test';
// The quick theme control is a switch (sun left = light, moon right = dark).
// Set it to the wanted side, clicking only when needed, and wait for the
// circular reveal to finish so screenshots never catch a half-drawn page.
export async function setTheme(page: Page, theme: string) {
  const toggle = page.getByRole('switch', { name: '深色模式', exact: true });
  const dark = theme === 'dark';
  if ((await toggle.getAttribute('aria-checked')) !== String(dark)) await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', String(dark));
  await expect(page.locator('html')).toHaveAttribute('data-theme', dark ? 'dark' : 'light');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme-transition');
}
