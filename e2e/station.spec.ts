import { ownerApi } from './owner-api';
import { test, expect, type Page } from '@playwright/test';

// Bulk mailbox deletion, command palette, standby screen and the ambient scene.
let client = 60;
test.use({ permissions: ['clipboard-read', 'clipboard-write'] });
test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': `198.51.100.${client++}` });
  await page.goto('/domain');
  await page.getByLabel('所有者密码').fill('local-e2e-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
});
const sidebar = (page: Page) => page.locator('.mail-sidebar');
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name, exact: true }).click();
// Real local API with the page's own session.
const post = (page: Page, path: string, body: unknown) => page.evaluate(async ([path, body]) => {
  const { csrf } = await (await fetch('/auth/session')).json();
  const response = await fetch(path as string, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}, [path, body] as const);
const accounts = (names: string[]) => names.map(n => `${n}----synthetic-password----client-id-123----synthetic-refresh`).join('\n');
const urlSources = (names: string[]) => JSON.stringify({ items: names.map(n => ({ name: n, address: `${n}@url.example`, config: { url: 'https://mail.example.com/api', mapping: { subject: 'subject', text: 'text' } } })) });

const SOURCES = [
  { page: '域名邮箱', path: '/domain', add: async (p: Page, n: string[]) => { for (const name of n) expect((await post(p, '/api/v1/mailboxes', { prefix: name.split('@')[0] })).status).toBe(201); }, names: ['bulkone@example.test', 'bulktwo@example.test', 'bulkstay@example.test'] },
  { page: 'Outlook Graph', path: '/outlook', add: (p: Page, n: string[]) => post(p, '/api/v1/outlook/import', { text: accounts(n), confirm: true, duplicates: 'skip' }), names: ['bulkone@graph.example', 'bulktwo@graph.example', 'bulkstay@graph.example'] },
  { page: 'IMAP', path: '/imap', add: (p: Page, n: string[]) => post(p, '/api/v1/imap/import', { text: accounts(n), confirm: true, duplicates: 'skip' }), names: ['bulkone@imap.example', 'bulktwo@imap.example', 'bulkstay@imap.example'] },
  { page: 'URL 邮箱', path: '/url', add: (p: Page, n: string[]) => post(p, '/api/v1/url-sources/import', { text: urlSources(n), confirm: true, duplicates: 'skip' }), names: ['bulkone', 'bulktwo', 'bulkstay'] }
];
for (const source of SOURCES) test(`${source.page}：选择多个邮箱后批量删除，保留历史，未选中的不受影响`, async ({ page }) => {
  await source.add(page, source.names);
  await page.goto(source.path);
  const row = (name: string) => sidebar(page).locator('.mailbox-item').filter({ hasText: name });
  await expect(row(source.names[2])).toBeVisible();
  await sidebar(page).getByRole('button', { name: '选择', exact: true }).click();
  await expect(sidebar(page).getByRole('button', { name: '删除所选邮箱', exact: true })).toBeDisabled();
  await row(source.names[0]).click(); await row(source.names[1]).click();
  await sidebar(page).getByRole('button', { name: '删除所选 2 个邮箱', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除 2 个邮箱' });
  await expect(dialog.getByRole('group', { name: '将删除的邮箱' }).getByRole('listitem')).toHaveCount(2);
  await expect(dialog.getByLabel('保留历史邮件', { exact: false })).toBeChecked();
  await dialog.getByRole('button', { name: '确认删除 2 个邮箱', exact: true }).click();
  await expect(page.getByText('2 个邮箱已删除，历史邮件保留')).toBeVisible();
  await expect(row(source.names[0])).toHaveCount(0); await expect(row(source.names[1])).toHaveCount(0);
  await expect(row(source.names[2])).toBeVisible();
  await expect(page.getByRole('toolbar', { name: '批量选择' })).toHaveCount(0);
  await page.getByLabel('显示历史连接', { exact: true }).check();
  await expect(row(source.names[0])).toContainText('已删除 · 历史');
});

test('批量删除并删历史要先解除保险；搜索后“全选”只选可见的地址；Shift 选范围', async ({ page }) => {
  for (const n of ['guarda', 'guardb', 'guardc', 'other1', 'other2', 'other3']) await post(page, '/api/v1/mailboxes', { prefix: n });
  await page.reload();
  const items = sidebar(page).locator('.mailbox-item'), bar = page.getByRole('toolbar', { name: '批量选择' });
  await expect(items.filter({ hasText: 'guardc' })).toBeVisible();
  await sidebar(page).getByRole('button', { name: '选择', exact: true }).click();
  await items.filter({ hasText: 'guarda' }).click();
  await items.filter({ hasText: 'guardc' }).click({ modifiers: ['Shift'] });
  await expect(bar).toContainText('已选 3 个');
  await items.filter({ hasText: 'guardb' }).click();
  await expect(bar).toContainText('已选 2 个');
  await sidebar(page).getByRole('button', { name: '完成', exact: true }).click();
  await sidebar(page).getByRole('button', { name: '选择', exact: true }).click();
  // The open mailbox stays on screen beside the matches but is not part of them.
  await sidebar(page).getByPlaceholder('搜索地址').fill('guard');
  await sidebar(page).getByRole('button', { name: '全选', exact: true }).click();
  await expect(bar).toContainText('已选 3 个');
  await sidebar(page).getByRole('button', { name: /^删除所选/ }).click();
  const dialog = page.getByRole('dialog', { name: '删除 3 个邮箱' }), confirm = dialog.getByRole('button', { name: '确认删除 3 个邮箱', exact: true });
  await dialog.getByLabel('一并删除本地邮件', { exact: false }).check();
  await expect(confirm).toBeDisabled();
  const guard = dialog.getByRole('switch', { name: /解除保险/ });
  await guard.focus(); await page.keyboard.press('Space');
  await expect(confirm).toBeEnabled();
  // Changing the choice lowers the guard again.
  await dialog.getByLabel('保留历史邮件', { exact: false }).check(); await dialog.getByLabel('一并删除本地邮件', { exact: false }).check();
  await expect(confirm).toBeDisabled();
  await guard.check(); await confirm.click();
  await expect(page.getByText('3 个邮箱与本地历史已删除', { exact: false })).toBeVisible();
  await sidebar(page).getByPlaceholder('搜索地址').fill('');
  await expect(items.filter({ hasText: 'guard' })).toHaveCount(0);
  await expect(items.filter({ hasText: 'other' })).toHaveCount(3);
});

test('批量删除失败时停在弹窗并说明原因，邮箱不变', async ({ page }) => {
  await sidebar(page).getByRole('button', { name: '选择', exact: true }).click();
  const items = sidebar(page).locator('.mailbox-item');
  const before = await items.count();
  await items.nth(0).click(); await items.nth(1).click();
  await page.route('**/api/v1/mailboxes/delete', route => route.fulfill({ status: 404, json: { status: 'error', error: { code: 'not_found', message: '所选邮箱中有不存在或已删除的，请刷新后重试' } } }));
  await sidebar(page).getByRole('button', { name: /^删除所选 2/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除 2 个邮箱', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('请刷新后重试');
  await page.keyboard.press('Escape');
  await expect(items).toHaveCount(before);
});

test('超过一页的邮件也能批量删除：按 50 封分批提交，撤销一次全部恢复', async ({ page }) => {
  test.setTimeout(120_000);
  const api = await ownerApi(page);
  const box = await api('/mailboxes', 'POST', { prefix: 'manyletters' });
  const path = '/mailboxes/' + box.id + '/messages';
  const deletes: string[][] = [], restores: string[][] = [];
  page.on('request', req => {
    const url = new URL(req.url()).pathname;
    if (url === '/api/v1' + path + '/delete') deletes.push(req.postDataJSON().ids);
    if (url === '/api/v1' + path + '/restore') restores.push(req.postDataJSON().ids);
  });
  const ids = async () => {
    const first = await api(path);
    const second = first.next_cursor ? await api(path + '?cursor=' + encodeURIComponent(first.next_cursor)) : { items: [] };
    return [...first.items, ...second.items].map(row => row.id).sort();
  };
  try {
    for (let i = 0; i < 70; i++) {
      const response = await page.request.post('/cdn-cgi/handler/email?from=sender%40example.test&to=' + encodeURIComponent(box.address), {
        data: ['From: sender@example.test', 'To: ' + box.address, 'Subject: Mail ' + i,
          'Message-ID: <' + crypto.randomUUID() + '@example.test>', '', 'Letter ' + i].join('\r\n')
      });
      expect(response.ok()).toBe(true);
    }
    const before = await ids();
    expect(new Set(before).size).toBe(70);
    await page.reload();
    await sidebar(page).getByRole('button', { name: /^manyletters@/ }).click();
    await page.getByRole('button', { name: '加载更多', exact: true }).click();
    await expect(page.locator('.mail-row')).toHaveCount(70);
    await page.locator('.mail-list-pane').getByRole('button', { name: '选择', exact: true }).click();
    await page.getByRole('button', { name: '全选本页', exact: true }).click();
    await page.getByRole('button', { name: '删除所选', exact: true }).click();
    await page.getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(page.locator('.undo-bar')).toContainText('已删除 70 封邮件');
    expect(deletes.map(batch => batch.length)).toEqual([50, 20]);
    expect(deletes.flat().sort()).toEqual(before);
    expect(await ids()).toEqual([]);
    await page.locator('.undo-bar').getByRole('button', { name: '撤销', exact: true }).click();
    await expect(page.getByText('已恢复 70 封邮件')).toBeVisible();
    expect(restores.map(batch => batch.length)).toEqual([50, 20]);
    expect(restores.flat().sort()).toEqual(before);
    expect(await ids()).toEqual(before);
  } finally {
    await api('/mailboxes/' + box.id + '?history=delete', 'DELETE');
  }
});

test('快速查找：Ctrl+K 打开，跨来源打开邮箱，回车复制 2FA 动态码；弹窗打开时不抢键盘', async ({ page }) => {
  await post(page, '/api/v1/outlook/import', { text: accounts(['palette@graph.example']), confirm: true, duplicates: 'skip' });
  expect((await post(page, '/api/v1/otp/entries', { name: 'pal@acme.example', issuer: 'Palette Co', kind: 'totp', secret: 'NBSWY3DPO5XXE3DE', algorithm: 'SHA1', digits: 6, period: 30, counter: 0, icon: 'key', notes: '' })).status).toBe(201);
  const palette = page.getByRole('dialog', { name: '快速操作' }), input = palette.getByRole('combobox');
  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await input.fill('palette@graph');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/outlook$/);
  await expect(page.locator('.mailbox-address')).toHaveText('palette@graph.example');
  await page.keyboard.press('Control+k');
  await input.fill('palette co');
  await expect(palette.getByRole('option').first()).toContainText('复制动态码');
  await page.keyboard.press('Enter');
  await expect(page.getByText('已复制 Palette Co 的动态码')).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/^\d{6}$/);
  await expect(palette).toBeHidden();
  await page.locator('.mail-sidebar').getByRole('button', { name: '导入账号', exact: true }).click();
  await expect(page.getByLabel('或粘贴账号')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(palette).toHaveCount(0);
});

test('待机画面：不显示邮件内容，唤醒按键不影响下层页面，焦点还原；动画可暂停并记住', async ({ page }) => {
  await page.route('**/api/v1/mailboxes?source=imap*', route => route.fulfill({ json: { items: [] } }));
  const enter = page.getByRole('button', { name: '进入待机画面', exact: true }), standby = page.getByRole('dialog', { name: '待机画面' });
  await enter.click();
  await expect(standby).toContainText('个邮箱');
  await expect(standby).not.toContainText('482913'); await expect(standby).not.toContainText('Acme');
  // Tab reaches the buttons instead of waking; the choice about auto standby is kept.
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '不再自动进入', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '闲置 5 分钟后自动进入', exact: true })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(standby).toHaveCount(0);
  await expect(enter).toBeFocused();
  // Clicking blank standby area wakes cleanly (not just on the lock rings).
  await enter.click();
  await expect(standby).toBeVisible();
  await standby.locator('canvas').click({ position: { x: 20, y: 20 } });
  await expect(standby).toHaveCount(0);
  await page.getByRole('button', { name: '暂停画面动画', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: '播放画面动画', exact: true })).toBeVisible();
});

test('登录舱门：输错密码仍锁着；登录后页面立即可用，舱门打开后移除；退出后重新锁上', async ({ page }) => {
  const gate = page.locator('.gate');
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(gate).toBeVisible();
  await page.getByLabel('所有者密码').fill('wrong-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(gate).not.toHaveClass(/opening/);
  await page.getByLabel('所有者密码').fill('local-e2e-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  // The leaving form is already out of reach: one main region, one theme switch.
  await expect(page.getByRole('main')).toHaveCount(1);
  // The opening picture is on top but never in the way of the pointer.
  await expect(gate).toHaveClass(/opening/);
  await page.locator('.mail-sidebar').getByRole('button', { name: /^trash@/ }).click();
  await expect(page.locator('.mailbox-address')).toHaveText('trash@example.test');
  await expect(gate).toHaveCount(0);
});

test('常驻画面反映未读：标题牌写明数量；关闭弹窗后可立刻快速查找', async ({ page }) => {
  const caption = page.locator('.hatch-caption');
  await expect(caption).toHaveText(/^\d+ 封未读$/);
  await page.route('**/api/v1/mailboxes?source=imap*', route => route.fulfill({ json: { items: [] } }));
  await nav(page, 'IMAP');
  await expect(caption).toHaveText('全部已读');
  await page.locator('.mail-sidebar').getByRole('button', { name: '导入账号', exact: true }).click();
  await expect(page.locator('.app-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: '快速操作' })).toBeVisible();
});

test('闲置 5 分钟自动进入待机，点击返回；减少动态效果时不自动进入', async ({ page }) => {
  await page.clock.install(); await page.reload();
  await expect(page.locator('.mailbox-address')).toBeVisible();
  await page.clock.fastForward(4 * 60_000);
  await expect(page.getByRole('dialog', { name: '待机画面' })).toHaveCount(0);
  await page.clock.fastForward(80_000);
  await expect(page.getByRole('dialog', { name: '待机画面' })).toBeVisible();
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '待机画面' })).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.fastForward(7 * 60_000);
  await expect(page.getByRole('dialog', { name: '待机画面' })).toHaveCount(0);
});

test('选中滑块在文字下方：导航、地址、邮件、设置分类和快速查找的当前项都可见可点', async ({ page }) => {
  // The slab is a sibling of the rows; a stacking mistake hides the label without any other symptom.
  const labelOnTop = (selector: string) => expect.poll(() => page.locator(selector).first().evaluate(el => {
    const r = el.getBoundingClientRect(), top = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2), slab = el.closest('nav, .glide-host, .palette-scroll')?.querySelector('.glide b');
    if (!slab) return 'no slab';
    (slab.closest('.glide') as HTMLElement).style.pointerEvents = 'auto';
    const order = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    (slab.closest('.glide') as HTMLElement).style.pointerEvents = '';
    const text = order.findIndex(e => el.contains(e)), ink = order.findIndex(e => e.closest('.glide'));
    return top.length > 0 && text !== -1 && ink !== -1 && text < ink ? 'ok' : `text ${text}, slab ${ink}`;
  })).toBe('ok');
  await page.locator('.mail-sidebar').getByRole('button', { name: /^personal@/ }).click();
  await page.locator('.mail-row').first().click();
  await labelOnTop('.app-header nav [aria-current=page]'); await labelOnTop('.mailbox-item.active'); await labelOnTop('.mail-row.selected');
  await page.keyboard.press('Control+k');
  await labelOnTop('.palette [aria-selected=true]');
  await page.keyboard.press('Escape');
  await nav(page, '设置');
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '安全', exact: true }).click();
  await labelOnTop('.settings-tabs [aria-current=page]');
});

