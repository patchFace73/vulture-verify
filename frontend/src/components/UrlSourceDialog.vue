<script setup>
import { onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import UrlImport from './UrlImport.vue'
import { api } from '../api'
const props = defineProps({ show: Boolean, mailboxId: { type: String, default: '' } })
// `saved` carries the ids to open afterwards (new source, or imported sources).
const emit = defineEmits(['update:show', 'saved'])
// New sources: fill one in by hand, or import the JSON from “导出来源”.
const mode = ref('manual')
// Set once an import succeeded; reported when the dialog closes by any route (完成, ✕, Esc).
let importedIds = null, loadSeq = 0
const fields = [{ id: 'id', label: '邮件 ID' }, { id: 'subject', label: '主题' }, { id: 'from', label: '发件人' }, { id: 'to', label: '收件人' }, { id: 'received_at', label: '收件时间' }, { id: 'text', label: '文本正文' }, { id: 'html', label: 'HTML 正文' }]
const initial = () => ({ name: '', address: '', url: '', allow_http: false, timeout_ms: 15000, max_bytes: 5242880, trusted_received_at: false, time_format: 'iso', mapping: {} })
/** @type {Record<string, any>} */
const form = reactive(initial()), headers = ref(''), replaceHeaders = ref(false)
/** @type {import('vue').Ref<string[]>} */
const headerNames = ref([])
const origin = ref('')
const sample = ref(''), contentType = ref('application/json')
/** @type {import('vue').Ref<any>} */
const preview = ref(null)
const error = ref(''), busy = ref(false)
watch(() => props.show, async show => {
  if (!show) { loadSeq++; busy.value = false; return }
  const seq = ++loadSeq
  importedIds = null
  mode.value = 'manual'
  Object.assign(form, initial()); headers.value = ''; replaceHeaders.value = false; headerNames.value = []; origin.value = ''; sample.value = ''; preview.value = null; error.value = ''
  if (props.mailboxId) {
    busy.value = true
    try {
      const data = await api(`/api/v1/url-sources/${props.mailboxId}`)
      if (seq !== loadSeq) return
      Object.assign(form, { name: data.name, address: data.address.startsWith('url:') ? '' : data.address, ...data.config })
      delete form.origin; delete form.headers
      origin.value = data.config.origin; headerNames.value = data.config.headers
    } catch (e) { if (seq === loadSeq) error.value = e.message } finally { if (seq === loadSeq) busy.value = false }
  }
})
function payload() {
  /** @type {Record<string, any>} */
  const data = { ...form, mapping: Object.fromEntries(Object.entries(form.mapping).filter(([, value]) => value)) }
  if (!data.address || props.mailboxId) delete data.address
  if (!data.url && props.mailboxId) delete data.url
  if (!props.mailboxId || replaceHeaders.value) {
    try { data.headers = headers.value.trim() ? JSON.parse(headers.value) : {} }
    catch { throw new Error('自定义请求头不是有效 JSON 对象') }
  }
  return data
}
async function testSample(live = false) {
  const seq = loadSeq
  error.value = ''; busy.value = true
  try {
    const data = payload()
    if (!live) { data.sample = sample.value; data.content_type = contentType.value }
    const result = await api(props.mailboxId ? `/api/v1/url-sources/${props.mailboxId}/preview` : '/api/v1/url-sources/preview', { method: 'POST', body: JSON.stringify(data) })
    if (seq !== loadSeq || !props.show) return
    preview.value = result
  } catch (e) { if (seq === loadSeq && props.show) error.value = e.message } finally { if (seq === loadSeq) busy.value = false }
}
function useMapping() { for (const item of preview.value.mappings) if (item.present) form.mapping[item.field] = item.path }
async function save() {
  error.value = ''; busy.value = true
  try {
    const saved = await api(props.mailboxId ? `/api/v1/url-sources/${props.mailboxId}` : '/api/v1/url-sources', { method: props.mailboxId ? 'PATCH' : 'POST', body: JSON.stringify(payload()) })
    importedIds = null
    emit('saved', [props.mailboxId || saved.id]); close(true)
  } catch (e) { error.value = e.message } finally { busy.value = false }
}
function clearSecrets() { loadSeq++; form.url = ''; headers.value = ''; sample.value = ''; preview.value = null }
function close(force = false) {
  if (force !== true && busy.value) return
  clearSecrets(); emit('update:show', false)
  if (importedIds) { emit('saved', importedIds); importedIds = null }
}
onMounted(() => window.addEventListener('vv-clear-secrets', clearSecrets))
onUnmounted(() => { window.removeEventListener('vv-clear-secrets', clearSecrets); clearSecrets() })
</script>
<template>
  <AppDialog :show="show" :title="mailboxId ? '编辑 URL 邮箱' : '添加 URL 邮箱'" size="l" :mask-closable="!busy" :close-on-esc="!busy" @update:show="value => !value && close()">
    <div v-if="!mailboxId" class="segmented" role="group" aria-label="添加方式"><button type="button" :aria-pressed="mode === 'manual'" @click="mode = 'manual'">手动填写</button><button type="button" :aria-pressed="mode === 'import'" @click="mode = 'import'">导入 JSON</button></div>
    <UrlImport v-if="!mailboxId && mode === 'import'" @imported="ids => (importedIds = ids)" @done="close" />
    <form v-else @submit.prevent="save">
      <p class="muted">每次响应应表示一封邮件。缺少可信收件时间时可查看与测试提取，不返回当前有效码。</p>
      <div class="form-grid"><label>来源名称<input v-model="form.name" maxlength="100" required /></label><label v-if="!mailboxId">逻辑邮箱地址（可选）<input v-model="form.address" type="email" placeholder="用于按地址查询" /></label></div>
      <label>{{ mailboxId ? '替换 URL（留空保留）' : '邮件 URL' }}<input v-model="form.url" type="url" :required="!mailboxId" autocomplete="off" placeholder="https://…" /><small v-if="origin">当前来源 {{ origin }}，路径和查询凭据已隐藏。</small></label>
      <label class="checkbox"><input v-model="form.allow_http" type="checkbox" />允许明文 HTTP（请求和凭据可能被网络中间方读取）</label>
      <details><summary>请求设置与自定义请求头</summary><p v-if="headerNames.length" class="muted">已保存的请求头：{{ headerNames.join('、') }}；值不回显。</p><label v-if="mailboxId" class="checkbox"><input v-model="replaceHeaders" type="checkbox" />替换所有已保存请求头</label><label v-if="!mailboxId || replaceHeaders">请求头 JSON<textarea v-model="headers" rows="3" autocomplete="off" spellcheck="false" placeholder='{"Authorization":"Bearer …"}' /></label><div class="form-grid"><label>超时（毫秒）<input v-model.number="form.timeout_ms" type="number" min="1000" max="15000" required /></label><label>响应大小上限（字节）<input v-model.number="form.max_bytes" type="number" min="1" max="5242880" required /></label></div></details>
      <h3 class="section-break">字段映射</h3><p class="muted">使用点号路径，例如 mail.subject。留空采用字段识别；日期字段仍须确认含义。</p>
      <div class="mapping-grid"><label v-for="field in fields" :key="field.id">{{ field.label }}字段<input v-model="form.mapping[field.id]" :placeholder="field.id === 'received_at' ? '例如 received_at 或 mail.date' : '自动识别'" /></label></div>
      <label>收件时间格式<select v-model="form.time_format"><option value="iso">ISO 8601（含时区）</option><option value="rfc2822">邮件日期格式（含时区）</option><option value="unix_seconds">Unix 秒</option><option value="unix_milliseconds">Unix 毫秒</option></select></label>
      <label class="checkbox"><input v-model="form.trusted_received_at" type="checkbox" />我已确认所选字段代表邮件收件时间，而非发件、抓取或页面更新时间</label>
      <details><summary>使用脱敏样本预览</summary><label>样本类型<select v-model="contentType"><option value="application/json">JSON</option><option value="message/rfc822">EML</option><option value="text/html">HTML</option><option value="text/plain">纯文本</option></select></label><label>响应样本<textarea v-model="sample" rows="5" spellcheck="false" /></label><button type="button" :disabled="busy || !sample" @click="testSample()">测试样本</button></details>
      <button type="button" :disabled="busy || (!mailboxId && !form.url.trim())" @click="testSample(true)">抓取预览</button>
      <section v-if="preview" class="url-preview" aria-label="映射预览"><h3>映射预览</h3><p>{{ ({ known: '可信收件时间已识别', unknown: '收件时间未知', invalid: '收件时间格式无效', future: '收件时间位于未来' })[preview.time_state] }}</p><div class="table-scroll"><table><thead><tr><th>原字段</th><th>标准字段</th><th>状态</th></tr></thead><tbody><tr v-for="item in preview.mappings" :key="item.field"><td>{{ item.path }}</td><td>{{ fields.find(f => f.id === item.field)?.label }}</td><td>{{ !item.present ? '字段缺失' : item.field === 'received_at' ? item.trusted ? '已确认含义' : '未确认含义' : '已识别' }}</td></tr></tbody></table></div><button type="button" @click="useMapping">应用识别到的字段路径</button><p class="muted">应用路径不会自动确认日期含义。</p><p><strong>{{ preview.subject }}</strong> · {{ preview.from || '未知发件人' }}</p><p class="preview-text">{{ preview.text_preview }}</p><p v-if="preview.extraction.code || preview.extraction.link">测试命中：<code>{{ preview.extraction.code || preview.extraction.link }}</code>（不代表当前有效）</p><p v-if="preview.limitation" class="info-state">{{ preview.limitation }}</p></section>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="form-actions section-break"><button type="button" :disabled="busy" @click="close()">取消</button><button class="primary" :disabled="busy">{{ busy ? '处理中…' : '保存来源' }}</button></div>
    </form>
  </AppDialog>
</template>
