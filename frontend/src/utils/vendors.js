// Which company or product something belongs to, for its icon. Pure functions;
// the artwork is in assets/vendors (frontend/scripts/vendor-icons.mjs).
//
// Mail is matched by the sender's address only. The display name is free text
// ("GitHub <x@evil.example>"), and a real logo beside it would vouch for a fake.
// Even an address can be forged: an icon is a reading aid, not proof of origin.
//
// key: [name, domains, other names]. Names match whole words, ignoring case;
// names of one or two letters only match the entire text.
const TABLE = {
  github: ['GitHub', 'github.com githubusercontent.com'], gitlab: ['GitLab', 'gitlab.com'], bitbucket: ['Bitbucket', 'bitbucket.org'],
  xai: ['xAI', 'x.ai'], grok: ['Grok', 'grok.com'], openai: ['OpenAI', 'openai.com chatgpt.com', 'chatgpt'], codex: ['Codex', ''], anthropic: ['Anthropic', 'anthropic.com'], claude: ['Claude', 'claude.ai claude.com'],
  workbuddy: ['WorkBuddy', 'workbuddy.ai'], codebuddy: ['CodeBuddy', 'codebuddy.ai codebuddy.cn'], aws: ['AWS', 'signin.aws awsapps.com aws.amazon.com amazonaws.com aws.com', 'amazon web services'], kiro: ['Kiro', 'kiro.dev'], cursor: ['Cursor', 'cursor.com cursor.sh', 'anysphere'],
  windsurf: ['Windsurf', 'windsurf.com codeium.com', 'codeium'], copilot: ['Copilot', ''], trae: ['Trae', 'trae.ai trae.cn'], replit: ['Replit', 'replit.com'], jetbrains: ['JetBrains', 'jetbrains.com'], manus: ['Manus', 'manus.im'],
  gemini: ['Gemini', 'gemini.google.com'], deepseek: ['DeepSeek', 'deepseek.com'], kimi: ['Kimi', 'kimi.com moonshot.cn', 'moonshot'], zhipu: ['智谱', 'zhipuai.cn bigmodel.cn z.ai', 'zhipu bigmodel'], perplexity: ['Perplexity', 'perplexity.ai'], mistral: ['Mistral', 'mistral.ai'],
  huggingface: ['Hugging Face', 'huggingface.co', 'huggingface'], openrouter: ['OpenRouter', 'openrouter.ai'], groq: ['Groq', 'groq.com'], cohere: ['Cohere', 'cohere.com'], poe: ['Poe', 'poe.com'], midjourney: ['Midjourney', 'midjourney.com'], elevenlabs: ['ElevenLabs', 'elevenlabs.io'], suno: ['Suno', 'suno.com suno.ai'], runway: ['Runway', 'runwayml.com'],
  google: ['Google', 'google.com youtube.com', 'gmail youtube 谷歌'], microsoft: ['Microsoft', 'microsoft.com microsoftonline.com live.com office.com', 'outlook hotmail 微软'], azure: ['Azure', 'azure.com'], apple: ['Apple', 'apple.com', 'icloud 苹果'], amazon: ['Amazon', 'amazon.com amazon.co.uk amazon.de amazon.fr amazon.it amazon.es amazon.ca amazon.com.au amazon.co.jp amazon.in amazon.com.mx amazon.com.br amazon.nl amazon.se amazon.pl amazon.sg amazon.ae amazon.sa amazon.com.tr amazon.cn', '亚马逊'],
  cloudflare: ['Cloudflare', 'cloudflare.com'], vercel: ['Vercel', 'vercel.com'], netlify: ['Netlify', 'netlify.com'], railway: ['Railway', 'railway.app railway.com'], supabase: ['Supabase', 'supabase.com supabase.io'], digitalocean: ['DigitalOcean', 'digitalocean.com'], hetzner: ['Hetzner', 'hetzner.com hetzner.de'], oracle: ['Oracle', 'oracle.com oraclecloud.com'], ibm: ['IBM', 'ibm.com'], nvidia: ['NVIDIA', 'nvidia.com'],
  docker: ['Docker', 'docker.com'], npm: ['npm', 'npmjs.com'], godaddy: ['GoDaddy', 'godaddy.com'], namecheap: ['Namecheap', 'namecheap.com'], okta: ['Okta', 'okta.com'], '1password': ['1Password', '1password.com'], bitwarden: ['Bitwarden', 'bitwarden.com'], proton: ['Proton', 'proton.me protonmail.com', 'protonmail'],
  notion: ['Notion', 'notion.so notion.com makenotion.com'], linear: ['Linear', 'linear.app'], slack: ['Slack', 'slack.com'], discord: ['Discord', 'discord.com discordapp.com'], zoom: ['Zoom', 'zoom.us zoom.com'], figma: ['Figma', 'figma.com'], atlassian: ['Atlassian', 'atlassian.com atlassian.net', 'jira confluence trello'], dropbox: ['Dropbox', 'dropbox.com dropboxmail.com'], adobe: ['Adobe', 'adobe.com'], shopify: ['Shopify', 'shopify.com'], wordpress: ['WordPress', 'wordpress.com'],
  stripe: ['Stripe', 'stripe.com'], paypal: ['PayPal', 'paypal.com'], binance: ['Binance', 'binance.com', '币安'], coinbase: ['Coinbase', 'coinbase.com'],
  x: ['X', 'x.com twitter.com', 'twitter'], telegram: ['Telegram', 'telegram.org'], reddit: ['Reddit', 'reddit.com redditmail.com'], linkedin: ['LinkedIn', 'linkedin.com'], facebook: ['Facebook', 'facebook.com facebookmail.com'], instagram: ['Instagram', 'instagram.com'], meta: ['Meta', 'meta.com'], tiktok: ['TikTok', 'tiktok.com'], spotify: ['Spotify', 'spotify.com'], netflix: ['Netflix', 'netflix.com'], twitch: ['Twitch', 'twitch.tv'], airbnb: ['Airbnb', 'airbnb.com'], uber: ['Uber', 'uber.com'],
  steam: ['Steam', 'steampowered.com', 'valve'], epicgames: ['Epic Games', 'epicgames.com', 'epic epicgames'], playstation: ['PlayStation', 'playstation.com'], nintendo: ['Nintendo', 'nintendo.com nintendo.net'],
  tencent: ['腾讯', 'tencent.com', 'tencent 腾讯云'], qq: ['QQ', 'qq.com'], wechat: ['微信', 'wechat.com', 'wechat weixin'], alibaba: ['阿里巴巴', 'alibaba.com aliyun.com alibabacloud.com alibaba-inc.com', 'alibaba aliyun 阿里云'], alipay: ['支付宝', 'alipay.com', 'alipay'], taobao: ['淘宝', 'taobao.com', 'taobao'], bytedance: ['字节跳动', 'bytedance.com volcengine.com', 'bytedance 火山引擎'], baidu: ['百度', 'baidu.com', 'baidu'], bilibili: ['哔哩哔哩', 'bilibili.com', 'bilibili b站'], zhihu: ['知乎', 'zhihu.com', 'zhihu'], huawei: ['华为', 'huawei.com', 'huawei'], xiaomi: ['小米', 'xiaomi.com', 'xiaomi']
}
// Products that send from their parent's address: on that address, and only
// there, the display name and subject say which product it is.
const PRODUCTS = { aws: ['kiro'], amazon: ['kiro', 'aws'], openai: ['codex'], anthropic: ['claude'], xai: ['grok'], google: ['gemini'], microsoft: ['azure', 'copilot'], github: ['copilot'], tencent: ['workbuddy', 'codebuddy', 'wechat', 'qq'] }

