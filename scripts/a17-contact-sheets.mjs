import { chromium } from '@playwright/test';
import { readdir, readFile, mkdir } from 'node:fs/promises';
const root = `artifacts/screenshots/a17-${process.argv[2] || 'final'}`;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 1050 }, deviceScaleFactor: 1 });
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'sheets') continue;
    const files = (await readdir(`${root}/${entry.name}`)).filter(f => f.endsWith('.png')).sort();
    await mkdir(`${root}/sheets`, { recursive: true });
    for (let start = 0; start < files.length; start += 10) {
      const cards = await Promise.all(files.slice(start, start + 10).map(async file => `<figure><figcaption>${entry.name} / ${file.slice(0, -4)}</figcaption><img src="data:image/png;base64,${(await readFile(`${root}/${entry.name}/${file}`)).toString('base64')}"></figure>`));
      await page.setContent(`<html><head><style>body{margin:0;padding:12px;background:#ddd;font:12px system-ui}.grid{display:grid;grid-template-columns:repeat(5,1fr);gap:12px}figure{margin:0;height:500px;background:#fff}figcaption{height:28px;padding:4px}img{width:100%;height:470px;object-fit:contain;object-position:top}</style></head><body><div class="grid">${cards.join('')}</div></body></html>`);
      await page.locator('img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
      await page.screenshot({ path: `${root}/sheets/${entry.name}-${start / 10 + 1}.png`, fullPage: true });
    }
  }
} finally { await browser.close(); }
