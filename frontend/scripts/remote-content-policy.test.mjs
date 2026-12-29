import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { provablyLocal, isHttpsOrLocal, srcsetIsLocal, cleanCss, extractDirection, blockRemoteContent, TRANSPARENT_PIXEL } from '../src/utils/remote-content-policy.js'

test('provablyLocal 仅放行 cid: 与安全光栅图片 data URI，拒绝 svg+xml 与相对路径', () => {
  assert.equal(provablyLocal(''), true)
  assert.equal(provablyLocal('cid:logo@example.com'), true)
  assert.equal(provablyLocal('data:image/png;base64,AAAA'), true)
  assert.equal(provablyLocal('data:image/jpeg;base64,AAAA'), true)
  assert.equal(provablyLocal('data:image/gif;base64,AAAA'), true)
  assert.equal(provablyLocal('data:image/webp;base64,AAAA'), true)
  assert.equal(provablyLocal('data:image/svg+xml;utf8,<svg/>'), false)
  assert.equal(provablyLocal('https://tracker.invalid/pixel.gif'), false)
  assert.equal(provablyLocal('/relative/pixel.png'), false)
  assert.equal(provablyLocal('javascript:alert(1)'), false)
})

test('srcsetIsLocal 校验每个候选项', () => {
  assert.equal(srcsetIsLocal('cid:a 1x, data:image/png;base64,AA 2x'), true)
  assert.equal(srcsetIsLocal('cid:a 1x, https://tracker.invalid/2x.png 2x'), false)
})

test('cleanCss 始终剥离 @import 且不破坏非 URL 冒号字符串；未授权时拦截 CSS url/image-set 和转义绕过', () => {
  let blocked = 0
  const keepContent = cleanCss('p::before { content: "Time: 12:00"; } .bg { background: url("https://tracker.invalid/a.png"); }', {
    allowRemote: false,
    onBlocked: () => { blocked++ }
  })
  assert.equal(blocked, 1)
  assert.ok(keepContent.includes('content: "Time: 12:00"'))
  assert.ok(!keepContent.includes('tracker.invalid'))

  blocked = 0
  const withImport = cleanCss('@import url("https://evil.invalid/steal.css"); body { background: url("https://ok.invalid/a.png"); }', {
    allowRemote: true,
    onBlocked: () => { blocked++ }
  })
  assert.equal(blocked, 1)
  assert.ok(!withImport.includes('evil.invalid'))
  assert.ok(withImport.includes('https://ok.invalid/a.png'))

  blocked = 0
  const escaped = cleanCss('div { background: \\75 rl("https://tracker.invalid/x.png"); }', {
    allowRemote: false,
    onBlocked: () => { blocked++ }
  })
  assert.equal(blocked, 1)
  assert.ok(!escaped.includes('tracker.invalid'))
})

test('extractDirection 保留 RTL/LTR 邮件书写方向且不误匹配 data-dir', () => {
  assert.equal(extractDirection('<html dir="rtl"><body>hi</body></html>'), 'rtl')
  assert.equal(extractDirection("<body dir='LTR'>hi</body>"), 'ltr')
  assert.equal(extractDirection('<body data-dir="rtl">hi</body>'), '')
  assert.equal(extractDirection('<p>no dir</p>'), '')
})

