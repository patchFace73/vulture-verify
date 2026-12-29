import { visibleHtml, type VisibleLink } from './visible-html';
export interface Candidate { value: string; type: 'numeric' | 'alphanumeric' | 'link'; score: number; rule: string; reason: string; priority?: number; tier?: number }
export interface Extraction {
  status: 'ok' | 'not_found' | 'ambiguous'; code: string | null; link: string | null;
  type: string | null; confidence: number | null; rule: string | null; candidates: Candidate[]; limited?: boolean; hardLimited?: boolean;
}
// HTML is an untrusted source for extraction too: quoted/hidden history is not
// allowed to outrank the live message. Rendering uses a separate sanitizer.
export function visibleText(html: string): string {
  return visibleHtml(html).text;
}

// Reply headers end the live message. An Outlook-style header needs From
// followed by Sent/Date, so a forwarded header block is not mistaken for one.
const REPLY = /\n[ \t\uFFFC]*(?:On [^\n]{0,200}wrote:|Le [^\n]{0,200}a? ?écrit ?:|Am [^\n]{0,200}schrieb[^\n]{0,80}:|El [^\n]{0,200}escribió:|在[^\n]{0,200}写道[：:]|[-_]{2,}[ \t]*Original Message[ \t]*[-_]{2,}|-{2,} ?原始邮件 ?-{2,}|(?:From|发件人|寄件者)[：:][^\n]*(?:[ \t]*\n){1,2}[ \t\uFFFC]*(?:Sent|Date|发送时间|日期|寄件日期)[：:])/i;
const FORWARD = /\n[ \t\uFFFC]*(?:-{3,} ?(?:Forwarded message|已?转发的邮件|轉寄的郵件|Weitergeleitete Nachricht|Message transféré) ?-{3,}|Begin forwarded message:|转发邮件来自[：:]|開始轉寄的郵件[：:]|転送されたメッセージ[：:]|전달된 메시지[：:]|Début du message réexpédié ?:|Anfang der weitergeleiteten Nachricht:|Inicio del mensaje reenviado:)/i;
// Header lines are bounded: a client that flattens the whole forward into one
// long line must not have that line, code included, taken as a header.
const FORWARD_HEADER_LINE = /^[ \t\uFFFC]*(?:From|Date|Sent|Subject|To|Cc|Reply-To|发件人|寄件者|日期|发送时间|主题|主題|收件人|收件者|抄送|副本|回复至?|回覆)[：:][^\n]{0,300}(?:[ \t]*\n){1,2}/i;
function stripLiveText(text: string) {
  let body = '\n' + text.replace(/\r\n?/g, '\n'), from = 1;
  const forward = FORWARD.exec(body);
  if (forward) {
    // A forwarded message is the content the owner wants. Its header block is
    // kept as text but skipped, so its From/Date pair is not taken as a reply.
    body = '\n' + body.slice(forward.index + forward[0].length).replace(/^(?:[ \t]*\n)+/, '');
    for (let m; (m = FORWARD_HEADER_LINE.exec(body.slice(from)));) from += m[0].length;
  }
  const reply = REPLY.exec(body.slice(from - 1));
  if (reply) body = body.slice(0, from - 1 + reply.index);
  return body.slice(1).split('\n').filter(line => !/^\s*>/.test(line)).join('\n');
}
function liveBody(text: string, links: VisibleLink[] = [], layoutText = text) {
  const cleanText = stripLiveText(text);
  if (!links.length) return { text: cleanText, links: [] };
  let body = '\n' + layoutText.replace(/\r\n?/g, '\n'), from = 1;
  let activeLinks = links.map(link => ({ link, pos: link.pos === undefined ? undefined : (link.pos < 0 ? -1 : link.pos + 1) }));
  const forward = FORWARD.exec(body);
  if (forward) {
    const rest = body.slice(forward.index + forward[0].length);
    const trimmedRest = rest.replace(/^(?:[ \t]*\n)+/, '');
    const cutStart = forward.index + forward[0].length + (rest.length - trimmedRest.length);
    body = '\n' + trimmedRest;
    for (let m; (m = FORWARD_HEADER_LINE.exec(body.slice(from)));) from += m[0].length;
    const minPos = cutStart + (from - 1);
    activeLinks = activeLinks.filter(item => item.pos === undefined || item.pos >= minPos).map(item => (
      item.pos === undefined ? item : { link: item.link, pos: item.pos - (cutStart - 1) }
    ));
  }
  const reply = REPLY.exec(body.slice(from - 1));
  if (reply) {
    const cutEnd = from - 1 + reply.index;
    body = body.slice(0, cutEnd);
    activeLinks = activeLinks.filter(item => item.pos === undefined || item.pos < cutEnd);
  }
  const lines = body.slice(1).split('\n');
  const keepLine: boolean[] = [];
  const lineStarts: number[] = [];
  let cursor = 1;
  for (const line of lines) {
    lineStarts.push(cursor);
    keepLine.push(!/^(?:\s|\uFFFC)*>/.test(line));
    cursor += line.length + 1;
  }
  const filteredLinks = activeLinks.filter(item => {
    if (item.pos === undefined || item.pos < 0) return true;
    let lineIdx = 0;
    for (let i = 1; i < lineStarts.length; i++) {
      if (lineStarts[i] <= item.pos) lineIdx = i;
      else break;
    }
    return keepLine[lineIdx] ?? true;
  }).map(item => item.link);
  return { text: cleanText, links: filteredLinks };
}
const liveText = (text: string) => stripLiveText(text);
const hasForward = (text: string) => FORWARD.test('\n' + text.replace(/\r\n?/g, '\n'));
const FORWARD_HINT = /forwarded message|转发的邮件|轉寄的郵件|weitergeleitete nachricht|message transféré|转发邮件来自|開始轉寄的郵件|転送されたメッセージ|전달된 메시지|message réexpédié|weitergeleiteten nachricht|mensaje reenviado|&#/i;
export function extractionContent(text: string, html = '') {
  if (hasForward(text)) {
    const plain = liveText(text);
    const visible = html ? visibleHtml(html, { quotes: true }) : null;
    if (visible && hasForward(visible.text)) {
      const live = liveBody(visible.text, visible.links, visible.layoutText);
      if (live.text.length > plain.length) return { plain, visible: { ...visible, links: live.links }, body: live.text };
    }
    return { plain, visible: visible ? { ...visible, links: liveBody(visible.text, visible.links, visible.layoutText).links } : null, body: plain };
  }
  // An HTML-only forward: only pay for the quoted parse when a forward marker hint exists.
  if (html && FORWARD_HINT.test(html)) {
    const quoted = visibleHtml(html, { quotes: true });
    if (hasForward(quoted.text)) {
      const live = liveBody(quoted.text, quoted.links, quoted.layoutText);
      return { plain: liveText(text), visible: { ...quoted, links: live.links }, body: live.text };
    }
  }
  const plain = liveText(text);
  // Otherwise prefer visible HTML (with reply headers stripped) over a possibly stale plain alternative,
  // falling back to plain when HTML yields no visible text (e.g. image-only banners or stripped quotes).
  const visible = html ? visibleHtml(html) : null;
  const live = visible ? liveBody(visible.text, visible.links, visible.layoutText) : null;
  return { plain, visible: visible && live ? { ...visible, links: live.links } : null, body: live?.text || plain };
}