const words = value => value.split(' ').filter(Boolean)
export const VENDORS = Object.fromEntries(Object.entries(TABLE).map(([key, [name, domains, others = '']]) => [key, { key, name, domains: words(domains), names: [...new Set([name.toLowerCase(), key, ...(others === 'amazon web services' ? [others] : words(others))])] }]))
const NAMES = Object.values(VENDORS).flatMap(v => v.names.map(name => ({ name, key: v.key }))).sort((a, b) => b.name.length - a.name.length)
const ASCII = /^[\x20-\x7e]+$/, edge = c => c === undefined || !/[a-z0-9]/.test(c)
function mentions(text, name) {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) if (!ASCII.test(name) || (edge(text[at - 1]) && edge(text[at + name.length]))) return true
  return false
}
// Free text the owner chose: a 2FA issuer, a rule name, a URL source name.
export function vendorOfName(value) {
  const text = (value || '').trim().toLowerCase()
  if (!text) return null
  return (NAMES.find(n => n.name === text) ?? NAMES.find(n => (n.name.length > 2 || !ASCII.test(n.name)) && mentions(text, n.name)))?.key ?? null
}
function vendorOfDomain(host) {
  let found = null
  for (const v of Object.values(VENDORS)) for (const domain of v.domains) if ((host === domain || host.endsWith(`.${domain}`)) && domain.length > (found?.length ?? 0)) found = { key: v.key, length: domain.length }
  return found?.key ?? null
}
// `Name <a@b.example>` or a bare address. Of several "<…>" the last one is the address.
export function senderAddress(sender) {
  const text = (sender || '').trim(), bracketed = text.match(/<([^<>\s]+@[^<>\s@]+)>\s*$/)
  return (bracketed?.[1] ?? (/^[^\s<>@]+@[^\s<>@]+$/.test(text) ? text : '')).toLowerCase()
}
export function vendorOfSender(sender, subject = '') {
  const address = senderAddress(sender), parent = address && vendorOfDomain(address.slice(address.lastIndexOf('@') + 1).replace(/\.$/, ''))
  if (!parent) return null
  const text = `${sender} ${subject}`.toLowerCase()
  return PRODUCTS[parent]?.find(key => VENDORS[key].names.some(name => mentions(text, name))) ?? parent
}
// A rule or filter: its sender condition (address, @domain or regex), else its name.
/** @param {{ sender?: string; name?: string }} [rule] */
export function vendorOfRule({ sender, name } = {}) {
  const hosts = (sender || '').toLowerCase().replace(/\\\./g, '.').match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? []
  return hosts.map(vendorOfDomain).find(Boolean) ?? vendorOfName(name)
}
// Domain addresses are often named after the service they were made for
// (github@…, openai.dev@…). Outlook accounts are people: no icon guess there.
export function vendorOfMailbox(box) {
  if (box?.source === 'url') return vendorOfName(box.name)
  if (box?.source !== 'domain') return null
  const parts = (box.address || '').split('@')[0].toLowerCase().split(/[._+-]/)
  return NAMES.find(n => n.name.length > 2 && parts.includes(n.name))?.key ?? null
}