test('cleanCss 拦截含括号/引号 URL、多候选 image-set、image()/cross-fade()、无空格与转义 @import 及 HTML 注释包裹', () => {
  const cases = [
    ['.a{background:url("https://tracker.invalid/pixel(1).gif")}', 'tracker.invalid', 1],
    ['.a{background:url("https://tracker.invalid/O\'Reilly.png")}', 'tracker.invalid', 1],
    ['.a{background:image-set("data:image/png;base64,AA" 1x, "https://tracker.invalid/2x.png" 2x)}', 'tracker.invalid', 1],
    ['.a{background:-webkit-image-set(url("data:image/png;base64,AA") 1x, "https://tracker.invalid/2x.png" 2x)}', 'tracker.invalid', 1],
    ['.a{background:image("https://tracker.invalid/x.png")}', 'tracker.invalid', 1],
    ['.a{background:cross-fade("https://tracker.invalid/a.png", "https://tracker.invalid/b.png", 50%)}', 'tracker.invalid', 2],
    ['@import"https://evil.invalid/steal.css";.ok{color:red}', 'evil.invalid', 1],
    ['@import/**/url("https://evil.invalid/steal.css");.ok{color:red}', 'evil.invalid', 1],
    ['@\\69 mport"https://evil.invalid/steal.css";.ok{color:red}', 'evil.invalid', 1],
    ['<!-- .a{background:url("https://tracker.invalid/commented.png")} -->', 'tracker.invalid', 1]
  ]
  for (const [css, forbidden, expected] of cases) {
    let blocked = 0
    const cleaned = cleanCss(css, { allowRemote: false, onBlocked: () => { blocked++ } })
    assert.equal(blocked, expected, `blocked count mismatch for: ${css}`)
    assert.ok(!cleaned.includes(forbidden), `forbidden URL survived in: ${cleaned}`)
  }

  let importBlocked = 0
  const allowRemote = cleanCss('@\\69 mport"https://evil.invalid/s.css";.a{background:url("http://insecure.invalid/a.png")}.b{background:url("https://ok.invalid/b.png")}', {
    allowRemote: true,
    onBlocked: () => { importBlocked++ }
  })
  assert.equal(importBlocked, 1)
  assert.ok(!allowRemote.includes('evil.invalid'))
  assert.ok(!allowRemote.includes('insecure.invalid'))
  assert.ok(allowRemote.includes('https://ok.invalid/b.png'))
})