// Scores are implementation-defined rule evidence, not probabilities.
const STRONG_WEIGHT = 0.7, WEAK_WEIGHT = 0.58, FLOOR = 0.5, CAP = 0.94, MARGIN = 0.05;
const MAX_CONTENT = 256 * 1024, MAX_HITS = 512, MAX_CANDIDATES = 128;
// Quote stripping can shrink a body, so the 256 Ki budget applies after it. But
// input this far past it cannot fit even after stripping, and preprocessing a
// multi-MiB body costs several full string copies (a 20 MiB body needed >128 MB).
export const PREPROCESS_LIMIT = 2 * 1024 * 1024;
export const tooLargeToExtract = (subject: string, text: string, html: string) => subject.length + text.length + html.length > PREPROCESS_LIMIT;
// Lookarounds instead of \b so CJK, Cyrillic and German compounds match.
const L = '(?<![\\p{L}\\p{N}])', R = '(?![\\p{L}\\p{N}])';
const STRONG = new RegExp([
  `${L}(?:verification|verify|security|confirmation|authentication|login|log[- ]?in|sign[- ]?in|one[- ]time|single[- ]use|activation|2fa|two[- ]factor|mfa|otp|guard)\\s+(?:code|pin|passcode|password)${R}`,
  `${L}(?:passcode|otp|totp|2fa)${R}`,
  '验证码|驗證碼|验证代码|驗證代碼|校验码|校驗碼|安全码|安全碼|安全代码|安全代碼|动态码|動態碼|动态密码|動態密碼|确认码|確認碼|登录码|登入碼|认证码|認證碼|激活码|啟用碼|一次性(?:密码|密碼|验证码|代码)',
  '認証コード|確認コード|検証コード|セキュリティ ?コード|ワンタイム ?(?:パスワード|コード)|ログインコード',
  '인증 ?번호|인증 ?코드|확인 ?코드|보안 ?코드|일회용 ?(?:비밀번호|코드)',
  `(?:bestätigungs|sicherheits|verifizierungs|anmelde|einmal)(?:code|kennwort|passwort)${R}`,
  `${L}code\\s+(?:de\\s+)?(?:vérification|verification|sécurité|securite|confirmation|connexion|validation|d['’]accès)${R}`,
  `${L}c[oó]digo\\s+de\\s+(?:verificaci[oó]n|verifica[cç][aã]o|seguridad|seguran[cç]a|confirmaci[oó]n|confirma[cç][aã]o|acceso|acesso)${R}`,
  `${L}(?:код\\s+(?:подтверждения|проверки|безопасности|доступа)|одноразовый\\s+(?:код|пароль)|проверочный\\s+код)${R}`
].join('|'), 'giu');
const WEAK = new RegExp(`${L}(?:code|pin)${R}`, 'giu');
// "code"/"pin" alone is weak evidence; these neighbours name a different kind of code.
const WEAK_NOT_BEFORE = /(?<![a-z])(?:promo(?:tion(?:al)?)?|coupon|discount|voucher|gift|referral|refer|invite|invitation|redeem|redemption|reward|bonus|offer|tracking|order|zip|postal|post|area|country|dial(?:ing)?|error|status|reason|source|qr|bar|product|item|sku|reference|ref|booking|dress|colou?r|tax|course|class|room|gate|seat|flight|serial|licen[cs]e|access|bank|branch|swift|sort|routing|airport|card|sim|atm|exit|response|http)[\s-]*$/i;
const WEAK_NOT_AFTER = /^[\s-]*(?:of\s+conduct|review|repository|repo|snippet|sample|example|editor|base|block)(?![a-z])/i;
// A bare "code" in a sentence about shopping or invitations is a marketing code.
const PROMO_SENTENCE = /(?<![a-z])(?:promo(?:tion(?:al)?)?|coupon|discount|voucher|checkout|on\s+sale|off\s+your|save\s+[0-9]|redeem|referral|invite|gift\s+card|free\s+shipping)|[0-9]+\s*%\s*off|优惠|折扣|满减|红包|促销|兑换|邀请/i;
// One token per candidate: per-cell digits, 3+3/4+4 groups, or a 4–8 run. The
// boundaries reject numbers inside words, decimals, dates, times and amounts.
const TOKEN = new RegExp('(?<![\\p{L}\\p{N}_/\\\\.#$€£¥₹+@%©])(?<!\\p{N}[.:-])(?:[0-9](?:\\s{1,4}[0-9]){3,7}|[0-9]{3,4}[ -][0-9]{3,4}|[A-Za-z0-9]{4,8})(?![\\p{L}\\p{N}_/\\\\@%]|[.:-]\\p{N})', 'gu');
const URLISH = /https?:\/\/[^\s<>"']+|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const DURATION_AFTER = /^\s*(?:(?:min(?:ute)?s?|sec(?:ond)?s?|hours?|hrs?|days?|minuten|sekunden|stunden|tage|secondes?|heures?|jours?|minutos?|segundos?|horas?|d[ií]as?)(?![a-z])|分钟|分鐘|秒|小时|小時|天|分|時間|日|月|年|号|號|시간|분|초|минут|секунд|час|дн)/iu;
const MONEY_BEFORE = /(?:[$€£¥₹₩]|\b(?:usd|eur|gbp|cny|rmb|jpy|inr|hkd|twd|krw|aud|cad))\s*$/i;
const MONEY_AFTER = /^\s*(?:元|円|원|块|美元|港元|(?:usd|eur|gbp|cny|rmb|jpy|inr|dollars?|euros?|yuan|yen|rupees?)(?![a-z]))/i;
// A number labelled as another identifier is never the code, whatever keyword is near.
const OTHER_ID = /(?<![a-z])(?:(?:order|invoice|receipt|tracking|shipment|parcel|ticket|booking|reservation|transaction|txn|serial|version|model|flight|seat|gate|room|zip|postal)(?:\s*(?:no\.?|number|num|id|#))?|(?:account|acct|card|case|customer|member|employee|policy|reference|ref|confirmation|phone|mobile|tel)\s*(?:no\.?|number|num|id|#)|ending\s+in|ver\.|©|\(c\)|copyright|订单号?|单号|运单号?|快递单?号?|卡号|尾号|工单号?|编号|流水号|交易号|账号|帐号|会员号|手机号码?|电话号码?|注文番号|お問い合わせ番号|주문 ?번호)\s*[:：#.]?\s*$/i;
const PHONE_BEFORE = /(?:[0-9]{2,}[ \t-]+|\([0-9]{2,4}\)[ \t-]*|\+[0-9]{1,3}[ \t-]*)$/;
const PHONE_AFTER = /^[ \t-]+[0-9]{2,}/;
const STALE_BEFORE = /(?<![a-z])(?:previous|old|older|earlier|expired|former|旧|之前的?|先前的?|已过期的?|已失效的?)\s*(?:(?:verification|security|login)\s+)?(?:code|pin|passcode|验证码|驗證碼)?\s*[:：]?\s*$/i;
const STALE_AFTER = /^\s*(?:(?:has|have|had|is|was)\s+)?(?:already\s+)?(?:expired|been\s+used|no\s+longer\s+valid|invalid|revoked)|^\s*(?:已过期|已失效|已作废|已使用|已被使用|失效了)/i;
const BREAKS = '.!?。！？\n';

interface Hit { start: number; end: number; label: string; strong: boolean }
interface Token { raw: string; start: number; end: number }
const lineStart = (s: string, i: number) => s.lastIndexOf('\n', i - 1) + 1;
function sentenceStart(s: string, i: number) {
  for (let j = i - 1; j >= Math.max(0, i - 200); j--) if (BREAKS.includes(s[j])) return j + 1;
  return Math.max(0, i - 200);
}
function sentenceEnd(s: string, i: number) {
  for (let j = i; j < Math.min(s.length, i + 200); j++) if (BREAKS.includes(s[j]) && !/[0-9]/.test(s[j + 1] || '')) return j;
  return Math.min(s.length, i + 200);
}
function keywordHits(content: string) {
  const hits: Hit[] = [];
  for (const m of content.matchAll(STRONG)) {
    if (hits.length >= MAX_HITS) return { hits, limited: true };
    hits.push({ start: m.index!, end: m.index! + m[0].length, label: m[0], strong: true });
  }
  for (const m of content.matchAll(WEAK)) {
    if (hits.length >= MAX_HITS) return { hits, limited: true };
    const start = m.index!, end = start + m[0].length;
    if (hits.some(h => h.strong && h.start < end && start < h.end)) continue;
    if (WEAK_NOT_BEFORE.test(content.slice(Math.max(lineStart(content, start), start - 30), start)) || WEAK_NOT_AFTER.test(content.slice(end, end + 30))) continue;
    if (PROMO_SENTENCE.test(content.slice(sentenceStart(content, start), sentenceEnd(content, end)))) continue;
    hits.push({ start, end, label: m[0], strong: false });
  }
  return { hits, limited: false };
}
function tokens(content: string, from: number, to: number) {
  // A bounded slice with context characters, so lookarounds see real neighbours
  // and one hit never scans the rest of a long message.
  const offset = Math.max(0, from - 2), slice = content.slice(offset, Math.min(content.length, to + 40));
  const out: Token[] = [];
  for (const m of slice.matchAll(TOKEN)) {
    const start = offset + m.index!, end = start + m[0].length;
    if (start < from) continue;
    if (start >= to) break;
    if (offset + slice.length < content.length && m.index! + m[0].length > slice.length - 2) continue;
    out.push({ raw: m[0], start, end });
  }
  return out;
}
function isolated(content: string, t: Token) {
  if (t.raw.includes('\n')) return true;
  const end = content.indexOf('\n', t.end);
  const rest = content.slice(lineStart(content, t.start), t.start) + content.slice(t.end, end < 0 ? content.length : end);
  return /^[\s:：()（）[\]【】「」<>《》"'“”‘’*#|·•.,，。]*$/u.test(rest);
}
function scoreToken(content: string, hit: Hit, t: Token, after: boolean) {
  const value = t.raw.replace(/[\s-]/g, '');
  if (value.length < 4 || value.length > 8 || !/[0-9]/.test(value)) return null;
  const left = content.slice(Math.max(0, t.start - 40), t.start), right = content.slice(t.end, t.end + 40);
  if (DURATION_AFTER.test(right) || MONEY_BEFORE.test(left) || MONEY_AFTER.test(right) || OTHER_ID.test(left)) return null;
  if (/^[0-9 -]+$/.test(t.raw) && (PHONE_BEFORE.test(left) || PHONE_AFTER.test(right))) return null;
  const year = /^(?:19|20)[0-9]{2}$/.test(value);
  if (year && !hit.strong) return null;
  const distance = after ? t.start - hit.end : hit.start - t.end;
  let score = (hit.strong ? STRONG_WEIGHT : WEAK_WEIGHT) + (after ? 0.16 * Math.max(0, 1 - distance / 80) : 0.12 * Math.max(0, 1 - distance / 40));
  const reasons = [`位于「${hit.label}」${after ? '之后' : '之前'} ${distance} 字符`];
  if (isolated(content, t)) { score += 0.06; reasons.push('独占一行'); }
  if (/^[0-9]{6}$/.test(value)) { score += 0.03; reasons.push('6 位数字'); }
  else if (/^[0-9]+$/.test(value)) reasons.push(`${value.length} 位数字`);
  else if (/[a-z]/.test(value)) { score -= 0.08; reasons.push('含小写字母'); }
  else if (!hit.strong) score -= 0.05;
  if (/\s/.test(t.raw) && /^[0-9\s]+$/.test(t.raw) && !t.raw.includes('\n') && !/^[0-9]{3,4} [0-9]{3,4}$/.test(t.raw)) score -= 0.04;
  if (year) { score -= 0.18; reasons.push('形似年份'); }
  const sentence = sentenceStart(content, t.start);
  if (STALE_BEFORE.test(content.slice(Math.max(sentence, t.start - 40), t.start)) || STALE_AFTER.test(content.slice(t.end, Math.min(sentenceEnd(content, t.end), t.end + 40)))) {
    score -= 0.25; reasons.push('上下文表明是旧码');
  }
  return { value, score: Math.min(CAP, score), reasons };
}
function codeCandidates(subject: string, body: string) {
  // NFKC folds full-width digits, letters and colons used by CJK senders.
  const subjectEnd = subject.normalize('NFKC').length;
  const content = `${subject}\n${body}`.normalize('NFKC').replace(URLISH, m => ' '.repeat(m.length));
  const { hits, limited } = keywordHits(content);
  const found = new Map<string, { score: number; reasons: string[]; subject: boolean; body: boolean }>();
  const consider = (hit: Hit, t: Token, after: boolean) => {
    const scored = scoreToken(content, hit, t, after);
    if (!scored) return;
    const entry = found.get(scored.value) || { score: 0, reasons: [], subject: false, body: false };
    if (scored.score > entry.score) { entry.score = scored.score; entry.reasons = scored.reasons; }
    if (t.start < subjectEnd) entry.subject = true; else entry.body = true;
    found.set(scored.value, entry);
  };
  for (const hit of hits) {
    const before = Math.max(sentenceStart(content, hit.start), hit.start - 40);
    for (const t of tokens(content, before, hit.start)) if (t.end <= hit.start) consider(hit, t, false);
    for (const t of tokens(content, hit.end, hit.end + 120)) consider(hit, t, true);
  }
  const candidates: Candidate[] = [];
  for (const [value, entry] of found) {
    let score = entry.score;
    const reasons = [...entry.reasons];
    if (entry.subject && entry.body) { score = Math.min(CAP, score + 0.04); reasons.push('主题与正文均出现'); }
    if (score < FLOOR) continue;
    candidates.push({ value, type: /^[0-9]+$/.test(value) ? 'numeric' : 'alphanumeric', score: Math.round(score * 100) / 100,
      rule: 'builtin:generic-keyword', reason: reasons.join('；') });
  }
  return { candidates, limited };
}

const LINK_VERIFY = /verif|activat|confirm|validat|验证|驗證|激活|确认|確認|认证|認證|有効化|인증|확인|bestätig|vérif|valider|подтверд/i;
const LINK_SIGNIN = /sign[\s-]?in|log[\s-]?in|magic\s+link|登录|登入|ログイン|로그인|anmelden|connexion|iniciar\s+sesi|войти/i;
const LINK_NEGATIVE = /unsubscribe|opt[\s-]?out|preferences|manage\s+(?:your\s+)?(?:email|notification|subscription)|privacy|terms|help|support|report|not\s+you|wasn['’]t\s+(?:me|you)|didn['’]t|secure\s+your\s+account|reset|退订|取消订阅|隐私|帮助|不是你|不是我|配信停止|退会|수신\s?거부/i;
const PATH_VERIFY = /verif|activat|confirm|validat/i;
const PATH_SIGNIN = /sign[-_]?in|log[-_]?in|magic|auth|session|callback|sso/i;
const PATH_NEGATIVE = /unsubscribe|opt-?out|preferences|privacy|terms|help|support|report|reset|password(?!less)/i;
const randomish = (v: string) => v.length >= 16 && v.length <= 4096 && /^[A-Za-z0-9_.~-]+$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v);
function linkScore(href: string, text: string): [number, string] | null {
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  let target = url.pathname + url.search;
  try { target = decodeURIComponent(target); } catch { /* keep encoded form */ }
  if (LINK_NEGATIVE.test(text) || PATH_NEGATIVE.test(target)) return null;
  const textVerify = LINK_VERIFY.test(text), textSignin = LINK_SIGNIN.test(text);
  const pathVerify = PATH_VERIFY.test(target), pathSignin = PATH_SIGNIN.test(target);
  const segments = url.pathname.split('/').filter(Boolean);
  const token = [...url.searchParams.values(), ...segments].some(randomish);
  const extra = url.search.length > 1 || segments.length > 1;
  // Never visit the target; a plain "Log in" without a one-time token is navigation.
  if (textVerify && pathVerify) return [0.82, '链接文字与地址均含验证语义；未访问目标'];
  if (textVerify && pathSignin && token) return [0.8, '链接文字含验证语义，地址为带令牌的登录入口；未访问目标'];
  if (textVerify) return [0.72, '链接文字含验证语义；未访问目标'];
  if (textSignin) return (pathSignin || pathVerify) && token ? [0.75, '登录链接带一次性令牌；未访问目标'] : null;
  if (pathVerify && extra) return [0.65, '地址为带参数的验证路径；未访问目标'];
  if (pathSignin && token) return [0.6, '地址为带一次性令牌的登录入口；未访问目标'];
  return null;
}
export function plainLinks(text: string) {
  const out: { href: string; text: string }[] = [];
  for (const line of text.split('\n')) for (const m of line.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    if (out.length >= 256) return { links: out, limited: true };
    out.push({ href: m[0].replace(/[.,;:!?)\]}>'"。，；：！？）】」]+$/u, ''), text: line.replace(m[0], ' ') });
  }
  return { links: out, limited: false };
}
function linkCandidates(links: { href: string; text: string }[]) {
  const found = new Map<string, Candidate>();
  for (const link of links) {
    // Skip absurdly long tracking URLs rather than failing the whole message.
    if (link.href.length > 8192) continue;
    const scored = linkScore(link.href, link.text);
    if (!scored || (found.get(link.href)?.score ?? 0) >= scored[0]) continue;
    found.set(link.href, { value: link.href, type: 'link', score: scored[0], rule: 'builtin:verification-link', reason: scored[1] });
  }
  return { candidates: [...found.values()], limited: false };
}

export function extract(subject: string, text: string, html = '', precomputed?: ReturnType<typeof extractionContent>): Extraction {
  if (tooLargeToExtract(subject, text, html)) return selectCandidates([], true);
  const { plain, visible, body } = precomputed ?? extractionContent(text, html);
  if (subject.length + body.length > MAX_CONTENT) return selectCandidates([], true);
  const codes = codeCandidates(subject, body);
  const bodyLinks = plainLinks(body);
  const fallbackPlainLinks = visible && visible.links.length === 0 && !visible.text && plain ? plainLinks(plain) : null;
  const plainRes = visible ? null : plainLinks(plain);
  const rawLinks = visible
    ? [...visible.links, ...bodyLinks.links, ...(fallbackPlainLinks ? fallbackPlainLinks.links : [])]
    : plainRes!.links;
  const links = linkCandidates(rawLinks);
  const candidates = [...codes.candidates, ...links.candidates];
  const linksLimited = Boolean(visible?.linksLimited) || bodyLinks.limited || Boolean(fallbackPlainLinks?.limited) || Boolean(plainRes?.limited);
  const scanLimited = Boolean(visible?.limited) || codes.limited || links.limited;
  const domLimited = scanLimited || candidates.length > MAX_CANDIDATES;
  const linkOnlyUncertain = linksLimited && !codes.candidates.length;
  return { ...selectCandidates(candidates.slice(0, MAX_CANDIDATES), domLimited || linkOnlyUncertain), hardLimited: scanLimited };
}
const kindOf = (c: Candidate) => c.type === 'link' ? 'link' : 'code';
export function selectCandidates(candidates: Candidate[], limited = false): Extraction {
  // Rule tier, then priority, then score; a code outranks a link within MARGIN.
  const rank = (c: Candidate) => c.score + (kindOf(c) === 'code' ? MARGIN : 0);
  const sorted = [...candidates].sort((a, b) => (b.tier ?? 0) - (a.tier ?? 0) || (b.priority ?? 0) - (a.priority ?? 0) || rank(b) - rank(a));
  const seen = new Set<string>();
  const unique = sorted.filter(c => { const key = `${c.type}:${c.value}`; if (seen.has(key)) return false; seen.add(key); return true; });
  const best = unique[0];
  // Another value of the same kind, tier and priority within MARGIN cannot be told apart.
  // Subtract 1e-9 so exact 0.05 differences (e.g. 0.82 - 0.77 in IEEE-754) are consistent.
  const rival = best && unique.slice(1).some(c => kindOf(c) === kindOf(best) && (c.tier ?? 0) === (best.tier ?? 0)
    && (c.priority ?? 0) === (best.priority ?? 0) && best.score - c.score < MARGIN - 1e-9);
  const status = limited ? 'ambiguous' : !best ? 'not_found' : rival ? 'ambiguous' : 'ok';
  return { status, code: status === 'ok' && best.type !== 'link' ? best.value : null,
    link: status === 'ok' && best.type === 'link' ? best.value : null,
    type: status === 'ok' ? best.type : null, confidence: status === 'ok' ? best.score : null,
    rule: status === 'ok' ? best.rule : null, candidates: unique, ...(limited ? { limited: true } : {}) };
}