test('登录：可显示 / 隐藏密码，首尾空格有提示，登录后恢复为隐藏', async ({ page }) => {
  await page.getByRole('button', { name: '退出', exact: true }).click();
  const input = page.getByLabel('所有者密码');
  await expect(input).toHaveAttribute('type', 'password');
  await input.fill('local-e2e-password ');
  await expect(page.getByText('密码前后有空格', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '显示密码', exact: true }).click();
  await expect(input).toHaveAttribute('type', 'text');
  await expect(input).toBeFocused(); // the pointer does not take the caret out of the field
  await input.press('End'); await input.press('Backspace');
  await expect(page.getByText('密码前后有空格', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(input).toHaveAttribute('type', 'password');
  await expect(input).toHaveValue('');
});

test('外观与动效：换页大动画可关可试播，标题文字三种样式，刷新和退出后仍然有效', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toBeVisible();
  const sweepSelector = 'div[aria-hidden="true"]:has(> i):has(> p)';
  const wipe = page.locator(sweepSelector);
  const section = page.locator('.settings-section');
  const plate = page.getByRole('main').getByText('工作空间', { exact: true });
  const angle = (target: typeof plate) => target.evaluate(el => {
    const transform = getComputedStyle(el).transform;
    const matrix = transform === 'none' ? new DOMMatrix() : new DOMMatrix(transform);
    return Math.round(Math.atan2(matrix.b, matrix.a) * 180 / Math.PI);
  });
  await page.clock.fastForward(1100); // Advance beyond the one-second sweep throttle.
  await nav(page, 'Outlook Graph'); await expect(wipe).toHaveCount(1); await expect(wipe).toHaveCount(0);
  await nav(page, '设置');
  expect(await angle(plate)).toBe(-3);
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '外观与动效', exact: true }).click();
  const toggle = section.getByRole('switch', { name: /^换页大动画/ });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await page.clock.fastForward(1100);
  await section.getByRole('button', { name: '看一次', exact: true }).click(); // a preview still plays while it is off
  await expect(wipe).toHaveCount(1); await expect(wipe).toHaveCount(0);
  // Text upright: nothing is turned any more, the plate keeps its slanted outline.
  await section.getByRole('radio', { name: /^文字端正/ }).check();
  expect(await angle(plate)).toBe(0);
  const outline = () => plate.evaluate(el => getComputedStyle(el).clipPath);
  expect(await outline()).toContain('polygon');
  await section.getByRole('radio', { name: /^全部端正/ }).check();
  expect(await outline()).toContain('inset');
  await page.reload();
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  expect(await angle(plate)).toBe(0);
  // With the sweep off, changing pages never creates it.
  await page.evaluate(selector => {
    (window as any).sweeps = 0;
    new MutationObserver(list => {
      for (const mutation of list) for (const node of mutation.addedNodes) {
        if (node instanceof Element && node.matches(selector)) (window as any).sweeps++;
      }
    }).observe(document.body, { childList: true, subtree: true });
  }, sweepSelector);
  await page.clock.fastForward(1100);
  for (const name of ['域名邮箱', 'Outlook Graph', 'IMAP']) await nav(page, name);
  await page.clock.fastForward(1100);
  expect(await page.evaluate(() => (window as any).sweeps)).toBe(0);
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByLabel('所有者密码')).toBeVisible();
  expect(await angle(page.locator('form').filter({ has: page.getByLabel('所有者密码') }))).toBe(0);
});

