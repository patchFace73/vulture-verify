<script setup>
import { onMounted, onUnmounted, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { api } from '../api'
// `reauth` names an account whose authorization failed: re-importing its line
// with overwrite is how credentials are replaced, so that is preselected.
const props = defineProps({ show: Boolean, source: { type: String, default: 'outlook_graph' }, reauth: { type: String, default: '' } })
const channel = () => props.source === 'imap' ? 'imap' : 'outlook'
const emit = defineEmits(['update:show', 'imported', 'done'])
const text = ref('')
/** @type {import('vue').Ref<any>} */
const preview = ref(null)
/** @type {import('vue').Ref<any>} */
const result = ref(null)
const error = ref(''), busy = ref(false), duplicates = ref('skip')
function clearSecrets() { text.value = ''; preview.value = null; result.value = null; error.value = '' }
async function upload(event) {
  const file = event.target.files[0]
  if (!file) return
  if (file.size > 2_000_000) { error.value = '文件不能超过 2 MB'; event.target.value = ''; return }
  error.value = ''; text.value = await file.text(); preview.value = null; result.value = null; event.target.value = ''
}
async function submit(confirm = false) {
  busy.value = true; error.value = ''
  try {
    const data = await api(`/api/v1/${channel()}/import`, { method: 'POST', body: JSON.stringify({ text: text.value, confirm, duplicates: duplicates.value }) })
    if (!confirm) preview.value = data
    else { result.value = data; text.value = ''; preview.value = null; emit('imported') }
  } catch (e) { error.value = e.message } finally { busy.value = false }
}
watch(() => props.show, open => {
  if (open) duplicates.value = props.reauth ? 'overwrite' : 'skip'
  else clearSecrets()
})
onMounted(() => window.addEventListener('vv-clear-secrets', clearSecrets))
onUnmounted(() => { window.removeEventListener('vv-clear-secrets', clearSecrets); clearSecrets() })
// On close, hand back the mailboxes this import created or replaced so the
// workspace can open the first one instead of leaving the user in the list.
function close() {
  if (busy.value) return
  const ids = (result.value?.items ?? []).filter(r => ['imported', 'overwritten'].includes(r.status) && r.mailbox_id).map(r => r.mailbox_id)
  text.value = ''; preview.value = null; result.value = null; error.value = ''
  emit('update:show', false); if (ids.length) emit('done', ids)
}
</script>
<template>
  <AppDialog :show="show" :title="source === 'imap' ? '导入 IMAP 账号' : '导入 Outlook Graph 账号'" size="m" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && close()">
    <p v-if="reauth" class="notice-line">粘贴 {{ reauth }} 的新凭据，确认时会覆盖旧凭据。</p>
    <p class="muted">每行一个账号：邮箱----密码----client_id----refresh_token。导入仅建立 {{ source === 'imap' ? 'IMAP' : 'Graph' }} 连接。</p>
    <template v-if="!preview && !result"><label>上传 TXT<input type="file" accept=".txt,text/plain" @change="upload" /></label><label>或粘贴账号<textarea v-model="text" rows="7" spellcheck="false" autocomplete="off" placeholder="粘贴四字段文本" /></label><button class="primary" :disabled="busy || !text.trim()" @click="submit()">预览导入</button></template>
    <template v-if="preview"><h3>确认导入内容</h3><p class="muted">格式校验不会验证授权或取件能力。</p><ul class="import-preview"><li v-for="row in preview.items" :key="row.line"><strong>第 {{ row.line }} 行 · {{ row.email }}</strong><small>{{ row.client_id }}</small><code>密码 {{ row.password }} · token {{ row.refresh_token }}</code></li><li v-for="row in preview.errors" :key="`error-${row.line}`" class="error">第 {{ row.line }} 行：{{ row.error }}</li></ul><label>同邮箱重复导入<select v-model="duplicates"><option value="skip">跳过已有账号</option><option value="overwrite">覆盖此 {{ source === 'imap' ? 'IMAP' : 'Graph' }} 来源的凭据</option></select></label><div class="form-actions"><button :disabled="busy" @click="preview = null">返回编辑</button><button class="primary" :disabled="busy || !preview.items.length" @click="submit(true)">确认导入 {{ preview.items.length }} 个账号</button></div></template>
    <template v-if="result"><h3>逐项导入结果</h3><ul class="import-preview"><li v-for="row in result.items" :key="row.line"><strong>第 {{ row.line }} 行 · {{ row.email }}</strong><span>{{ ({ imported: '已导入 · 尚未验证取件', skipped: '已跳过', overwritten: '已覆盖 · 尚未验证取件', error: '导入失败' })[row.status] }}</span><small v-if="row.error">{{ row.error }}</small></li></ul><button class="primary" @click="close">完成</button></template>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </AppDialog>
</template>
