<script setup>
import { onMounted, onUnmounted, ref } from 'vue'
import { api } from '../api'
// Panel inside the 添加来源 dialog (tab “导入 JSON”). Imports the JSON written by
// “导出来源” (or one source object / an array). Preview masks header values; the
// same logical address is skipped or overwritten.
const emit = defineEmits(['imported', 'done'])
// `imported` carries the ids this import created or replaced; `done` asks the dialog to close.
const text = ref('')
/** @type {import('vue').Ref<any>} */
const preview = ref(null)
/** @type {import('vue').Ref<any>} */
const result = ref(null)
const error = ref(''), busy = ref(false), duplicates = ref('skip')
async function upload(event) {
  const file = event.target.files[0]
  if (!file) return
  if (file.size > 1_000_000) { error.value = '文件不能超过 1 MB'; event.target.value = ''; return }
  error.value = ''; text.value = await file.text(); preview.value = null; result.value = null; event.target.value = ''
}
async function submit(confirm = false) {
  busy.value = true; error.value = ''
  try {
    const data = await api('/api/v1/url-sources/import', { method: 'POST', body: JSON.stringify({ text: text.value, confirm, duplicates: duplicates.value }) })
    if (!confirm) preview.value = data
    else { result.value = data; text.value = ''; preview.value = null; emit('imported', createdIds()) }
  } catch (e) { error.value = e.message } finally { busy.value = false }
}
const status = s => ({ imported: '已导入 · 尚未取件', skipped: '已跳过（地址已存在）', overwritten: '已覆盖 · 尚未取件', error: '导入失败' })[s]
const createdIds = () => (result.value?.items ?? []).filter(r => ['imported', 'overwritten'].includes(r.status) && r.id).map(r => r.id)
function clearSecrets() { text.value = ''; preview.value = null; result.value = null; error.value = '' }
function close() { clearSecrets(); emit('done') }
onMounted(() => window.addEventListener('vv-clear-secrets', clearSecrets))
onUnmounted(() => { window.removeEventListener('vv-clear-secrets', clearSecrets); clearSecrets() })
</script>
<template>
  <div class="url-import">
    <p class="muted">使用“导出来源”得到的 JSON；也接受单个来源对象或来源数组（字段：name、address、config）。</p>
    <template v-if="!preview && !result"><label>上传 JSON<input type="file" accept=".json,application/json" @change="upload" /></label><label>或粘贴 JSON<textarea v-model="text" rows="8" spellcheck="false" autocomplete="off" /></label><button class="primary" :disabled="busy || !text.trim()" @click="submit()">预览导入</button></template>
    <template v-if="preview"><h3>确认导入内容</h3><p class="muted">请求头的值已隐藏。导入后需要点“取件”验证。</p>
      <ul class="import-preview"><li v-for="row in preview.items" :key="row.index"><strong>第 {{ row.index }} 项 · {{ row.name }}</strong><small>{{ row.address || '无逻辑地址（自动生成）' }} · {{ row.origin }}</small><code v-if="Object.keys(row.headers).length">请求头 {{ Object.keys(row.headers).join('、') }}</code></li><li v-for="row in preview.errors" :key="`e${row.index}`" class="error">第 {{ row.index }} 项：{{ row.error }}</li></ul>
      <label>同一逻辑地址已存在时<select v-model="duplicates"><option value="skip">跳过</option><option value="overwrite">覆盖配置</option></select></label>
      <div class="form-actions"><button :disabled="busy" @click="preview = null">返回编辑</button><button class="primary" :disabled="busy || !preview.items.length" @click="submit(true)">确认导入 {{ preview.items.length }} 个来源</button></div></template>
    <template v-if="result"><h3>导入结果</h3><ul class="import-preview"><li v-for="row in result.items" :key="row.index"><strong>第 {{ row.index }} 项</strong><span>{{ status(row.status) }}</span><small v-if="row.error">{{ row.error }}</small></li></ul><button class="primary" @click="close">完成</button></template>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </div>
</template>
