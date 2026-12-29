<script setup>
import { computed, onMounted, ref } from 'vue'
import { useMessage } from 'naive-ui'
import AppDialog from './AppDialog.vue'
import GlideSlab from './GlideSlab.vue'
import PageMasthead from './PageMasthead.vue'
import { api } from '../api'
import { withReauth } from '../reauth'
import { useSecretScope } from '../composables/useSecretScope'
import { SCOPES, SECTIONS, ERRORS } from '../api-docs'
import { pageOfSource } from '../navigation'
import { parseLocalDateTime } from '../utils/format'
// Top-level page (same level as 2FA / 提取规则): API Key management + docs.
const notice = useMessage()
const tab = ref('keys')
/** @type {import('vue').Ref<any[]>} */
const keys = ref([])
/** @type {import('vue').Ref<any[]>} */
const boxes = ref([])
const error = ref(''), busy = ref(false)
const keyName = ref('')
/** @type {import('vue').Ref<string[]>} */
const keyScopes = ref(['mail:read'])
const keyExpires = ref(''), restrict = ref(false)
/** @type {import('vue').Ref<string[]>} */
const selectedBoxes = ref([])
const createdKey = ref('')
/** @type {import('vue').Ref<string[]>} */
const createdScopes = ref([])
/** @type {import('vue').Ref<any>} */
const revokeTarget = ref(null)
const origin = location.origin
const fill = text => text.replaceAll('{origin}', origin)
const fmt = t => new Date(t).toLocaleString('zh-CN')
const parseList = raw => { try { const v = JSON.parse(raw); return Array.isArray(v) ? v : [] } catch { return [] } }
const keyState = k => k.revoked_at ? '已撤销' : k.expires_at && k.expires_at <= Date.now() ? '已过期' : ''
const keyMeta = k => [`创建于 ${fmt(k.created_at)}`, k.expires_at ? `${k.expires_at <= Date.now() ? '已于 ' : ''}${fmt(k.expires_at)} 到期` : '不过期', k.mailbox_ids ? `限 ${parseList(k.mailbox_ids).length} 个邮箱` : '全部邮箱'].join(' · ')
// Written by the server on authenticated calls (throttled every 5 min); null = never used.
const lastUsed = k => k.last_used_at ? `最近使用 ${fmt(k.last_used_at)}` : '从未使用'
// A first call the owner can paste; picks an endpoint the new key can use.
const usage = computed(() => {
  const auth = `-H "Authorization: Bearer ${createdKey.value}"`
  return createdScopes.value.includes('mail:read') ? `curl ${auth} \\\n  "${origin}/api/v1/code?address=you@example.com&wait=30"`
    : createdScopes.value.includes('otp:read') ? `curl ${auth} \\\n  "${origin}/api/v1/otp/entries"` : `curl ${auth} \\\n  "${origin}/api/v1/mailboxes"`
})
const secretScope = useSecretScope(() => { createdKey.value = ''; createdScopes.value = [] })
function clearSecrets() { secretScope.clear() }
function selectTab(next) {
  if (tab.value === 'keys' && next !== 'keys') secretScope.clear()
  tab.value = next
}
async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); notice.success(done) } catch { notice.error('无法写入剪贴板，请手动选择复制') }
}
async function load() { keys.value = (await api('/api/v1/api-keys')).items }
async function toggleRestrict() { if (restrict.value && !boxes.value.length) try { boxes.value = (await api('/api/v1/mailboxes')).items } catch (e) { error.value = e.message } }
async function createKey() {
  if (busy.value) return
  const expiresAt = parseLocalDateTime(keyExpires.value)
  if (Number.isNaN(expiresAt)) { error.value = '过期时间格式无效'; return }
  const epoch = secretScope.epoch()
  busy.value = true; error.value = ''
  try {
    const result = await withReauth(() => api('/api/v1/api-keys', { method: 'POST', body: JSON.stringify({ name: keyName.value, scopes: keyScopes.value, mailbox_ids: restrict.value ? selectedBoxes.value : null, expires_at: expiresAt }) }))
    if (!secretScope.isCurrent(epoch)) return
    createdKey.value = result.key; createdScopes.value = [...keyScopes.value]
    keyName.value = ''; keyExpires.value = ''; restrict.value = false; selectedBoxes.value = []
    await load()
  } catch (e) { if (secretScope.isCurrent(epoch) && e.code !== 'reauth_cancelled') notice.error(e.message) } finally { busy.value = false }
}
async function confirmRevoke() {
  const target = revokeTarget.value
  if (!target || busy.value) return
  busy.value = true
  try {
    await api(`/api/v1/api-keys/${target.id}`, { method: 'DELETE' })
    revokeTarget.value = null
    notice.success('Key 已撤销')
    await load()
  } catch (e) { notice.error(e.message) } finally { busy.value = false }
}
onMounted(() => {
  void load().catch(e => { error.value = e.message })
})
</script>
<template>
  <main id="workspace-main" tabindex="-1" class="settings-page api-page">
    <PageMasthead number="07" eyebrow="脚本与自动化" title="API">用 API Key 让脚本取验证码、管理邮箱和 2FA。Key 只在创建时显示一次。</PageMasthead>
    <nav class="settings-tabs" aria-label="API 分类"><GlideSlab selector="[aria-current=page]" /><button :aria-current="tab === 'keys' ? 'page' : undefined" @click="selectTab('keys')">API Key</button><button :aria-current="tab === 'docs' ? 'page' : undefined" @click="selectTab('docs')">接口文档</button></nav>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <section v-if="tab === 'keys'" class="settings-section">
      <h2>创建 Key</h2>
      <form @submit.prevent="createKey"><label>名称<input v-model="keyName" required maxlength="100" placeholder="例如：本地自动化" /></label>
        <fieldset><legend>作用域</legend><label v-for="[scope, text] in SCOPES" :key="scope" class="checkbox"><input v-model="keyScopes" type="checkbox" :value="scope" /><span class="scope-label">{{ text }}<code>{{ scope }}</code></span></label></fieldset>
        <label>过期时间（可选）<input v-model="keyExpires" type="datetime-local" /></label>
        <label class="checkbox"><input v-model="restrict" type="checkbox" @change="toggleRestrict" />只允许指定邮箱</label>
        <fieldset v-if="restrict"><legend>允许的邮箱</legend><label v-for="box in boxes" :key="box.id" class="checkbox"><input v-model="selectedBoxes" type="checkbox" :value="box.id" />{{ box.source === 'url' ? box.name : box.address }}<small class="muted"> · {{ pageOfSource(box.source).name }}</small></label><p v-if="!boxes.length" class="muted">暂无可选邮箱。</p></fieldset>
        <button class="primary" :disabled="busy || !keyScopes.length || (restrict && !selectedBoxes.length)">{{ busy ? '创建中…' : '创建 Key' }}</button></form>
      <div v-if="createdKey" class="secret-once" role="status"><strong>请保存，此 Key 仅本次展示</strong>
        <div class="secret-row"><code>{{ createdKey }}</code><button class="primary" @click="copyText(createdKey, 'Key 已复制')">复制 Key</button></div>
        <p class="muted">调用示例：</p><pre class="usage">{{ usage }}</pre><div class="form-actions"><button @click="copyText(usage, '示例已复制')">复制示例</button><button @click="selectTab('docs')">查看接口文档</button><button @click="clearSecrets">已保存，隐藏 Key</button></div></div>
      <h2 class="section-break">已有 Key</h2>
      <ul class="settings-list"><li v-for="key in keys" :key="key.id"><span><strong>{{ key.name }}</strong><small>{{ parseList(key.scopes).join(' · ') }}</small><small>{{ keyMeta(key) }}</small><small class="key-last-used">{{ lastUsed(key) }}</small></span><span v-if="keyState(key)" class="muted">{{ keyState(key) }}</span><button v-if="!key.revoked_at" :disabled="busy" @click="revokeTarget = key">撤销</button></li></ul>
      <p v-if="!keys.length" class="muted">还没有 Key。</p>
    </section>
    <section v-else class="settings-section api-docs">
      <h2>鉴权</h2>
      <p>每个请求带 <code>Authorization: Bearer &lt;Key&gt;</code>。基础地址 <code>{{ origin }}</code>，所有响应为 JSON，时间为 ISO 8601（UTC）。</p>
      <pre class="usage">export VV_KEY=vv_…
