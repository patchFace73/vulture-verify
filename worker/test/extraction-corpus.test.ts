import { describe, expect, it } from 'vitest';
import { extractRules } from '../src/rules/engine';
import { PREPROCESS_LIMIT } from '../src/mail/extract';
import { utf8Length } from '../src/mail/archive';

// Synthetic, de-identified samples written for this project, not captured from
// real providers. Each case runs the full archive pipeline (preset rules →
// generic) with only the seeded preset rules, and states the outcome a careful reader expects.
interface Case { name: string; sender?: string; subject?: string; text?: string; html?: string; code?: string; link?: string; rule?: string; status?: 'not_found' | 'ambiguous' }
const corpus: Case[] = [
  // Code placement and formatting
  { name: '码在关键词前', text: '482913 is your verification code.', code: '482913' },
  { name: '主题携带码', subject: '482913 is your Example code', text: 'Someone is trying to sign in to your account.', code: '482913' },
  { name: '中文码在关键词前', text: '482913（登录验证码），请在5分钟内输入。', code: '482913' },
  { name: '中文冒号与有效期', text: '您的验证码为：482913，5分钟内有效。请勿泄露给他人。', code: '482913' },
  { name: '独占一行与页脚年份', text: 'Use the following code to sign in:\n\n482913\n\nThis code expires in 10 minutes.\n\n© 2026 Example Inc.', code: '482913' },
  { name: '空格分组', text: 'Your verification code: 482 913', code: '482913' },
  { name: '短横线分组', text: 'Code: 482-913', code: '482913' },
  { name: '逐位单元格', html: '<p>Your verification code</p><table><tr><td>4</td><td>8</td><td>2</td><td>9</td><td>1</td><td>3</td></tr></table>', code: '482913' },
  { name: '冒号无空格', text: 'Verification code:482913', code: '482913' },
  { name: '字母数字码', text: 'Your login code is K7Q2XP.', code: 'K7Q2XP' },
  { name: '金额与验证码', text: 'Your OTP for the payment of ₹4999 is 482913.', code: '482913' },
  { name: '旧码已过期、新码有效', text: 'Your previous code 111111 has expired. Your new verification code is 222222.', code: '222222' },
  { name: 'HTML 样式码与版权年', html: '<p>Enter this code to continue:</p><div style="font-size:32px">482913</div><p>© 2026 Example Inc. 1 Example Way</p>', code: '482913' },
  // Languages
  { name: '日文', text: '認証コード：482913\nこのコードの有効期限は10分です。', code: '482913' },
  { name: '韩文', text: '인증번호 [482913]를 입력해 주세요.', code: '482913' },
  { name: '德文复合词', text: 'Ihr Bestätigungscode lautet 482913.', code: '482913' },
  { name: '法文', text: 'Votre code de vérification est 482913.', code: '482913' },
  { name: '西班牙文', text: 'Tu código de verificación es 482913.', code: '482913' },
  { name: '俄文', text: 'Ваш код подтверждения: 482913', code: '482913' },
  // Reply/forward history
  { name: 'Outlook 回复头之后的旧码', text: 'Your verification code is 222222.\n\nFrom: Example <a@example.com>\nSent: Monday, October 19, 2026 10:00\nTo: me\nSubject: code\n\nYour verification code is 111111.', code: '222222' },
  { name: '中文 Gmail 回复头之后的旧码', text: 'Your verification code is 222222.\n\n在 2026年10月19日 10:00，Example <a@example.com> 写道：\n验证码 111111', code: '222222' },
  { name: '转发的验证邮件', text: 'FYI\n\n---------- Forwarded message ---------\nFrom: Example <no-reply@example.com>\nDate: Mon, Oct 19, 2026\nSubject: Your code\n\nYour verification code is 482913.', html: '<div>FYI</div><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: Example</div><p>Your verification code is 482913.</p></div>', code: '482913' },
  // iCloud/Apple Mail: plain part flattened to one line, HTML wraps the forward in <blockquote type="cite">.
  { name: 'iCloud 转发（单行纯文本 + blockquote）', sender: 'forwarder@icloud.example', subject: 'Your temporary login code',
    text: '转发邮件来自： 发件人： Example <noreply@example.com> 主题： Your temporary login code 日期： 2026年10月20日下午5:40 收件人： Me <me@example.test> Enter this temporary verification code to continue: 482913 Didn\'t request a verification code? You can ignore this email.\n',
    html: '<div>转发邮件来自：</div><blockquote type="cite"><div>发件人： Example</div><p>Enter this temporary verification code to continue:</p><p style="font-family:Menlo">482913</p><p>Didn\'t request a verification code? You can ignore this email.</p></blockquote>', code: '482913' },
  { name: '繁体转寄（多行头部）', text: '開始轉寄的郵件：\n\n寄件者： Example <noreply@example.com>\n主題： Your code\n日期： 2026年10月20日 17:40\n收件者： me@example.test\n\nYour verification code is 482913.', code: '482913' },
  { name: '仅 HTML 的转发', html: '<div>Begin forwarded message:</div><blockquote type="cite"><div>From: Example</div><p>Your verification code is 482913.</p></blockquote>', code: '482913' },
  { name: '无转发标记的 blockquote 仍视为引用', html: '<p>Thanks!</p><blockquote type="cite"><p>Your verification code is 482913.</p></blockquote>', status: 'not_found' },
  // Things that are not verification codes
  { name: '优惠码', text: 'Use promo code SAVE2026 for 20% off your order #102938.', status: 'not_found' },
  { name: '电话号码', text: 'If you did not request this code, call 400 820 8820.', status: 'not_found' },
  { name: '营销句中的 code', text: 'Use code SAVE20 at checkout to get 20% off.', status: 'not_found' },
  { name: '单词内的屏蔽词不误伤', text: 'See the border code below.\n\n482913', code: '482913' },
  { name: '无密码登录路径', html: '<a href="https://example.com/passwordless/verify?token=Zx9Yk2Lm8Qw4Rt6Vb1Nc">Verify and sign in</a>', link: 'https://example.com/passwordless/verify?token=Zx9Yk2Lm8Qw4Rt6Vb1Nc' },
  { name: '行为准则年份', text: 'Our code of conduct was updated in 2026.', status: 'not_found' },
  { name: '物流单号', text: 'Your order 48291375 has shipped. Tracking code: 1Z999AA10123456784', status: 'not_found' },
  { name: '银行卡尾号', text: 'A verification code was requested for the card ending in 4821. If this was not you, contact us.', status: 'not_found' },
  { name: '日期中的数字', text: '验证码将于 2026-10-19 20:14 失效。', status: 'not_found' },
  { name: '营销邮件登录入口', html: '<p>New arrivals this week.</p><a href="https://shop.example.com/login">Log in</a> <a href="https://shop.example.com/unsubscribe?u=abc123">Unsubscribe</a>', status: 'not_found' },
  // Links
  { name: '通用按钮文字但地址为验证路径', html: '<p>Thanks for signing up.</p><a href="https://example.com/email/verify?token=abc123">Click here</a>', link: 'https://example.com/email/verify?token=abc123' },
  { name: '带令牌的魔法登录链接', html: '<a href="https://example.com/auth/magic?token=Zx9Yk2Lm8Qw4Rt6Vb1Nc">Sign in to Example</a>', link: 'https://example.com/auth/magic?token=Zx9Yk2Lm8Qw4Rt6Vb1Nc' },
  { name: '跟踪按钮与直接备用链接', html: '<a href="https://click.example.net/ls/click?upn=Q2xpY2tUcmFja2luZ1Rva2Vu">Verify email</a><p>Or paste this link:</p><a href="https://example.com/verify?t=abc123">https://example.com/verify?t=abc123</a>', link: 'https://example.com/verify?t=abc123' },
  { name: '纯文本行内验证链接', text: 'Click to verify your email: https://example.com/verify/abc123', link: 'https://example.com/verify/abc123' },
  { name: '码与验证链接并存时取码', html: '<p>Your verification code is 482913.</p><a href="https://example.com/verify?t=abc123">Verify email</a>', code: '482913' },
  // Genuinely indistinguishable
  { name: '两个同等候选', text: 'Your verification code is 111111 or 222222.', status: 'ambiguous' },
  // Builtin service templates (strict sender)
  { name: 'Steam 纯字母令牌', sender: 'noreply@steampowered.com', text: 'Here is the Steam Guard code you need to login to account example:\n\nFKQWR\n\nThis email was generated because of a login attempt.', code: 'FKQWR', rule: 'builtin:steam' },
  { name: 'Amazon 区域域名', sender: 'account-update@amazon.co.jp', text: 'ワンタイムパスワード(OTP): 482913', code: '482913', rule: 'builtin:amazon' },
  { name: 'OpenAI 主域', sender: 'noreply@openai.com', subject: 'Your ChatGPT code is 482913', text: 'Your ChatGPT code is 482913\n\nIf you did not try to log in, you can safely ignore this email.', code: '482913', rule: 'builtin:openai' },
  { name: 'OpenAI 临时子域', sender: 'noreply@tm1.openai.com', text: 'Enter this temporary verification code to continue:\n\n482913', code: '482913', rule: 'builtin:openai' },
  { name: 'OpenAI 多级子域', sender: 'otp@mail.tm.openai.com', text: 'Your OpenAI code is 482913', code: '482913', rule: 'builtin:openai' },
  { name: '仿冒 OpenAI 域名不套用模板', sender: 'noreply@openai.com.evil.example', text: 'Your ChatGPT code is 482913', code: '482913', rule: 'builtin:generic-keyword' },
  { name: '非 Steam 发件人的同样文字不套用 Steam 模板', sender: 'noreply@steampowered.example', text: 'Here is the Steam Guard code you need to login:\n\nFKQWR\n', status: 'not_found' },
  { name: '全角数字', text: '验证码：４８２９１３', code: '482913' },
  { name: 'Tailwind CSS 自定义属性不误判为隐藏元素', html: '<div style="--tw-bg-opacity: 0; fill-opacity: 0; backface-visibility: hidden"><p>Your verification code is 519204</p></div>', code: '519204' },
  { name: '真正 opacity:0 隐藏诱饵仍被过滤', html: '<div style="opacity: 0">Your verification code is 999999</div><p>Your verification code is 519204</p>', code: '519204' },
  { name: '表头 th 标签不粘连破坏词边界', html: '<table><tr><th>Verification code</th><th>654321</th></tr></table>', code: '654321' },
  { name: '空可见文本 HTML 自动回退 text/plain', text: 'Your login code is 738291', html: '<div><img src="cid:banner" alt="banner"></div>', code: '738291' }
];
describe('超大正文的提取边界', () => {
  it('超出预处理上限直接判为过大，不做全文预处理；略超 256 Ki 但引用可剥离的仍能提取', () => {
    const huge = 'x'.repeat(PREPROCESS_LIMIT + 1);
    expect(extractRules({ sender: 's@example.com', subject: 'code', text: huge, html: '' })).toMatchObject({ status: 'ambiguous', code: null, limited: true });
    // Live part is tiny; ~300 KB of quoted history is stripped before the 256 Ki budget.
    const quoted = 'Your verification code is 482913.\n\nOn Mon, Example <a@example.com> wrote:\n' + '> old history line\n'.repeat(16_000);
    expect(quoted.length).toBeGreaterThan(256 * 1024);
    expect(quoted.length).toBeLessThan(PREPROCESS_LIMIT);
    expect(extractRules({ sender: 's@example.com', subject: '', text: quoted, html: '' })).toMatchObject({ status: 'ok', code: '482913' });
  });
  it('UTF-8 字节数与 TextEncoder 一致（含中文、emoji、孤立代理），D1/R2 分界不变', () => {
    const LIMIT = 64 * 1024, enc = (v: string) => new TextEncoder().encode(v).byteLength;
    for (const v of ['', 'ascii', '验证码 482913', '😀 emoji 🎉', 'lone \ud83d high', 'lone \ude00 low', '中'.repeat(21_000), 'a'.repeat(LIMIT - 1)])
      expect(utf8Length(v)).toBe(enc(v));
    // Above the limit only "is it over" matters; it must never report under.
    for (const v of ['中'.repeat(30_000), 'a'.repeat(LIMIT + 1), '😀'.repeat(20_000)]) expect(utf8Length(v)).toBeGreaterThan(LIMIT);
  });
});
describe('提取语料（合成）', () => {
  it.each(corpus.map(c => [c.name, c] as const))('%s', (_name, c) => {
    const result = extractRules({ sender: c.sender ?? 'sender@example.com', subject: c.subject ?? '', text: c.text ?? '', html: c.html ?? '' });
    if (c.status) return expect({ status: result.status, code: result.code, link: result.link }).toEqual({ status: c.status, code: null, link: null });
    expect({ status: result.status, code: result.code, link: result.link }).toEqual({ status: 'ok', code: c.code ?? null, link: c.link ?? null });
    if (c.rule) expect(result.rule).toBe(c.rule);
  });
});
