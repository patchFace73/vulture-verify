// The heavy Chinese display face (Noto Sans SC Black, OFL-1.1) is ~17 MB, so
// the site ships a subset holding only characters that occur in frontend/src.
//
//   node scripts/display-font.mjs --check            (runs in every build)
//   node scripts/display-font.mjs <NotoSansSC[wght].ttf>   (rebuild the subset)
//
// Source file: https://github.com/google/fonts/tree/main/ofl/notosanssc
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const src = fileURLToPath(new URL('../src/', import.meta.url)), out = `${src}assets/fonts/vv-display-sc`
const files = (await readdir(src, { recursive: true })).filter(name => /\.(vue|js|css)$/.test(name))
// Fixed dynamic characters emitted by runtime formatters (e.g. toLocaleDateString
// in StandbyScreen) that never appear literally in frontend/src.
const DYNAMIC_CHARS = '年月日星期周天一二三四五六七八九十零〇'
// Strip HTML, block and line comments while skipping quoted strings and regex
// literals so patterns like /^https?:\/\//i never truncate Chinese text.
function stripComments(code, isCss = false) {
  let out = '', i = 0, lastSig = ''
  const canStartRegex = ch => !ch || '([,;:!&|?=+\\-*%~^{}\n'.includes(ch)
  while (i < code.length) {
    const ch = code[i]
    if (!isCss && code.startsWith('<!--', i)) {
      const end = code.indexOf('-->', i + 4)
      i = end === -1 ? code.length : end + 3
    } else if (code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2)
      i = end === -1 ? code.length : end + 2
    } else if (!isCss && code.startsWith('//', i)) {
      const end = code.indexOf('\n', i + 2)
      i = end === -1 ? code.length : end
    } else if (!isCss && ch === '/' && canStartRegex(lastSig)) {
      // Skip JS regex literal `[...]` / `\/` without mistaking `//` for a comment.
      let j = i + 1, inClass = false, closed = false
      while (j < code.length && code[j] !== '\n') {
        const rc = code[j++]
        if (rc === '\\' && j < code.length) { j++; continue }
        if (rc === '[') inClass = true
        else if (rc === ']') inClass = false
        else if (rc === '/' && !inClass) { closed = true; break }
      }
      if (closed) {
        out += code.slice(i, j)
        i = j
        lastSig = '/'
        continue
      }
      out += code[i++]
      lastSig = ch
    } else if (ch === '"' || ch === "'" || (!isCss && ch === '`')) {
      const quote = ch
      out += code[i++]
      while (i < code.length) {
        if (code[i] === '\\' && i + 1 < code.length) { out += code[i] + code[i + 1]; i += 2; continue }
        const c = code[i++]
        out += c
        if (c === quote) break
      }
      lastSig = quote
    } else {
      out += code[i++]
      if (!/\s/.test(ch)) lastSig = ch
      else if (ch === '\n' && !lastSig) lastSig = '\n'
    }
  }
  return out
}
const text = DYNAMIC_CHARS + (await Promise.all(files.map(async name => stripComments(await readFile(`${src}${name}`, 'utf8'), name.endsWith('.css'))))).join('')
const needed = [...new Set(text.match(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/g))].sort().join('')
const source = process.argv[2]
if (source === '--check') {
  const have = new Set(await readFile(`${out}.txt`, 'utf8')), missing = [...needed].filter(c => !have.has(c))
  if (missing.length) { console.error(`标题字体缺少 ${missing.length} 个字：${missing.join('')}\n请运行 node frontend/scripts/display-font.mjs <NotoSansSC[wght].ttf> 重新生成。`); process.exit(1) }
} else {
  if (!source) { console.error('用法：display-font.mjs --check | <NotoSansSC[wght].ttf>'); process.exit(1) }
  const { default: subsetFont } = await import('subset-font')
  const font = await subsetFont(await readFile(source), needed, { targetFormat: 'woff2', variationAxes: { wght: 900 } })
  await writeFile(`${out}.woff2`, font); await writeFile(`${out}.txt`, needed)
  console.log(`已生成 ${needed.length} 字，${(font.length / 1024).toFixed(0)} KB`)
}