curl -H "Authorization: Bearer $VV_KEY" "{{ origin }}/api/v1/mailboxes"</pre>
      <h3>作用域</h3>
      <table class="docs-table"><tbody><tr v-for="[scope, text] in SCOPES" :key="scope"><td><code>{{ scope }}</code></td><td>{{ text }}</td></tr></tbody></table>
      <template v-for="section in SECTIONS" :key="section.title">
        <h2 class="section-break">{{ section.title }}</h2>
        <article v-for="item in section.items" :key="item.path" class="docs-endpoint">
          <h3><span class="docs-method">{{ item.method }}</span><code>{{ item.path }}</code><span class="docs-scope">{{ item.scope }}</span></h3>
          <p>{{ item.text }}</p>
          <div v-if="item.example" class="docs-example"><pre class="usage">{{ fill(item.example) }}</pre><button @click="copyText(fill(item.example), '示例已复制')">复制</button></div>
          <pre v-if="item.response" class="usage docs-response">{{ item.response }}</pre>
        </article>
      </template>
      <h2 class="section-break">错误</h2>
      <p>错误响应形如 <code>{"status":"error","error":{"code":"…","message":"…"}}</code>。</p>
      <table class="docs-table"><tbody><tr v-for="[code, text] in ERRORS" :key="code"><td><code>{{ code }}</code></td><td>{{ text }}</td></tr></tbody></table>
    </section>
  </main>
  <AppDialog :show="Boolean(revokeTarget)" title="撤销此 API Key？" size="s" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && !busy && (revokeTarget = null)">
    <p>撤销「{{ revokeTarget?.name }}」后，使用它的脚本将立即无法调用接口。无法撤销此操作。</p>
    <div class="form-actions"><button :disabled="busy" @click="revokeTarget = null">取消</button><button class="primary" :disabled="busy" @click="confirmRevoke">{{ busy ? '撤销中…' : '确认撤销' }}</button></div>
  </AppDialog>
</template>