test('blockRemoteContent 真实 DOM 测试：透明像素占位、legacy style 注释、allowRemote 同源/协议相对阻断、CSS3 语法绕过与 SVG use 片段放行', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const win = dom.window

  // 1. <img src> keeps transparent pixel src attribute instead of deleting it.
  const imgRes = blockRemoteContent('<img src="https://tracker.invalid/px.gif" alt="logo">', { allowRemote: false, win })
  assert.equal(imgRes.blocked, 1)
  assert.ok(imgRes.html.includes(`src="${TRANSPARENT_PIXEL}"`), imgRes.html)
  assert.ok(!imgRes.html.includes('tracker.invalid'))

  // 2. Legacy HTML comment wrapper inside <style> is preserved and remote url() counted/blocked.
  const styleRes = blockRemoteContent('<style><!-- .hero { color: red; background: url("https://tracker.invalid/bg.png"); } --></style><p class="hero">hi</p>', { allowRemote: false, win })
  assert.equal(styleRes.blocked, 1)
  assert.ok(styleRes.html.includes('color: red'), styleRes.html)
  assert.ok(!styleRes.html.includes('tracker.invalid'), styleRes.html)

  // 3. allowRemote: true still rejects relative /api/v1/probe, protocol-relative //evil.invalid and http://.
  const allowRes = blockRemoteContent(
    '<img src="/api/v1/probe"><img src="//evil.invalid/a.png"><img src="http://insecure.invalid/b.png"><img src="https://cdn.example.org/ok.png">',
    { allowRemote: true, win }
  )
  assert.ok(!allowRes.html.includes('/api/v1/probe'), allowRes.html)
  assert.ok(!allowRes.html.includes('evil.invalid'), allowRes.html)
  assert.ok(!allowRes.html.includes('insecure.invalid'), allowRes.html)
  assert.ok(allowRes.html.includes('https://cdn.example.org/ok.png'), allowRes.html)

  // 4. Three CSS Syntax Level 3 bypass vectors + src() function.
  const css3Cases = [
    // Unescaped newline terminates bad-string-token; subsequent rule must still be scanned.
    '.a{content:"unterminated\n}.b{background:url("https://tracker.invalid/after-newline.png")}',
    // CRLF after hex escape must normalize to LF and still match @import.
    '@\\69\r\nmport url("https://evil.invalid/crlf.css");.ok{color:blue}',
    // Quote inside unquoted url(...) triggers bad-url-token instead of desyncing into string mode.
    '.a{background:url(bad"https://tracker.invalid/x.png)}.b{background:url("https://tracker.invalid/y.png")}',
    // CSS Values 4 src() function.
    '.a{background:src("https://tracker.invalid/src-func.png")}'
  ]
  for (const css of css3Cases) {
    let blocked = 0
    const out = cleanCss(css, { allowRemote: false, onBlocked: () => { blocked++ } })
    assert.ok(blocked >= 1, `expected block for: ${css}`)
    assert.ok(!out.includes('tracker.invalid') && !out.includes('evil.invalid'), `leaked URL in: ${out}`)
  }

  // 5. Same-document SVG is stripped by HTML profile; CSS var() indirection & element() are blocked even when allowRemote: true.
  const varBypass = blockRemoteContent(
    '<style>:root{--u:"//evil.invalid/steal.png";--brand:#111}.hero{color:var(--brand);background:image-set(var(--u) 1x)}.el{background:element(#x)}</style><p class="hero">订单 CID:482910</p><img src="cid:a&amp;b@mail">',
    { allowRemote: true, win, cidMap: { 'a&b@mail': 'blob:cid-inline-1' } }
  )
  assert.ok(varBypass.html.includes('color:var(--brand)'), varBypass.html)
  assert.ok(!varBypass.html.includes('var(--u)'), varBypass.html)
  assert.ok(!varBypass.html.includes('element(#x)'), varBypass.html)
  assert.ok(varBypass.html.includes('订单 CID:482910'), varBypass.html)
  assert.ok(varBypass.html.includes('src="blob:cid-inline-1"'), varBypass.html)
  const varBlocked = blockRemoteContent('<style>.hero{background:image-set(var(--u) 1x)}</style>', { allowRemote: false, win })
  assert.equal(varBlocked.blocked, 1)
  assert.ok(varBlocked.html.includes(TRANSPARENT_PIXEL))

  // 6. data: cid: images, multi-candidate srcset with data:, <td background="cid:...">, and image-set(... type("image/png")).
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const cidData = blockRemoteContent(
    `<style>.hero{background-image:image-set("${tinyPng}" type("image/png"))}</style><table><tr><td background="cid:bg@mail"><img src="cid:logo@mail" srcset="cid:logo@mail 1x, cid:logo@mail 2x"></td></tr></table>`,
    { allowRemote: false, win, cidMap: { 'bg@mail': tinyPng, 'logo@mail': tinyPng } }
  )
  assert.equal(cidData.blocked, 0, `expected 0 blocked for local cid/type(), got ${cidData.blocked}: ${cidData.html}`)
  assert.ok(cidData.html.includes(`type("image/png")`), cidData.html)
  assert.ok(cidData.html.includes(`background="${tinyPng}"`), cidData.html)
  assert.ok(cidData.html.includes(`src="${tinyPng}"`), cidData.html)
  assert.ok(cidData.html.includes(`srcset="${tinyPng} 1x, ${tinyPng} 2x"`), cidData.html)

  // 7. Trailing backslash / escaped newline in cleanCss terminate; <picture><source srcset>; multi-comment/CDATA <style>; @font-face actionableBlocked separation; %40 CID fallback.
  for (const tricky of ['.a{color:red\\', '.b{background:url("x")\\', '.c{content:"ok\\\n"}', '.d{color:blue}\\']) {
    const res = cleanCss(tricky, { allowRemote: false })
    assert.equal(typeof res, 'string')
  }
  const picLocal = blockRemoteContent(
    '<picture><source srcset="cid:a%40mail 1x"><img src="cid:a%40mail"></picture>',
    { allowRemote: false, win, cidMap: { 'a@mail': tinyPng } }
  )
  assert.equal(picLocal.blocked, 0)
  assert.equal(picLocal.actionableBlocked, 0)
  assert.ok(picLocal.html.includes(`srcset="${tinyPng} 1x"`), picLocal.html)
  assert.ok(picLocal.html.includes(`src="${tinyPng}"`), picLocal.html)

  const picRemote = blockRemoteContent(
    '<picture><source srcset="https://tracker.invalid/a.webp 1x"><img src="data:image/png;base64,AA"></picture>',
    { allowRemote: false, win }
  )
  assert.equal(picRemote.blocked, 1)
  assert.equal(picRemote.actionableBlocked, 1)
  assert.ok(!picRemote.html.includes('tracker.invalid'), picRemote.html)

  const atOnly = blockRemoteContent(
    '<style><!-- .a{color:red} -->/* */<![CDATA[ .b{color:blue} ]]><!-- @import url("https://evil.invalid/x.css"); @font-face{font-family:X;src:url("https://evil.invalid/f.woff2")} --></style><p class="a b">ok</p>',
    { allowRemote: false, win }
  )
  assert.equal(atOnly.actionableBlocked, 0)
  assert.ok(atOnly.blocked >= 1)
  assert.ok(atOnly.html.includes('.a{color:red}') && atOnly.html.includes('.b{color:blue}'), atOnly.html)
  assert.ok(!atOnly.html.includes('evil.invalid'), atOnly.html)

  // 8. WHATWG § 4.8.4.2.1 srcset differential smuggling, @media without semicolon before }, and actionableBlocked precision.
  const nbspSmuggle = blockRemoteContent(
    `<img srcset="data:image/png;base64,AAAA\u00A0(, data:image/svg+xml;utf8,<svg></svg> 1x)">`,
    { allowRemote: false, win }
  )
  assert.ok(!nbspSmuggle.html.includes('svg+xml'), nbspSmuggle.html)
  assert.ok(nbspSmuggle.blocked >= 1)
  assert.equal(nbspSmuggle.actionableBlocked, 0)

  const nestedParensFalse = blockRemoteContent(
    `<picture><source srcset="cid:x ((1x), //evil.invalid/steal.png 1x, a )"><img src="cid:x"></picture>`,
    { allowRemote: false, win, cidMap: { x: tinyPng } }
  )
  assert.ok(!nestedParensFalse.html.includes('evil.invalid'), nestedParensFalse.html)
  assert.ok(nestedParensFalse.blocked >= 1)

  const nestedParensTrue = blockRemoteContent(
    `<picture><source srcset="cid:x ((1x), //evil.invalid/steal.png 1x, a )"><img src="cid:x"></picture>`,
    { allowRemote: true, win, cidMap: { x: tinyPng } }
  )
  assert.ok(!nestedParensTrue.html.includes('evil.invalid'), nestedParensTrue.html)

  const mediaKeepBrace = cleanCss('@media screen { @import url("https://evil.invalid/x.css") } .ok { color: green }', { allowRemote: false })
  assert.equal(mediaKeepBrace.replace(/[^{}]/g, ''), '{}{}', `unbalanced braces in: ${mediaKeepBrace}`)
  assert.ok(!mediaKeepBrace.includes('evil.invalid'))

  const nonActionable = blockRemoteContent(
    '<img src="http://plain.invalid/a.png"><img src="/rel.png"><img src="data:image/svg+xml;utf8,<svg/>"><style>.e{background:element(#x)}</style>',
    { allowRemote: false, win }
  )
  assert.ok(nonActionable.blocked >= 4, `blocked=${nonActionable.blocked}`)
  assert.equal(nonActionable.actionableBlocked, 0)

  // 9. Round 8: CSS bad-url / unclosed comment / url(/*)*/ desync and ASCII-only whitespace trimming.
  const badUrlDesyncFalse = blockRemoteContent(
    '<style>.a { background: image-set(url(a") 1x); } /*"x))"*/ .c { background: url(https://tracker.invalid/steal.png); } /*"*/</style>',
    { allowRemote: false, win }
  )
  assert.ok(!badUrlDesyncFalse.html.includes('tracker.invalid'), badUrlDesyncFalse.html)
  assert.ok(badUrlDesyncFalse.actionableBlocked >= 1, `expected actionableBlocked>=1, got ${badUrlDesyncFalse.actionableBlocked}`)

  // In CSS Syntax Level 3, `url("a" "b)/*")` closes after `"b)/*"`, so the
  // trailing `"*/ ); } .c { ... } /*"` is an inert quoted string (cssRules has
  // only `.a { }`), while real rules following it (`.c` in v2b, `.d` in v2c) are sanitized.
  const quotedExtraString = cleanCss(
    '.a { background: image-set(url("a" "b)/*") 1x) "*/ ); } .c { background: url(https://tracker.invalid/v2.png); } /*"*/ .d { background: url(https://tracker.invalid/v3.png); }',
    { allowRemote: false }
  )
  assert.ok(!quotedExtraString.includes('v3.png'), quotedExtraString)
  const v2Style = win.document.createElement('style')
  v2Style.textContent = quotedExtraString
  win.document.head.appendChild(v2Style)
  assert.ok([...(v2Style.sheet?.cssRules || [])].every(r => !r.cssText.includes('tracker.invalid')), quotedExtraString)
  v2Style.remove()
  const quotedExtraRule = cleanCss(
    '.a { background: image-set(url("a" "b)/*") 1x); } .c { background: url(https://tracker.invalid/v2.png); }',
    { allowRemote: false }
  )
  assert.ok(!quotedExtraRule.includes('tracker.invalid'), quotedExtraRule)

  const badUrlDesyncTrue = blockRemoteContent(
    '<style>.a { background: image-set(url(a") 1x); } /*"x))"*/ .c { background: url(/api/v1/probe); } /*"*/</style>',
    { allowRemote: true, win }
  )
  assert.ok(!badUrlDesyncTrue.html.includes('/api/v1/probe'), badUrlDesyncTrue.html)

  const commentBeforeQuote = cleanCss('.a{background:url(/*)*/"quoted")} .c{background:url(https://tracker.invalid/c.png)}', { allowRemote: false })
  assert.ok(!commentBeforeQuote.includes('tracker.invalid'), commentBeforeQuote)

  const fakeCloseInComment = cleanCss(
    '.a { background: image-set(url("data:image/png;base64,AA") /*) 1x); } */ ); } .c { background: url(https://tracker.invalid/real-escape.png); }',
    { allowRemote: false }
  )
  assert.ok(!fakeCloseInComment.includes('tracker.invalid'), fakeCloseInComment)

  const unclosedFuncComment = cleanCss(
    '.a{background:image-set(url("data:image/png;base64,AA") /*)}.b{background:url(https://tracker.invalid/u.png)}',
    { allowRemote: false }
  )
  assert.ok(unclosedFuncComment.endsWith('*/)'), unclosedFuncComment)
  const unclosedStyle = win.document.createElement('style')
  unclosedStyle.textContent = unclosedFuncComment
  win.document.head.appendChild(unclosedStyle)
  assert.ok([...(unclosedStyle.sheet?.cssRules || [])].every(r => !r.cssText.includes('tracker.invalid')), unclosedFuncComment)
  unclosedStyle.remove()

  const importBadUrl = cleanCss('@import url(a"); .c { background: url(https://tracker.invalid/i.png); }', { allowRemote: false })
  assert.ok(!importBadUrl.includes('tracker.invalid'), importBadUrl)

  // NBSP (U+00A0) must NOT be trimmed as ASCII whitespace in srcset, provablyLocal, isHttpsOrLocal, or CSS url/image-set.
  assert.equal(srcsetIsLocal('cid:a 1x, \u00A0 2x'), false)
  assert.equal(provablyLocal('\u00A0data:image/png;base64,AAAA'), false)
  assert.equal(provablyLocal('\u00A0'), false)
  assert.equal(isHttpsOrLocal('\u00A0https://x.invalid/a'), false)
  const nbspSrcsetFalse = blockRemoteContent(
    '<img srcset="cid:a 1x, \u00A0data:image/png;base64,AAAA 2x">',
    { allowRemote: false, win, cidMap: { a: tinyPng } }
  )
  assert.ok(nbspSrcsetFalse.blocked >= 1 && !nbspSrcsetFalse.html.includes('\u00A0data:'), nbspSrcsetFalse.html)
  const nbspSrcsetTrue = blockRemoteContent(
    '<img srcset="cid:a 1x, \u00A0https://x.invalid/a 2x">',
    { allowRemote: true, win, cidMap: { a: tinyPng } }
  )
  assert.ok(!nbspSrcsetTrue.html.includes('x.invalid'), nbspSrcsetTrue.html)
  const nbspCss = cleanCss('.a{background:url("\\a0 data:image/png;base64,AAAA")}.b{background:image-set("\\a0 data:image/png;base64,AAAA" 1x)}', { allowRemote: false })
  assert.ok(!nbspCss.includes('data:image/png') && nbspCss.includes(TRANSPARENT_PIXEL), nbspCss)
})
