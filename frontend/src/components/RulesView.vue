<script setup>
import { onMounted, reactive, ref } from 'vue'
import AppDialog from './AppDialog.vue'
import VendorMark from './VendorMark.vue'
import { vendorOfRule } from '../utils/vendors'
import PageMasthead from './PageMasthead.vue'
import { useMessage } from 'naive-ui'
import { api } from '../api'
import { takeRuleDraft } from '../utils/rule-draft'
const notice = useMessage()
/** @type {import('vue').Ref<any[]>} */
const rules = ref([])
const limit = ref(100), editing = ref(false), busy = ref(false), error = ref(''), removeId = ref('')
const toggling = reactive({})
/** @type {Record<string, any>} */
const form = reactive({})
const sample = reactive({ sender: 'sender@example.com', subject: '登录验证', text: 'PIN: ABC123', html: '' }), messageId = ref(''), useMessageId = ref(false)
// Keep page test results separate from edit-dialog draft results so closing a
// cancelled draft never leaks draft output onto the main page.
/** @type {import('vue').Ref<any>} */
const pageResult = ref(null)
/** @type {import('vue').Ref<any>} */
const draftResult = ref(null)
// Mail handed over from the reader; shown instead of a bare message ID.
/** @type {import('vue').Ref<any>} */
const fromMail = ref(null)
// One list in server order (priority, then creation). Preset and owner rules
// are peers (PRD D004): no grouping, no label saying where a rule came from.
// The regex is folded by default so long patterns do not fill the screen.
const showPattern = ref(false)
const status = value => ({ ok: '唯一命中', not_found: '未找到候选', ambiguous: '无法确定唯一结果' })[value] || value
const senderText = rule => !rule.sender ? '不限' : rule.sender_match === 'regex' ? `正则 ${rule.sender}` : rule.sender
async function load() { const data = await api('/api/v1/rules'); rules.value = data.items; limit.value = data.limit ?? 100 }
function edit(rule) { Object.assign(form, { id: '', name: '', sender: '', sender_match: 'exact', subject: '', pattern: 'PIN: ([A-Z0-9]{6})', kind: 'code', priority: 0, capture_group: 1, flags: 'i', enabled: 1, fold_width: 0, ...rule, ...(rule ? { sender: rule.sender || '', subject: rule.subject || '' } : {}) }); draftResult.value = null; error.value = ''; editing.value = true }
async function save() {
  if (busy.value) return
  busy.value = true; error.value = ''
  try { await api('/api/v1/rules' + (form.id ? '/' + encodeURIComponent(form.id) : ''), { method: form.id ? 'PATCH' : 'POST', body: JSON.stringify(form) }); await load(); editing.value = false; draftResult.value = null; notice.success('规则已保存，将用于新归档邮件') }
  catch (e) { error.value = e.message } finally { busy.value = false }
}
async function toggle(rule) {
  if (toggling[rule.id]) return
  toggling[rule.id] = true; error.value = ''
  try { await api(`/api/v1/rules/${encodeURIComponent(rule.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: Number(!rule.enabled) }) }); await load() }
  catch (e) { error.value = e.message } finally { toggling[rule.id] = false }
}
async function remove() {
  busy.value = true; error.value = ''
  try { await api(`/api/v1/rules/${encodeURIComponent(removeId.value)}`, { method: 'DELETE' }); removeId.value = ''; await load() }
  catch (e) { error.value = e.message } finally { busy.value = false }
}

async function test(draft = false) {
  busy.value = true; error.value = ''
  if (draft) draftResult.value = null
  else pageResult.value = null
  try {
    const out = await api('/api/v1/rules/test', { method: 'POST', body: JSON.stringify({ ...(useMessageId.value ? { message_id: messageId.value } : sample), ...(draft ? { rule: form } : {}) }) })
    if (draft) draftResult.value = out
    else pageResult.value = out
  } catch (e) { error.value = e.message } finally { busy.value = false }
}
onMounted(async () => {
  const mail = takeRuleDraft()
  if (mail) {
    fromMail.value = mail; messageId.value = mail.id; useMessageId.value = true
    // Start from this sender; the owner adjusts the pattern and tests it against the mail.
    const senderLabel = mail.sender ? (mail.sender.includes('@') ? mail.sender.slice(mail.sender.lastIndexOf('@') + 1) : mail.sender) : ''
    edit({ name: senderLabel ? `${senderLabel} 验证码` : '', sender: mail.sender })
  }
  try { await load() } catch (e) { if (!editing.value) error.value = e.message }
})
</script>
<template>
  <main id="workspace-main" tabindex="-1" class="rules-page"><PageMasthead number="06" eyebrow="可解释的验证信息提取" title="提取规则"><template #actions><button class="primary" @click="edit()">添加规则</button></template></PageMasthead>
    <p class="muted page-lead">所有规则按优先级排序，同优先级得到不同结果时标记为歧义；都未命中时使用通用关键词提取。列表里已经预先加入常见服务的规则，可以像其他规则一样修改、停用或删除。保存规则不改变历史邮件的有效期。</p>
    <p v-if="error && !editing && !removeId" class="error" role="alert">{{ error }}</p>
    <div class="rules-head"><p class="muted rules-count">共 {{ rules.length }} 条，最多 {{ limit }} 条</p><label class="checkbox"><input v-model="showPattern" type="checkbox" />显示提取正则</label></div>
    <ul class="rules-list rules-all"><li v-for="rule in rules" :key="rule.id" :class="{ off: !rule.enabled }"><VendorMark :vendor="vendorOfRule(rule)" :seed="rule.name" :size="44" /><div><strong>{{ rule.name }}</strong><small>{{ rule.enabled ? '已启用' : '已停用' }} · 优先级 {{ rule.priority }} · {{ rule.kind === 'code' ? '验证码' : '验证链接' }} · 发件人 {{ senderText(rule) }} · 主题包含 {{ rule.subject || '不限' }}</small><code v-if="showPattern">{{ rule.pattern }}</code></div><div class="form-actions"><button :disabled="Boolean(toggling[rule.id])" :aria-label="`${rule.enabled ? '停用' : '启用'} ${rule.name}`" @click="toggle(rule)">{{ rule.enabled ? '停用' : '启用' }}</button><button :aria-label="`编辑和测试 ${rule.name}`" @click="edit(rule)">编辑和测试</button><button :aria-label="`删除 ${rule.name}`" @click="removeId = rule.id; error = ''">删除</button></div></li></ul>
    <p v-if="!rules.length" class="muted">暂无规则，当前只使用通用关键词提取。</p>
    <section class="rule-testing" aria-label="规则测试"><h2>测试当前规则</h2><p class="muted">测试只展示提取结果，不保存邮件或延长有效期。</p><label class="checkbox"><input v-model="useMessageId" type="checkbox" />使用已归档邮件</label><template v-if="useMessageId"><p v-if="fromMail && messageId === fromMail.id" class="test-mail">测试邮件：<strong>{{ fromMail.subject || '（无主题）' }}</strong><span class="muted">{{ fromMail.sender }}</span></p><p v-else class="muted">在邮件阅读区点“用这封邮件写规则”可直接带入邮件；也可以填写 API 返回的邮件 ID。</p><label>邮件 ID<input v-model="messageId" placeholder="msg_…" /></label></template><template v-else><div class="otp-form-grid"><label>样本发件地址<input v-model="sample.sender" /></label><label>样本主题<input v-model="sample.subject" /></label></div><label>样本文本<textarea v-model="sample.text" rows="5" /></label><label>样本 HTML（优先使用可见内容）<textarea v-model="sample.html" rows="3" spellcheck="false" /></label></template><button class="primary" :disabled="busy" @click="test()">运行规则测试</button></section>
    <section v-if="pageResult" class="rule-results" role="region" aria-label="提取测试结果"><h2>{{ status(pageResult.status) }}</h2><p v-if="pageResult.limited" class="error">达到内容或候选预算，无法确认唯一结果。</p><p v-if="pageResult.code || pageResult.link"><code>{{ pageResult.code || pageResult.link }}</code></p><p class="muted">{{ pageResult.scoring }}</p><ul class="rules-list"><li v-for="(candidate, i) in pageResult.candidates" :key="i"><div><code>{{ candidate.value }}</code><small>评分 {{ candidate.score }}</small><p>{{ candidate.reason }}</p></div></li></ul></section>
  </main>
  <AppDialog :show="editing" :title="form.id ? '编辑提取规则' : '添加提取规则'" size="m" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && !busy && (editing = false, draftResult = null, error = '')"><form @submit.prevent="save"><p v-if="useMessageId && fromMail && messageId === fromMail.id" class="test-mail">“测试草稿”会用这封邮件：<strong>{{ fromMail.subject || '（无主题）' }}</strong></p><label>规则名称<input v-model="form.name" required maxlength="100" /></label><div class="otp-form-grid"><label>发件人匹配方式<select v-model="form.sender_match"><option value="exact">完整地址或 @domain</option><option value="regex">正则（匹配整个地址）</option></select></label><label>发件人条件<input aria-label="发件人条件" aria-describedby="rule-sender-hint" v-model="form.sender" :placeholder="form.sender_match === 'regex' ? '.+@(?:[a-z0-9-]+\\.)*example\\.com' : '完整地址或 @domain；留空不限'" :maxlength="form.sender_match === 'regex' ? 512 : 320" spellcheck="false" /><small id="rule-sender-hint">{{ form.sender_match === 'regex' ? 'RE2 正则，必须匹配整个发件地址（不区分大小写），可覆盖临时子域名。' : '@domain 只匹配该域本身，不含子域；需要子域请用正则。' }}发件人可以伪造，只用于选择规则，不作为身份证明。</small></label></div><label>主题包含<input v-model="form.subject" placeholder="留空不限" maxlength="500" /></label><label>提取正则<textarea aria-label="提取正则" aria-describedby="rule-pattern-hint" v-model="form.pattern" rows="3" required maxlength="1024" spellcheck="false" /><small id="rule-pattern-hint">RE2 语法。用括号捕获结果，不支持反向引用或前瞻。</small></label><div class="otp-form-grid"><label>提取类型<select v-model="form.kind"><option value="code">4–8 位数字或字母数字码</option><option value="link">HTTP(S) 验证链接</option></select></label><label>捕获组<input aria-label="捕获组" aria-describedby="rule-group-hint" v-model.number="form.capture_group" type="number" min="0" max="20" required /><small id="rule-group-hint">0 表示整个匹配</small></label><label>优先级<input aria-label="优先级" aria-describedby="rule-priority-hint" v-model.number="form.priority" type="number" min="-10000" max="10000" required /><small id="rule-priority-hint">数值大的优先；相同优先级、不同结果为歧义</small></label><label>匹配标志<input v-model="form.flags" placeholder="i / m / s" maxlength="3" /></label></div><label class="checkbox"><input v-model="form.fold_width" type="checkbox" :true-value="1" :false-value="0" />匹配前统一全角字符（如 １２３、：）</label><label class="checkbox"><input v-model="form.enabled" type="checkbox" :true-value="1" :false-value="0" />启用此规则</label><p class="muted">草稿测试使用页面中的样本或邮件 ID，并与其他已启用规则一起判断。</p><p v-if="error" class="error" role="alert">{{ error }}</p><div class="form-actions"><button type="button" :disabled="busy" @click="test(true)">测试草稿</button><button class="primary" :disabled="busy">保存规则</button></div><div v-if="draftResult" class="rule-results" role="region" aria-label="草稿测试结果"><h3>{{ status(draftResult.status) }}</h3><p v-if="draftResult.limited">达到提取预算，未返回有效结果。</p><ul class="rules-list"><li v-for="(candidate, i) in draftResult.candidates" :key="i"><div><code>{{ candidate.value }}</code><small>{{ candidate.rule }} · {{ candidate.reason }}</small></div></li></ul></div></form></AppDialog>
  <AppDialog :show="Boolean(removeId)" title="删除提取规则" size="s" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && !busy && (removeId = '', error = '')"><p>删除后新邮件不再使用此规则。已归档的提取结果仍保留。</p><p v-if="error" class="error" role="alert">{{ error }}</p><div class="form-actions"><button :disabled="busy" @click="removeId = ''; error = ''">取消</button><button class="primary" :disabled="busy" @click="remove">确认删除规则</button></div></AppDialog>
</template>
