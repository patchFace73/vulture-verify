import { expect, type Page } from '@playwright/test';

// Use the current isolated browser session for fixture setup and cleanup.
export async function ownerApi(page: Page) {
  const session = await page.request.get('/auth/session');
  expect(session.status()).toBe(200);
  const headers = { Origin: new URL(page.url()).origin, 'X-CSRF-Token': (await session.json()).csrf };
  return async (path: string, method = 'GET', data?: unknown) => {
    const response = await page.request.fetch('/api/v1' + path, { headers, method, data });
    expect(response.ok(), method + ' ' + path + ' ' + response.status()).toBe(true);
    return response.json();
  };
}
