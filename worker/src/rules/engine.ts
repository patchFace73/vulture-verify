import { RE2JS } from 're2js';
import { assert, AppError } from '../errors';
import type { Env } from '../types';
import { extract, extractionContent, plainLinks, selectCandidates, tooLargeToExtract, type Candidate } from '../mail/extract';
export interface Rule {
  id: string; name: string; sender: string | null; sender_match: 'exact' | 'regex'; subject: string | null; pattern: string;
  kind: 'code' | 'link'; priority: number; enabled: number; capture_group: number; flags: string;
  // Match against NFKC-folded text (full-width digits and colons). Presets use it.
  fold_width: number;
}
// Preset service templates. Migration 0017 writes them into vv_rules as ordinary
// rules (same ids), so the owner edits, disables or deletes them like any other;
// this list is the seed and the default for direct calls in tests. Tolerant phrasing: up
// to 40 non-digit characters (colon, "is", a line break) may sit between the
// label and the code. Synthetic fixtures only; unmatched mail falls back to
// the generic rule. Regex senders must match the whole address, so rotating
// subdomains match while look-alike domains such as openai.com.evil do not.
const GAP = '[^0-9\\n]{0,40}\\n?[^0-9]{0,8}';
const SUBDOMAINS = '(?:[a-z0-9-]+\\.)*';
const AMAZON_TLDS = '(?:com|co\\.uk|de|fr|it|es|ca|com\\.au|co\\.jp|in|com\\.mx|com\\.br|nl|se|pl|sg|ae|sa|com\\.tr|cn)';
const defaults: Omit<Rule, 'kind' | 'priority' | 'enabled' | 'capture_group' | 'subject' | 'fold_width'>[] = [
  { id: 'builtin:google', name: 'Google 验证码', sender: '@accounts.google.com', sender_match: 'exact', pattern: `(?:G-|(?:Google )?verification code${GAP}|验证码${GAP})([0-9]{6})(?:[^0-9]|$)`, flags: 'i' },
  { id: 'builtin:microsoft', name: 'Microsoft 安全码', sender: '@accountprotection.microsoft.com', sender_match: 'exact', pattern: `(?:security code|single-use code|安全代码|安全码|安全代碼|Sicherheitscode|code de sécurité|código de seguridad)${GAP}([0-9]{6,8})(?:[^0-9]|$)`, flags: 'i' },
  { id: 'builtin:github', name: 'GitHub 验证码', sender: '@github.com', sender_match: 'exact', pattern: `(?:verification code|device verification code|验证码)${GAP}([0-9]{6,8})(?:[^0-9]|$)`, flags: 'i' },
  { id: 'builtin:apple', name: 'Apple 验证码', sender: '.+@(?:id|email)\\.apple\\.com', sender_match: 'regex', pattern: `(?:verification code|Apple (?:ID|Account) code|验证码|驗證碼)${GAP}([0-9]{6})(?:[^0-9]|$)`, flags: 'i' },
  { id: 'builtin:amazon', name: 'Amazon OTP', sender: `.+@amazon\\.${AMAZON_TLDS}`, sender_match: 'regex', pattern: `(?:one[- ]time password|OTP|验证码|ワンタイムパスワード|Einmalkennwort|mot de passe à usage unique)${GAP}([0-9]{6})(?:[^0-9]|$)`, flags: 'i' },
  // OpenAI sends login codes from rotating subdomains (tm., tm1., …).
  { id: 'builtin:openai', name: 'OpenAI / ChatGPT 验证码', sender: `.+@${SUBDOMAINS}openai\\.com`, sender_match: 'regex', pattern: `(?:ChatGPT code|OpenAI code|(?:temporary )?verification code|login code|验证码)${GAP}([0-9]{6})(?:[^0-9]|$)`, flags: 'i' },
  // Steam Guard codes are five upper-case letters/digits on their own line, so
  // matching is case-sensitive and line-anchored to avoid catching words.
  { id: 'builtin:steam', name: 'Steam 令牌', sender: '@steampowered.com', sender_match: 'exact', pattern: '(?:Steam Guard code|Login Code|Steam 令牌验证码)[^\\n]*\\n\\s*([A-Z0-9]{5})\\s*(?:\\n|$)', flags: '' }
];
export const presetRules: Rule[] = defaults.map(rule => ({ ...rule, subject: null, kind: 'code' as const, priority: 0, enabled: 1, capture_group: 1, fold_width: 1 }));
// Compiled patterns are pure; reuse them across mail in one isolate instead of
// recompiling every rule per message. Bounded so edits cannot grow it forever.
const compiled = new Map<string, ReturnType<typeof RE2JS.compile>>();
function cached(pattern: string, flags: number) {
  const key = `${flags}\0${pattern}`;
  let regex = compiled.get(key);
  if (!regex) { regex = RE2JS.compile(pattern, flags); if (compiled.size >= 512) compiled.clear(); compiled.set(key, regex); }
  return regex;
}
function compile(rule: Pick<Rule, 'pattern' | 'flags' | 'capture_group'>) {
  try {
    const flag = (rule.flags.includes('i') ? RE2JS.CASE_INSENSITIVE : 0) | (rule.flags.includes('m') ? RE2JS.MULTILINE : 0) | (rule.flags.includes('s') ? RE2JS.DOTALL : 0);
    const regex = cached(rule.pattern, flag);
    assert(rule.capture_group <= regex.groupCount(), 'invalid_rule', '捕获组超出正则中的分组数量');
    return regex;
  } catch (e) { if (e instanceof AppError) throw e; throw new AppError('invalid_rule', '正则语法不受支持；请使用 RE2 语法并检查捕获组'); }
}
function compileSender(pattern: string) {
  try { return cached(pattern, RE2JS.CASE_INSENSITIVE); }
  catch { throw new AppError('invalid_rule', '发件人正则语法不受支持；请使用 RE2 语法'); }
}
// Shared by extraction rules and sender filters: exact (full address or
// @domain, lower-cased) or an RE2 regex that must match the whole address.
export function senderCondition(input: any) {
  assert(input.sender == null || typeof input.sender === 'string', 'invalid_rule', '发件条件无效');
  const sender_match = input.sender_match ?? 'exact';
  assert(['exact', 'regex'].includes(sender_match), 'invalid_rule', '发件匹配方式必须是 exact/regex');
  // Regex keeps its case (\D vs \d); exact addresses are case-insensitive.
  const sender: string | null = (sender_match === 'regex' ? input.sender?.trim() : input.sender?.trim().toLowerCase()) || null;
  if (sender_match === 'regex') {
    assert(sender && sender.length <= 512, 'invalid_rule', '发件人正则需要 1–512 字符');
    compileSender(sender);
  } else assert(sender === null || sender.length <= 320 && /^(?:[^\s@]+)?@[a-z0-9.-]+$/.test(sender), 'invalid_rule', '发件条件需为完整地址或 @domain');
  return { sender, sender_match: (sender ? sender_match : 'exact') as 'exact' | 'regex' };
}
export function senderMatches(rule: Pick<Rule, 'sender' | 'sender_match'>, sender: string) {
  if (!rule.sender) return true;
  const address = sender.trim().toLowerCase();
  // Whole-address match: a partial match would let openai.com.evil.example through.
  if (rule.sender_match === 'regex') return compileSender(rule.sender).matches(address);
  return rule.sender.startsWith('@') ? address.slice(address.lastIndexOf('@')) === rule.sender : address === rule.sender;
}
export function ruleInput(input: any, id = ''): Rule {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'invalid_rule', '规则格式无效');
  const { sender, sender_match } = senderCondition(input);
  const name = input.name, pattern = input.pattern, subject = input.subject || null;
  assert(typeof name === 'string' && name.trim() && name.length <= 100, 'invalid_rule', '规则名称需要 1–100 字符');
  assert(typeof pattern === 'string' && pattern.length > 0 && pattern.length <= 1024, 'invalid_rule', '正则需要 1–1024 字符');
  assert(subject === null || typeof subject === 'string' && subject.length <= 500, 'invalid_rule', '主题条件最多 500 字符');
  const kind = input.kind ?? 'code', priority = input.priority ?? 0, capture_group = input.capture_group ?? 1, flags = input.flags ?? 'i', enabled = Number(input.enabled ?? 1);
  const fold_width = Number(input.fold_width ?? 0);
  assert(['code', 'link'].includes(kind), 'invalid_rule', '提取类型必须是 code/link');
  assert(Number.isInteger(priority) && priority >= -10000 && priority <= 10000, 'invalid_rule', '优先级范围为 -10000–10000');
  assert(Number.isInteger(capture_group) && capture_group >= 0 && capture_group <= 20, 'invalid_rule', '捕获组范围为 0–20');
  assert(typeof flags === 'string' && /^[ims]*$/.test(flags) && new Set(flags).size === flags.length, 'invalid_rule', '标志仅支持不重复的 i/m/s');
  assert(enabled === 0 || enabled === 1, 'invalid_rule', '启用状态无效');
  assert(fold_width === 0 || fold_width === 1, 'invalid_rule', '全角统一设置无效');
  const rule: Rule = { id, name: name.trim(), sender, sender_match, subject, pattern, kind, priority, capture_group, flags, enabled, fold_width };
  compile(rule); return rule;
}
export const RULE_LIMIT = 100;
// All rules are peers: priority decides, ties with different values are ambiguous.
export async function configuredRules(env: Env) {
  const all = (await env.DB.prepare(`SELECT * FROM vv_rules ORDER BY priority DESC,created_at,id LIMIT ${RULE_LIMIT + 1}`).all<Rule>()).results;
  return { all, enabled: all.filter(rule => rule.enabled).slice(0, RULE_LIMIT) };
}
export interface RuleSample { sender: string; subject: string; text: string; html: string }
export function extractRules(sample: RuleSample, rules: Rule[] = presetRules, maxRules = RULE_LIMIT) {
  if (tooLargeToExtract(sample.subject, sample.text, sample.html)) return selectCandidates([], true);
  const content = extractionContent(sample.text, sample.html), full = `${sample.subject}\n${content.body}`;
  if (full.length > 256 * 1024 || rules.length > maxRules || content.visible?.limited) return selectCandidates([], true);
  const generic = extract(sample.subject, sample.text, sample.html, content);
  // Keep Tier-1 candidates in their own deduplicated bucket so Tier-0 noise
  // can never crowd out a valid rule match before the 128-candidate cap.
  const tier1Candidates: Candidate[] = [];
  const tier1Seen = new Map<string, Candidate>();
  let tier1Hits = 0;
  // Track hard scan/regex/candidate limits separately from anchor link capping
  // so linksLimited exemption can never erase a real hard truncation.
  let hardLimited = Boolean(content.visible?.limited || generic.hardLimited);
  const linksLimited = Boolean(content.visible?.linksLimited) || plainLinks(content.body).limited;
  const subject = sample.subject.toLowerCase();
  const foldedSubject = sample.subject.normalize('NFKC').toLowerCase();
  // Every rule outranks the generic keyword rule (tier 0); among rules only priority counts.
  const folded = full.normalize('NFKC');
  let matchedLinkRule = false, linkTargetLimited = false;
  let maxMatchedLinkPriority = -Infinity;
  let maxTier1CodePriority = -Infinity;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!senderMatches(rule, sample.sender)) continue;
    const ruleSubject = rule.subject ? (rule.fold_width ? rule.subject.normalize('NFKC').toLowerCase() : rule.subject.toLowerCase()) : null;
    if (ruleSubject && !(rule.fold_width ? foldedSubject : subject).includes(ruleSubject)) continue;
    if (rule.kind === 'link') {
      matchedLinkRule = true;
      if (rule.priority > maxMatchedLinkPriority) maxMatchedLinkPriority = rule.priority;
    }
    // Link rules can match visible anchor URLs, never hidden, quoted, or reply-history links.
    const base = rule.fold_width ? folded : full;
    const target = rule.kind === 'link' ? base + '\n' + (content.visible?.links.map(link => link.href).join('\n') || '') : base;
    if (target.length > 256 * 1024) {
      if (rule.kind === 'link' && base.length <= 256 * 1024) linkTargetLimited = true;
      else hardLimited = true;
      continue;
    }
    const matcher = compile(rule).matcher(target);
    let steps = 0;
    while (matcher.find()) {
      if (++steps > 512) { hardLimited = true; break; }
      const captured = matcher.group(rule.capture_group);
      if (!captured) continue;
      // Grouped codes ("482 913", "482-913") are one code; links are kept verbatim.
      const value = rule.kind === 'code' ? captured.replace(/[\s-]/g, '') : captured;
      if (rule.kind === 'code' && !/^[a-zA-Z0-9]{4,8}$/.test(value)) continue;
      if (rule.kind === 'link') {
        if (value.length > 8192) continue;
        try { const url = new URL(value); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue; } catch { continue; }
      }
      if (++tier1Hits > 128) { hardLimited = true; break; }
      const type = rule.kind === 'link' ? 'link' : /^\d+$/.test(value) ? 'numeric' : 'alphanumeric';
      const key = `${type}:${value}`;
      const existing = tier1Seen.get(key);
      if (existing) {
        if (rule.priority > (existing.priority ?? -Infinity)) {
          existing.priority = rule.priority;
          existing.rule = rule.id;
          existing.reason = `${rule.name}：条件符合，捕获组 ${rule.capture_group}，优先级 ${rule.priority}`;
        }
        if (type !== 'link' && rule.priority > maxTier1CodePriority) maxTier1CodePriority = rule.priority;
        continue;
      }
      if (tier1Candidates.length >= 128) { hardLimited = true; break; }
      const candidate: Candidate = {
        value, type, score: 0.98,
        rule: rule.id, tier: 1, priority: rule.priority,
        reason: `${rule.name}：条件符合，捕获组 ${rule.capture_group}，优先级 ${rule.priority}`
      };
      tier1Seen.set(key, candidate);
      tier1Candidates.push(candidate);
      if (type !== 'link' && rule.priority > maxTier1CodePriority) maxTier1CodePriority = rule.priority;
    }
  }
  const hasTier1Code = tier1Candidates.some(c => c.type !== 'link');
  const codeOutranksTruncatedLinks = hasTier1Code && (!matchedLinkRule || maxTier1CodePriority > maxMatchedLinkPriority);
  // When only the anchor-link cap (256 links) or href-concatenated target limit
  // was hit, a strictly higher-priority Tier-1 code match still resolves deterministically.
  // When no Tier-1 rule matches at all, preserve Tier-0 candidate-cap truncation.
  const tier0LimitedWithoutTier1 = tier1Candidates.length === 0 && Boolean(generic.limited);
  const limited = hardLimited || tier0LimitedWithoutTier1 || (linksLimited && !codeOutranksTruncatedLinks) || (linkTargetLimited && !codeOutranksTruncatedLinks);
  return selectCandidates([...tier1Candidates, ...generic.candidates], limited);
}
export async function extractConfigured(env: Env, sample: RuleSample) {
  return extractRules(sample, (await configuredRules(env)).enabled);
}
