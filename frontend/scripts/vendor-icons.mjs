// Writes src/assets/vendors/<key>.svg for every entry in src/utils/vendors.js.
// Self-hosted on purpose: asking an icon service would tell it which services
// the owner uses. The output is committed; run this only after adding a vendor:
//
//   npm i --ignore-scripts @lobehub/icons-static-svg simple-icons   (any empty directory)
//   npm i --ignore-scripts simple-icons@9.21.0                      (another one: icons later versions dropped)
//   node frontend/scripts/vendor-icons.mjs <directory> <directory of 9.21.0>
//
// Sources: Lobe Icons (MIT), Simple Icons (CC0-1.0). The marks remain their
// owners' trademarks and are used only to name the service they belong to.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { VENDORS } from '../src/utils/vendors.js'
const [recent, older] = process.argv.slice(2)
if (!recent || !older) { console.error('用法：vendor-icons.mjs <新版图标目录> <simple-icons 9.21.0 目录>'); process.exit(1) }
const PAPER = '#faf4e9', INK = '#111214', MIN_CONTRAST = 2.4, out = new URL('../src/assets/vendors/', import.meta.url)
const read = path => readFile(path, 'utf8').catch(() => null)
const luminance = hex => { const [r, g, b] = hex.match(/[0-9a-f]{2}/gi).map(x => { const v = parseInt(x, 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return r * 0.2126 + g * 0.7152 + b * 0.0722 }
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
const brands = {}
for (const path of [`${older}/node_modules/simple-icons/_data/simple-icons.json`, `${recent}/node_modules/simple-icons/data/simple-icons.json`]) {
  const data = JSON.parse(await readFile(path, 'utf8'))
  for (const icon of data.icons ?? data) brands[icon.slug ?? icon.title.toLowerCase().replace(/[^a-z0-9]/g, '')] = `#${icon.hex}`
}
async function artwork(key) {
  const lobe = `${recent}/node_modules/@lobehub/icons-static-svg/icons/${key}`, colour = await read(`${lobe}-color.svg`)
  if (colour) return { svg: colour, fill: INK }
  const mono = await read(`${lobe}.svg`)
  if (mono) return { svg: mono, fill: INK }
  for (const root of [recent, older]) { const svg = await read(`${root}/node_modules/simple-icons/icons/${key}.svg`); if (svg) return { svg, fill: brands[key] ?? INK } }
  return null
}
await rm(out, { recursive: true, force: true }); await mkdir(out, { recursive: true })
const missing = []
for (const key of Object.keys(VENDORS)) {
  const art = await artwork(key)
  if (!art) { missing.push(key); continue }
  const box = art.svg.match(/viewBox="([^"]+)"/)[1], attributes = art.svg.match(/<svg([^>]*)>/)[1], rule = attributes.match(/fill-rule="[^"]+"/)?.[0] ?? ''
  const body = art.svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').replace(/<title>[\s\S]*?<\/title>/, '').replaceAll('currentColor', art.fill)
  if (/<(script|image|foreignObject|use)\b|\son\w+=|href=/i.test(body)) throw new Error(`${key}: 图标含不允许的内容`)
  // One tile for all: paper, or ink where a brand colour would vanish on paper.
  const ground = contrast(art.fill, PAPER) < MIN_CONTRAST ? INK : PAPER
  await writeFile(new URL(`${key}.svg`, out), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34"><path fill="${ground}" d="M0 0h34v34H0z"/><svg x="5.5" y="5.5" width="23" height="23" viewBox="${box}" fill="${art.fill}" ${rule}>${body}</svg></svg>\n`)
}
if (missing.length) { console.error(`没有找到图标：${missing.join('、')}`); process.exit(1) }
console.log(`已生成 ${Object.keys(VENDORS).length} 个图标`)