test('服务图标：邮件按发件地址识别，冒充的显示名不给图标；2FA、规则和邮箱也有图标；图标来自本站', async ({ page }) => {
  const outside: string[] = [];
  page.on('request', r => { if (!r.url().startsWith('http://127.0.0.1:8788') && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) outside.push(r.url()); });
  expect((await post(page, '/api/v1/mailboxes', { prefix: 'cursor' })).status).toBe(201);
  for (const [from, subject] of [['GitHub <noreply@github.com>', 'Real one'], ['GitHub <noreply@github.com.evil.example>', 'Fake one'], ['Kiro <no-reply@signin.aws>', 'Kiro one'], ['xAI <noreply@x.ai>', 'Grok sign-in']]) {
    const raw = `From: ${from}\r\nTo: cursor@example.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@m.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\nhello\r\n`;
    expect((await page.request.post(`/cdn-cgi/handler/email?from=${encodeURIComponent(from.match(/<(.+)>/)![1])}&to=cursor%40example.test`, { data: raw })).ok()).toBe(true);
  }
  await page.reload();
  const box = sidebar(page).getByRole('button', { name: /^cursor@/ });
  await expect(box.locator('[data-vendor=cursor]')).toBeVisible();
  await box.click();
  const row = (subject: string) => page.locator('.mail-row').filter({ hasText: subject });
  await expect(row('Real one').locator('[data-vendor=github]')).toBeVisible();
  await expect(row('Kiro one').locator('[data-vendor=kiro]')).toBeVisible();
  await expect(row('Grok sign-in').locator('[data-vendor=grok]')).toBeVisible();
  await expect(row('Fake one').locator('[data-vendor]')).toHaveCount(0);
  await expect(row('Fake one').locator('svg.emblem')).toHaveCount(1);
  expect(await row('Real one').locator('[data-vendor]').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await row('Kiro one').click();
  await expect(page.locator('.reader-title [data-vendor=kiro]')).toBeVisible();
  expect((await post(page, '/api/v1/otp/entries', { name: 'me', issuer: 'Codex', kind: 'totp', secret: 'NBSWY3DPO5XXE3DF', algorithm: 'SHA1', digits: 6, period: 30, counter: 0, icon: 'key', notes: '' })).status).toBe(201);
  await nav(page, '2FA');
  await expect(page.locator('.otp-entry').filter({ hasText: 'Codex' }).locator('[data-vendor=codex]')).toBeVisible();
  await nav(page, '提取规则');
  await expect(page.locator('.rules-all [data-vendor]')).toHaveCount(7);
  expect(outside).toEqual([]);
});

test('登录卡占满右侧：各种窗口下都完整可见、上下居中、与舱门成比例，下方没有其他文字', async ({ page }) => {
  await page.getByRole('button', { name: '退出', exact: true }).click();
  const card = page.locator('.login-panel');
  await expect(card).toBeVisible();
  await expect(page.getByText('集中在此')).toHaveCount(0);
  for (const [width, height] of [[1920, 1080], [1440, 900], [1536, 730], [1366, 650], [1024, 700]]) {
    await page.setViewportSize({ width, height });
    const at = `${width}x${height}`, box = (await card.boundingBox())!;
    expect(box.y, at).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, at).toBeLessThanOrEqual(height);
    expect(Math.abs(box.y + box.height / 2 - height / 2), at).toBeLessThan(8);
    expect(box.height / height, at).toBeGreaterThan(0.72);
    expect(box.x + box.width, at).toBeLessThan(width);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), at).toBe(true);
  }
});
