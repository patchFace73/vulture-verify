import DOMPurify from 'dompurify';

// 1x1 transparent GIF, substituted for blocked remote images.
export const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7';

// Attributes whose value the browser resolves into a request.
const URL_ATTRIBUTES = new Set([
    'src', 'srcset', 'imagesrcset', 'href', 'xlink:href',
    'poster', 'background', 'data', 'action', 'formaction',
]);
const NAVIGATION_HREF_ELEMENTS = new Set(['a', 'area']);
const TABLE_BG_ELEMENTS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'body']);
const LOCAL_RASTER_DATA_URI = /^data:image\/(?:png|jpe?g|gif|webp|avif);[a-z0-9+;=-]*,[a-z0-9+/=%]+$/i;

// Elements that fetch on their own, redirect the frame, or re-base every
// relative URL in the document. <source> is allowed strictly inside <picture>
// with srcset only (enforced in the hooks below).
const FORBIDDEN = [
    'base', 'meta', 'script', 'link', 'iframe', 'frame', 'frameset',
    'object', 'embed', 'noscript', 'template', 'portal', 'form', 'input',
    'button', 'textarea', 'select', 'video', 'audio', 'track',
];

// Keep DOMPurify's native DATA_URI_TAGS protection: do NOT allow data:/blob:
// globally on navigation tags (<a href>, <area href>), only on media tags.
const ALLOWED_URI_REGEXP =
    /^(?:(?:https?|mailto|tel|callto|sms|cid|xmpp):|#|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

// CSS constructs that can load a resource (includes CSS Values 4 `src()`).
const CSS_ESCAPE = /\\([0-9a-f]{1,6})[ \t\r\n\f]?|\\([^\r\n\f0-9a-f])/gi;
const CSS_IMAGE_FUNCS = new Set(['image-set', '-webkit-image-set', 'image', 'cross-fade', '-webkit-cross-fade', 'src']);

function preprocessCss(css) {
    // CSS Syntax Level 3 § 3.3: normalize CRLF/CR/FF to LF before tokenizing so
    // hex escapes followed by `\r\n` never leave a stray `\n` that splits tokens.
    return css.replace(/\r\n?/g, '\n').replace(/\f/g, '\n');
}

function decodeCssEscapes(value) {
    // Remove CSS string line continuations (`\` + newline) before decoding escapes.
    return value.replace(/\\(?:\r\n|[\n\r\f])/g, '').replace(CSS_ESCAPE, (_match, hex, escaped) => {
        if (!hex) return escaped;
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint === 0 || codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
            return '\uFFFD';
        }
        return String.fromCodePoint(codePoint);
    });
}

