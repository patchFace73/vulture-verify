<script setup>
import { ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { useMessage } from 'naive-ui'
import { api } from '../api'
import { withReauth } from '../reauth'
import { useSecretScope } from '../composables/useSecretScope'
// Export one or several accounts/sources. Graph and IMAP: four-field TXT;
// URL: JSON with full configs. Verification is required unless verified within 5 minutes.
const props = defineProps({
  show: Boolean,
  source: { type: String, default: 'outlook_graph' },
  mailboxes: { type: /** @type {import('vue').PropType<any[]>} */ (Array), default: () => [] }
})
const emit = defineEmits(['update:show'])
const notice = useMessage(), error = ref(''), busy = ref(false)
const secretScope = useSecretScope(() => { error.value = '' })
watch(() => props.show, open => { if (open) error.value = '' })
const path = () => ({ imap: '/api/v1/imap/export', url: '/api/v1/url-sources/export' })[props.source] || '/api/v1/outlook/export'
const file = () => ({ imap: 'v-verify-imap-credentials.txt', url: 'v-verify-url-sources.json' })[props.source] || 'v-verify-graph-credentials.txt'
const label = b => (b.source === 'url' ? b.name : b.address)
const EXPORT_LIMIT = 200
async function download() {
  const epoch = secretScope.epoch()
  busy.value = true; error.value = ''
  try {
    const allIds = props.mailboxes.map(b => b.id)
    const texts = [], urlItems = []
    for (let i = 0; i < allIds.length; i += EXPORT_LIMIT) {
      const part = allIds.slice(i, i + EXPORT_LIMIT)
      const result = await withReauth(() => api(path(), { method: 'POST', body: JSON.stringify({ ids: part }) }))
      if (!secretScope.isCurrent(epoch)) return
      if (props.source === 'url') {
        const parsed = JSON.parse(result.text)
        if (Array.isArray(parsed?.items)) urlItems.push(...parsed.items)
      } else if (result.text) texts.push(result.text)
    }
    if (!secretScope.isCurrent(epoch)) return
    const content = props.source === 'url'
      ? JSON.stringify({ format: 'v-verify-url-sources', version: 1, items: urlItems }, null, 2)
      : texts.join('\n')
    secretScope.downloadBlob(new Blob([content], { type: props.source === 'url' ? 'application/json' : 'text/plain;charset=utf-8' }), file())
    notice.success(`已导出 ${props.mailboxes.length} 个${props.source === 'url' ? '来源' : '账号'}`); emit('update:show', false)
  } catch (e) { if (secretScope.isCurrent(epoch) && e.code !== 'reauth_cancelled') error.value = e.message } finally { busy.value = false }
}
</script>
<template>
  <AppDialog :show="show" :title="source === 'url' ? '导出 URL 来源' : '导出账号凭据'" size="s" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !busy && emit('update:show', value)">
    <p>{{ source === 'url' ? 'JSON 包含完整配置和请求头（可能含令牌）' : 'TXT 包含明文密码和刷新令牌' }}，请保存在安全位置。此操作会记录日志。</p>
    <details v-if="mailboxes.length > 1" class="policy-targets" open><summary>共 {{ mailboxes.length }} 个</summary><ul><li v-for="b in mailboxes" :key="b.id">{{ label(b) }}</li></ul></details>
    <p v-else-if="mailboxes[0]" class="mailbox-policy-address">{{ label(mailboxes[0]) }}</p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <div class="form-actions"><button :disabled="busy" @click="emit('update:show', false)">取消</button><button class="primary" :disabled="busy || !mailboxes.length" @click="download">{{ busy ? '导出中…' : '下载' }}</button></div>
  </AppDialog>
</template>
