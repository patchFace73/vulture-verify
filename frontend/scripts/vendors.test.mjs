import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { VENDORS, vendorOfMailbox, vendorOfName, vendorOfRule, vendorOfSender } from '../src/utils/vendors.js'

test('发件人只按地址识别：显示名冒充、相似域名都不给图标', () => {
  assert.equal(vendorOfSender('GitHub <noreply@github.com>'), 'github')
  assert.equal(vendorOfSender('noreply@notifications.github.com'), 'github')
  for (const fake of ['GitHub <security@evil.example>', 'github.com <x@evil.example>', '"noreply@github.com" <x@evil.example>', 'GitHub <x@github.com.evil.example>', 'x@evilgithub.com', 'x@github.co', 'GitHub <noreply@github.com> <x@evil.example>', 'GitHub', '', null]) assert.equal(vendorOfSender(fake, 'Your GitHub code'), null, String(fake))
})
test('同一公司地址发出的子产品：按显示名或主题区分，且仅限该公司的地址', () => {
  assert.equal(vendorOfSender('AWS <no-reply@signin.aws>', 'Verify your email'), 'aws')
  assert.equal(vendorOfSender('Kiro <no-reply@signin.aws>'), 'kiro')
  assert.equal(vendorOfSender('AWS <no-reply@login.awsapps.com>', 'Sign in to Kiro'), 'kiro')
  assert.equal(vendorOfSender('OpenAI <noreply@tm.openai.com>', 'Your Codex sign-in code'), 'codex')
  assert.equal(vendorOfSender('OpenAI <noreply@tm.openai.com>', 'Your ChatGPT code is 204418'), 'openai')
  assert.equal(vendorOfSender('WorkBuddy <workbuddy@tencent.com>'), 'workbuddy')
  assert.equal(vendorOfSender('Kiro <x@evil.example>', 'Kiro'), null)
})
test('用户点名的服务都能识别', () => {
  for (const [sender, key] of [['a@x.ai', 'xai'], ['a@cursor.sh', 'cursor'], ['a@mail.cursor.com', 'cursor'], ['a@kiro.dev', 'kiro'], ['a@workbuddy.ai', 'workbuddy'], ['a@amazon.co.jp', 'amazon'], ['a@aws.amazon.com', 'aws'], ['a@x.com', 'x'], ['a@accountprotection.microsoft.com', 'microsoft']]) assert.equal(vendorOfSender(sender), key, sender)
  for (const [name, key] of [['GitHub', 'github'], ['xAI', 'xai'], ['Codex', 'codex'], ['WorkBuddy', 'workbuddy'], ['AWS', 'aws'], ['Amazon Web Services', 'aws'], ['kiro', 'kiro'], ['Cursor Pro', 'cursor'], ['X', 'x'], ['腾讯云', 'tencent'], ['Google Workspace', 'google']]) assert.equal(vendorOfName(name), key, name)
})
test('名称按整词匹配，不从单词中间猜', () => {
  for (const name of ['Applet', 'Steamboat', 'Metal shop', 'mailbox x', 'linearly', '工作', '', undefined]) assert.equal(vendorOfName(name), null, String(name))
})
test('规则：先看发件人条件（含正则），再看名称', () => {
  assert.equal(vendorOfRule({ name: '验证码', sender: '@accounts.google.com' }), 'google')
  assert.equal(vendorOfRule({ name: '验证码', sender: '.+@(?:[a-z0-9-]+\\.)*openai\\.com' }), 'openai')
  assert.equal(vendorOfRule({ name: 'Amazon OTP', sender: '.+@amazon\\.(?:com|co\\.uk|de)' }), 'amazon')
  assert.equal(vendorOfRule({ name: 'PIN', sender: '@evilgithub.com' }), null)
})
test('邮箱：域名地址按前缀识别；Outlook 账号不猜', () => {
  assert.equal(vendorOfMailbox({ source: 'domain', address: 'github@example.test' }), 'github')
  assert.equal(vendorOfMailbox({ source: 'domain', address: 'openai.dev@example.test' }), 'openai')
  assert.equal(vendorOfMailbox({ source: 'domain', address: 'mygithub@example.test' }), null)
  assert.equal(vendorOfMailbox({ source: 'domain', address: 'me@github.com' }), null)
  assert.equal(vendorOfMailbox({ source: 'outlook_graph', address: 'github@outlook.com' }), null)
  assert.equal(vendorOfMailbox({ source: 'url', name: 'Cursor 接码' }), 'cursor')
})
test('域名不重复归属；每个服务都有图标文件，没有多余文件', async () => {
  const domains = Object.values(VENDORS).flatMap(v => v.domains)
  assert.equal(new Set(domains).size, domains.length)
  const files = (await readdir(new URL('../src/assets/vendors/', import.meta.url))).filter(f => f.endsWith('.svg')).map(f => f.slice(0, -4)).sort()
  assert.deepEqual(files, Object.keys(VENDORS).sort())
})