function canParseHttps(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function escapeCssString(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ');
}

const isAsciiWs = c => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const trimAsciiWs = value => String(value ?? '').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');

// Fail-closed local check for media/CSS resources: only cid: and safe raster
// data:image/* URIs qualify. Rejects svg+xml, relative paths, whitespace, quotes,
// parens, angle brackets, and C0/DEL controls. Uses ASCII-only whitespace trimming
// so Unicode spaces (e.g. U+00A0) can never disguise a relative path.
export function provablyLocal(value) {
    const url = trimAsciiWs(value);
    if (url === '') return true;
    return /^(?:cid:[^\s\x00-\x1f\x7f"'()<>]+|data:image\/(?:png|jpe?g|gif|webp|avif);[a-z0-9+;=-]*,[a-z0-9+/=%]+)$/i.test(url);
}

export function isHttpsOrLocal(value) {
    const url = trimAsciiWs(value);
    if (provablyLocal(url)) return true;
    return /^https:\/\/[^\s\x00-\x1f\x7f"'()<>]+$/i.test(url) && canParseHttps(url);
}

const SRCSET_DESCRIPTOR = /^(?:\d+w|\d+(?:\.\d+)?(?:e[+-]?\d+)?x)$/i;

function parseSrcsetCandidates(value) {
    // WHATWG HTML Standard § 4.8.4.2.1 srcset tokenizer: ASCII whitespace only,
    // non-nesting boolean inParens state (first `)` closes parens immediately).
    const s = String(value ?? '');
    let i = 0;
    const candidates = [];
    while (i < s.length) {
        while (i < s.length && (isAsciiWs(s[i]) || s[i] === ',')) i++;
        if (i >= s.length) break;
        let url = '';
        while (i < s.length && !isAsciiWs(s[i])) url += s[i++];
        if (url.endsWith(',')) {
            while (url.endsWith(',')) url = url.slice(0, -1);
            if (url) candidates.push({ url, descriptors: [], invalidParens: false });
            continue;
        }
        while (i < s.length && isAsciiWs(s[i])) i++;
        const descriptors = [];
        let inParens = false;
        let tok = '';
        while (i < s.length) {
            const ch = s[i];
            if (!inParens) {
                if (isAsciiWs(ch)) {
                    i++;
                    if (tok) { descriptors.push(tok); tok = ''; }
                    while (i < s.length && isAsciiWs(s[i])) i++;
                    continue;
                }
                if (ch === ',') {
                    i++;
                    if (tok) { descriptors.push(tok); tok = ''; }
                    break;
                }
                if (ch === '(') inParens = true;
                tok += ch;
                i++;
            } else {
                if (ch === ')') inParens = false;
                tok += ch;
                i++;
            }
        }
        if (tok) descriptors.push(tok);
        if (url) candidates.push({ url, descriptors, invalidParens: inParens });
    }
    return candidates;
}

export function srcsetIsLocal(value) {
    return parseSrcsetCandidates(value).every(
        item => !item.invalidParens && item.descriptors.length <= 1 && item.descriptors.every(d => SRCSET_DESCRIPTOR.test(d)) && provablyLocal(item.url)
    );
}

export function filterSrcset(value, { allowRemote, cidMap = null }) {
    const candidates = parseSrcsetCandidates(value);
    const check = allowRemote ? isHttpsOrLocal : provablyLocal;
    const kept = [];
    let blocked = 0;
    let actionableBlocked = 0;
    for (const candidate of candidates) {
        const validDesc = !candidate.invalidParens && candidate.descriptors.length <= 1 && candidate.descriptors.every(d => SRCSET_DESCRIPTOR.test(d));
        if (!validDesc) {
            blocked++;
            continue;
        }
        const suffix = candidate.descriptors.length ? ` ${candidate.descriptors.join(' ')}` : '';
        const url = trimAsciiWs(candidate.url);
        if (/^cid:/i.test(url)) {
            kept.push(`${resolveCidUrl(url, cidMap)}${suffix}`);
        } else if (check(url)) {
            kept.push(`${url}${suffix}`);
        } else {
            blocked++;
            if (isHttpsOrLocal(url)) actionableBlocked++;
        }
    }
    return { value: kept.join(', '), blocked, actionableBlocked };
}

function resolveCidUrl(rawValue, cidMap) {
    const raw = trimAsciiWs(rawValue).slice(4);
    const rawNorm = trimAsciiWs(raw).replace(/^<|>$/g, '').toLowerCase();
    let cid = raw;
    try { cid = decodeURIComponent(raw); } catch { /* keep raw */ }
    const norm = trimAsciiWs(cid).replace(/^<|>$/g, '').toLowerCase();
    if (cidMap && Object.hasOwn(cidMap, norm) && cidMap[norm]) return cidMap[norm];
    if (cidMap && Object.hasOwn(cidMap, rawNorm) && cidMap[rawNorm]) return cidMap[rawNorm];
    return TRANSPARENT_PIXEL;
}

function readCssString(css, start) {
    const quote = css[start];
    let i = start + 1, raw = '';
    let closed = false;
    while (i < css.length) {
        const ch = css[i++];
        // CSS Syntax Level 3 § 4.3.4: an unescaped newline immediately terminates
        // the string as a <bad-string-token>. Never swallow subsequent CSS rules.
        if (ch === '\n' || ch === '\r' || ch === '\f') {
            return { quote, value: decodeCssEscapes(raw), end: i - 1, bad: true };
        }
        if (ch === '\\') {
            if (i < css.length) {
                raw += ch + css[i++];
                continue;
            }
            return { quote, value: decodeCssEscapes(raw), end: i, bad: true };
        }
        if (ch === quote) {
            closed = true;
            break;
        }
        raw += ch;
    }
    return { quote, value: decodeCssEscapes(raw), end: i, bad: !closed };
}

function skipCssAsciiWs(css, start) {
    let i = start;
    while (i < css.length && isAsciiWs(css[i])) i++;
    return i;
}

function skipCssWsAndComments(css, start) {
    let i = start;
    while (i < css.length) {
        if (isAsciiWs(css[i])) { i++; continue; }
        if (css[i] === '/' && css[i + 1] === '*') {
            const end = css.indexOf('*/', i + 2);
            i = end === -1 ? css.length : end + 2;
            continue;
        }
        break;
    }
    return i;
}

// CSS Syntax Level 3 § 4.3.6 url-token / function scanner.
// Only ASCII whitespace after `url(` leads into a quoted <function-token>;
// comments or unquoted chars enter <url-token> mode where quotes, `(`, or
// non-trailing whitespace produce a <bad-url-token> ending at the first `)`.
function readCssUrlToken(css, openIndex) {
    let i = skipCssAsciiWs(css, openIndex + 1);
    if (i >= css.length) return { value: '', end: css.length, bad: true, quote: '"' };
    if (css[i] === ')') return { value: '', end: i + 1, bad: false, quote: '"' };
    if (css[i] === '"' || css[i] === "'") {
        const str = readCssString(css, i);
        if (!str.bad) {
            const j = skipCssWsAndComments(css, str.end);
            if (j < css.length && css[j] === ')') {
                return { value: str.value, end: j + 1, bad: false, quote: str.quote };
            }
        }
        return { value: '', end: readBalancedParens(css, openIndex), bad: true, quote: str.quote };
    }
    // Unquoted <url-token>: scan until `)`. Any quote, `(`, control or internal
    // non-trailing whitespace makes it a <bad-url-token>.
    let raw = '', bad = false, seenTrailWs = false;
    while (i < css.length) {
        const ch = css[i];
        if (ch === ')') return { value: bad ? '' : decodeCssEscapes(raw), end: i + 1, bad, quote: '"' };
        if (ch === '\\') {
            if (i + 1 >= css.length || css[i + 1] === '\n') { bad = true; i++; continue; }
            if (seenTrailWs) bad = true;
            else raw += ch + css[i + 1];
            i += 2;
            continue;
        }
        if (isAsciiWs(ch)) {
            seenTrailWs = true;
            i++;
            continue;
        }
        if (seenTrailWs || ch === '"' || ch === "'" || ch === '(' || ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f) {
            bad = true;
            i++;
            continue;
        }
        raw += ch;
        i++;
    }
    return { value: '', end: css.length, bad: true, quote: '"' };
}

function readBalancedParens(css, openIndex) {
    let i = openIndex + 1, depth = 1;
    while (i < css.length && depth > 0) {
        if (css[i] === '/' && css[i + 1] === '*') {
            const end = css.indexOf('*/', i + 2);
            i = end === -1 ? css.length : end + 2;
        } else if (css[i] === '"' || css[i] === "'") {
            i = readCssString(css, i).end;
        } else if (css[i] === '\\' && i + 1 < css.length) {
            const ident = readCssIdent(css, i);
            if (ident.end === i) i += 2;
            else if (ident.name === 'url' && css[ident.end] === '(') i = readCssUrlToken(css, ident.end).end;
            else i = ident.end;
        } else if (/[a-zA-Z_-]/.test(css[i])) {
            const ident = readCssIdent(css, i);
            if (ident.name === 'url' && css[ident.end] === '(') i = readCssUrlToken(css, ident.end).end;
            else i = ident.end;
        } else if (css[i] === '(') {
            depth++; i++;
        } else if (css[i] === ')') {
            depth--; i++;
        } else {
            i++;
        }
    }
    return i;
}

function readCssIdent(css, start) {
    let i = start, raw = '';
    while (i < css.length) {
        const ch = css[i];
        if (ch === '\\' && i + 1 < css.length) {
            const m = css.slice(i).match(/^\\(?:[0-9a-f]{1,6}[ \t\n]?|[^\n0-9a-f])/i);
            if (m) { raw += m[0]; i += m[0].length; continue; }
        }
        if (/[a-zA-Z0-9_-]/.test(ch)) { raw += ch; i++; continue; }
        break;
    }
    return { name: decodeCssEscapes(raw).toLowerCase(), raw, end: i };
}

/**
 * @param {{ value: string; end: number; bad: boolean }} token
 * @param {{ allowRemote: boolean; onBlocked?: (actionable?: boolean) => void; cidMap?: Record<string, string> | null }} options
 */
function sanitizeUrlToken(token, { allowRemote, onBlocked = () => {}, cidMap = null }) {
    if (token.bad) {
        onBlocked(false);
        return `url("${TRANSPARENT_PIXEL}")`;
    }
    const normalized = trimAsciiWs(token.value);
    if (/^cid:/i.test(normalized)) {
        return `url("${escapeCssString(resolveCidUrl(normalized, cidMap))}")`;
    }
    const allowed = allowRemote ? isHttpsOrLocal(normalized) : provablyLocal(normalized);
    if (allowed) {
        return normalized === '' ? 'url("")' : `url("${escapeCssString(normalized)}")`;
    }
    if (!allowRemote) onBlocked(isHttpsOrLocal(normalized));
    return `url("${TRANSPARENT_PIXEL}")`;
}

// Character-level CSS scanner: strips every @import (including escape/comment/
// spaceless variants) regardless of allowRemote, and rewrites every non-local
// url(...), image(...), image-set(...), cross-fade(...) and src(...) resource
// candidate (including quoted URLs containing parentheses/apostrophes, 2x+
// candidates, var(...) indirection, element(...), and bad-url / bad-string /
// CRLF-escape edge cases).
function skipAtRule(cssText, start) {
    let i = start, braceDepth = 0, parenDepth = 0;
    while (i < cssText.length) {
        if (cssText[i] === '/' && cssText[i + 1] === '*') {
            const end = cssText.indexOf('*/', i + 2);
            i = end === -1 ? cssText.length : end + 2;
        } else if (cssText[i] === '"' || cssText[i] === "'") {
            i = readCssString(cssText, i).end;
        } else if (cssText[i] === '\\' && i + 1 < cssText.length) {
            const ident = readCssIdent(cssText, i);
            if (ident.end === i) i += 2;
            else if (ident.name === 'url' && cssText[ident.end] === '(') i = readCssUrlToken(cssText, ident.end).end;
            else i = ident.end;
        } else if (/[a-zA-Z_-]/.test(cssText[i])) {
            const ident = readCssIdent(cssText, i);
            if (ident.name === 'url' && cssText[ident.end] === '(') i = readCssUrlToken(cssText, ident.end).end;
            else i = ident.end;
        } else if (cssText[i] === '(') { parenDepth++; i++; }
        else if (cssText[i] === ')') { if (parenDepth > 0) parenDepth--; i++; }
        else if (cssText[i] === '{') { braceDepth++; i++; }
        else if (cssText[i] === '}') {
            if (braceDepth === 0) break;
            braceDepth--;
            i++;
            if (braceDepth === 0 && parenDepth === 0) break;
        } else if (cssText[i] === ';' && braceDepth === 0 && parenDepth === 0) {
            i++;
            break;
        } else {
            i++;
        }
    }
    return i;
}
/**
 * @param {string} rawCss
 * @param {{ allowRemote: boolean; onBlocked?: (actionable?: boolean) => void; cidMap?: Record<string, string> | null }} options
 */
export function cleanCss(rawCss, { allowRemote, onBlocked = () => {}, cidMap = null }) {
    const cssText = preprocessCss(String(rawCss ?? ''));
    let i = 0, out = '';
    while (i < cssText.length) {
        const ch = cssText[i];
        // Comments and legacy HTML comment wrappers inside <style>.
        if (ch === '/' && cssText[i + 1] === '*') {
            const end = cssText.indexOf('*/', i + 2);
            out += end === -1 ? `${cssText.slice(i)}*/` : cssText.slice(i, end + 2);
            i = end === -1 ? cssText.length : end + 2;
            continue;
        }
        if (cssText.startsWith('<!--', i)) { out += '<!--'; i += 4; continue; }
        if (cssText.startsWith('-->', i)) { out += '-->'; i += 3; continue; }
        // Preserve ordinary quoted strings outside fetch functions, stopping at
        // unescaped newlines so <bad-string-token> rules are never swallowed.
        if (ch === '"' || ch === "'") {
            const str = readCssString(cssText, i);
            out += cssText.slice(i, str.end);
            i = str.end;
            continue;
        }
        // Strip @import and @font-face unconditionally (font-src is 'none' and
        // external stylesheets are never permitted even when allowRemote is true).
        if (ch === '@') {
            const ident = readCssIdent(cssText, i + 1);
            if (ident.name === 'import' || ident.name === 'font-face') {
                onBlocked(false);
                i = skipAtRule(cssText, ident.end);
                continue;
            }
            out += cssText.slice(i, ident.end);
            i = ident.end;
            continue;
        }
        // Handle url(...), image(...), image-set(...), cross-fade(...), src(...), element(...).
        if (ch === '\\' || /[a-zA-Z_-]/.test(ch)) {
            const ident = readCssIdent(cssText, i);
            if (ident.end === i) {
                // Trailing `\` or `\` before newline is a CSS <delim-token>, never loop.
                if (i + 1 < cssText.length) out += ch;
                i++;
                continue;
            }
            if (cssText[ident.end] === '(') {
                if (ident.name === 'url') {
                    const token = readCssUrlToken(cssText, ident.end);
                    out += sanitizeUrlToken(token, { allowRemote, onBlocked, cidMap });
                    i = token.end;
                    continue;
                }
                const closeEnd = readBalancedParens(cssText, ident.end);
                const inner = cssText.slice(ident.end + 1, closeEnd > ident.end + 1 && cssText[closeEnd - 1] === ')' ? closeEnd - 1 : closeEnd);
                if (ident.name === 'element' || ident.name === '-moz-element') {
                    if (!allowRemote) onBlocked(false);
                    out += `url("${TRANSPARENT_PIXEL}")`;
                    i = closeEnd;
                    continue;
                }
                if (CSS_IMAGE_FUNCS.has(ident.name)) {
                    // Rewrite every nested url(...), var(...), AND direct string candidate inside the argument list.
                    let j = 0, cleanedInner = '';
                    while (j < inner.length) {
                        if (inner[j] === '/' && inner[j + 1] === '*') {
                            const end = inner.indexOf('*/', j + 2);
                            cleanedInner += end === -1 ? `${inner.slice(j)}*/` : inner.slice(j, end + 2);
                            j = end === -1 ? inner.length : end + 2;
                        } else if (inner[j] === '"' || inner[j] === "'") {
                            const str = readCssString(inner, j);
                            const normalized = trimAsciiWs(str.value);
                            if (!str.bad && /^cid:/i.test(normalized)) {
                                cleanedInner += `${str.quote}${escapeCssString(resolveCidUrl(normalized, cidMap))}${str.quote}`;
                            } else if (!str.bad && (allowRemote ? isHttpsOrLocal(normalized) : provablyLocal(normalized))) {
                                cleanedInner += `${str.quote}${escapeCssString(normalized)}${str.quote}`;
                            } else {
                                if (!allowRemote || str.bad) onBlocked(!str.bad && isHttpsOrLocal(normalized));
                                cleanedInner += `${str.quote}${TRANSPARENT_PIXEL}${str.quote}`;
                            }
                            j = str.end;
                        } else if (inner[j] === '\\' || /[a-zA-Z_-]/.test(inner[j])) {
                            const nested = readCssIdent(inner, j);
                            if (nested.end === j) {
                                if (j + 1 < inner.length) cleanedInner += inner[j];
                                j++;
                                continue;
                            }
                            if (inner[nested.end] === '(' && nested.name === 'url') {
                                const token = readCssUrlToken(inner, nested.end);
                                cleanedInner += sanitizeUrlToken(token, { allowRemote, onBlocked, cidMap });
                                j = token.end;
                            } else if (inner[nested.end] === '(' && nested.name === 'var') {
                                // Block CSS custom property indirection inside image functions so
                                // `--u: "//evil.invalid/p.png"; background: image-set(var(--u) 1x)`
                                // cannot bypass remote-content policy or CSP origin checks.
                                const nestedEnd = readBalancedParens(inner, nested.end);
                                if (!allowRemote) onBlocked(false);
                                cleanedInner += `"${TRANSPARENT_PIXEL}"`;
                                j = nestedEnd;
                            } else if (inner[nested.end] === '(' && nested.name === 'type') {
                                // Preserve CSS Images 4 `image-set(... type("image/png"))`
                                // descriptors instead of misclassifying the MIME string as a URL.
                                const nestedEnd = readBalancedParens(inner, nested.end);
                                const typeArg = trimAsciiWs(inner.slice(nested.end + 1, nestedEnd > nested.end + 1 && inner[nestedEnd - 1] === ')' ? nestedEnd - 1 : nestedEnd));
                                if (/^(['"])image\/[a-z0-9.+-]+\1$/i.test(typeArg)) {
                                    cleanedInner += inner.slice(j, nestedEnd);
                                } else {
                                    if (!allowRemote) onBlocked(false);
                                    cleanedInner += 'type("")';
                                }
                                j = nestedEnd;
                            } else if (inner[nested.end] === '(' && (CSS_IMAGE_FUNCS.has(nested.name) || nested.name === 'element' || nested.name === '-moz-element')) {
                                const nestedEnd = readBalancedParens(inner, nested.end);
                                cleanedInner += cleanCss(inner.slice(j, nestedEnd), { allowRemote, onBlocked, cidMap });
                                j = nestedEnd;
                            } else {
                                cleanedInner += inner.slice(j, nested.end);
                                j = nested.end;
                            }
                        } else {
                            cleanedInner += inner[j++];
                        }
                    }
                    out += `${ident.name}(${cleanedInner})`;
                    i = closeEnd;
                    continue;
                }
            }
            out += cssText.slice(i, ident.end);
            i = ident.end;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

export function extractDirection(rawHtml) {
    const match = rawHtml.match(/<(?:body|html)\b[^>]*?(?:[\s"'/])dir\s*=\s*(?:"(rtl|ltr|auto)"|'(rtl|ltr|auto)'|(rtl|ltr|auto))/i);
    return (match?.[1] || match?.[2] || match?.[3] || '').toLowerCase();
}

let purifier = null;
let blockedCount = 0;
let actionableBlockedCount = 0;
let remoteAllowed = false;
let currentCidMap = null;
const pendingMediaAttr = new WeakMap();
const pendingCidSrcset = new WeakMap();
const isSafeResolvedMedia = value => LOCAL_RASTER_DATA_URI.test(value) || /^blob:/i.test(value);
const recordBlocked = (actionable = true) => {
    blockedCount += 1;
    if (actionable) actionableBlockedCount += 1;
};

export function getPurifier(win = globalThis.window) {
    if (purifier && win === globalThis.window) return purifier;
    const instance = DOMPurify(win);

    // Strip legacy HTML comment / CDATA wrappers inside <style> BEFORE DOMPurify's
    // SAFE_FOR_XML probe runs, and drop orphan <source> tags outside <picture>.
    instance.addHook('beforeSanitizeElements', (node) => {
        const el = /** @type {Element} */ (node);
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'style' && typeof el.textContent === 'string' && !/<\/style/i.test(el.textContent)) {
            if (/<!--|-->|<!\[CDATA\[|\]\]>/.test(el.textContent)) {
                el.textContent = el.textContent.replace(/\/\*<!\[CDATA\[\*\/|\/\*\]\]>\*\/|<!\[CDATA\[|\]\]>|<!--|-->/g, ' ');
            }
        } else if (tag === 'source') {
            const parentTag = (el.parentElement?.tagName || '').toLowerCase();
            if (parentTag !== 'picture') {
                if (!remoteAllowed) {
                    const src = trimAsciiWs(el.getAttribute('src') || '');
                    const srcset = trimAsciiWs(el.getAttribute('srcset') || '');
                    if (src && !provablyLocal(src)) recordBlocked(false);
                    if (srcset) {
                        const filtered = filterSrcset(srcset, { allowRemote: false, cidMap: currentCidMap });
                        if (filtered.blocked > 0) blockedCount += filtered.blocked;
                    }
                }
                el.remove();
            }
        }
    });

    instance.addHook('uponSanitizeAttribute', (node, data) => {
        const attr = (data.attrName || '').toLowerCase();
        if (!URL_ATTRIBUTES.has(attr)) return;
        const tag = (node.tagName || '').toLowerCase();
        if (attr === 'href' && NAVIGATION_HREF_ELEMENTS.has(tag)) return;
        if (tag === 'source' && attr !== 'srcset') {
            if (attr === 'src' && !remoteAllowed) {
                const rawSrc = trimAsciiWs(data.attrValue);
                if (rawSrc && !provablyLocal(rawSrc)) recordBlocked(false);
            }
            data.keepAttr = false;
            return;
        }
        const rawValue = trimAsciiWs(data.attrValue);
        if (attr === 'xlink:href') {
            recordBlocked(false);
            data.keepAttr = false;
            return;
        }
        const isSrcset = attr === 'srcset' || attr === 'imagesrcset';
        if (isSrcset) {
            const filtered = filterSrcset(rawValue, { allowRemote: remoteAllowed, cidMap: currentCidMap });
            if (filtered.value) {
                // DOMPurify's single-URI DATA_URI_REGEXP drops any srcset containing
                // spaces or commas alongside data:/blob:, so always restore filtered
                // img/source srcset candidates in afterSanitizeAttributes.
                if (tag === 'img' || tag === 'source') {
                    pendingCidSrcset.set(/** @type {Element} */ (node), { attr, value: filtered.value });
                    data.keepAttr = false;
                } else {
                    data.attrValue = filtered.value;
                }
            } else if (filtered.blocked > 0) data.keepAttr = false;
            if (filtered.blocked > 0 && !remoteAllowed) {
                blockedCount += filtered.blocked;
                actionableBlockedCount += filtered.actionableBlocked;
            }
            return;
        }
        if (/^cid:/i.test(rawValue)) {
            const resolved = resolveCidUrl(rawValue, currentCidMap);
            if (((attr === 'src' && tag === 'img') || (attr === 'background' && TABLE_BG_ELEMENTS.has(tag))) && isSafeResolvedMedia(resolved)) {
                // Hand off via WeakMap so DOMPurify keeps ALLOWED_URI_REGEXP strict
                // against attacker-supplied data:/blob: URIs on navigation tags.
                pendingMediaAttr.set(/** @type {Element} */ (node), { attr, value: resolved });
                data.attrValue = TRANSPARENT_PIXEL;
            } else {
                data.attrValue = resolved;
            }
            return;
        }
        if (attr === 'background' && TABLE_BG_ELEMENTS.has(tag) && LOCAL_RASTER_DATA_URI.test(rawValue)) {
            pendingMediaAttr.set(/** @type {Element} */ (node), { attr, value: rawValue });
            data.attrValue = TRANSPARENT_PIXEL;
            return;
        }
        const ok = remoteAllowed ? isHttpsOrLocal(rawValue) : provablyLocal(rawValue);
        if (ok) {
            data.attrValue = rawValue;
            return;
        }
        if (!remoteAllowed) recordBlocked(isHttpsOrLocal(rawValue));
        // Mutate data.attrValue while keeping keepAttr = true: DOMPurify 3.5.x
        // deletes the attribute immediately afterwards when keepAttr is false.
        if (attr === 'src' && tag === 'img') {
            data.attrValue = TRANSPARENT_PIXEL;
        } else {
            data.keepAttr = false;
        }
    });

    instance.addHook('afterSanitizeElements', (node) => {
        const el = /** @type {Element} */ (node);
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'style') {
            const cleaned = cleanCss(el.textContent || '', {
                allowRemote: remoteAllowed,
                onBlocked: recordBlocked,
                cidMap: currentCidMap,
            });
            if (cleaned !== el.textContent) el.textContent = cleaned;
        }
    });

    instance.addHook('afterSanitizeAttributes', (node) => {
        const el = /** @type {Element} */ (node);
        const tag = (el.tagName || '').toLowerCase();
        const media = pendingMediaAttr.get(el);
        if (media) {
            pendingMediaAttr.delete(el);
            if (((media.attr === 'src' && tag === 'img') || (media.attr === 'background' && TABLE_BG_ELEMENTS.has(tag))) && isSafeResolvedMedia(media.value)) {
                el.setAttribute(media.attr, media.value);
            }
        }
        const cidSet = pendingCidSrcset.get(el);
        if (cidSet) {
            pendingCidSrcset.delete(el);
            if ((tag === 'img' || tag === 'source') && cidSet.value) el.setAttribute(cidSet.attr, cidSet.value);
        }
        if (NAVIGATION_HREF_ELEMENTS.has(tag)) {
            const href = trimAsciiWs(node.getAttribute('href') || '');
            if (/^https?:\/\//i.test(href)) {
                node.setAttribute('target', '_blank');
                node.setAttribute('rel', 'noopener noreferrer');
            } else if (/^#[^\s\x00-\x1f\x7f]*$/.test(href)) {
                node.removeAttribute('target');
                node.removeAttribute('rel');
            } else {
                node.removeAttribute('href');
                node.removeAttribute('target');
                node.removeAttribute('rel');
            }
        }
        const style = node.getAttribute && node.getAttribute('style');
        if (!style) return;
        const cleaned = cleanCss(style, {
            allowRemote: remoteAllowed,
            onBlocked: recordBlocked,
            cidMap: currentCidMap,
        });
        if (cleaned !== style) node.setAttribute('style', cleaned);
    });

    if (win === globalThis.window) purifier = instance;
    return instance;
}

/**
 * @param {string} html
 * @param {{ allowRemote?: boolean; preserveDirection?: boolean; win?: any; cidMap?: Record<string, string> | null }} [options]
 */
export function blockRemoteContent(html, { allowRemote = false, preserveDirection = false, win = globalThis.window, cidMap = null } = {}) {
    if (!html || typeof html !== 'string') {
        return { html: html || '', blocked: 0, actionableBlocked: 0, direction: '' };
    }
    blockedCount = 0;
    actionableBlockedCount = 0;
    remoteAllowed = allowRemote;
    currentCidMap = cidMap;
    try {
        const direction = preserveDirection ? extractDirection(html) : '';
        const sanitised = getPurifier(win).sanitize(html, {
            USE_PROFILES: { html: true },
            FORBID_TAGS: FORBIDDEN,
            ADD_TAGS: ['style'],
            FORCE_BODY: true,
            ALLOWED_URI_REGEXP,
            ALLOW_DATA_ATTR: true,
        });
        return { html: sanitised, blocked: blockedCount, actionableBlocked: actionableBlockedCount, direction };
    } finally {
        remoteAllowed = false;
        currentCidMap = null;
    }
}
