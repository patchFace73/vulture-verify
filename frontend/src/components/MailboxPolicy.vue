<script setup>
import { computed, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import VendorMark from './VendorMark.vue'
import { vendorOfMailbox } from '../utils/vendors'
import ExpiryPresets from './ExpiryPresets.vue'
import { useMessage } from 'naive-ui'
import { api } from '../api'
import { loadSettings } from '../settings'
import { parseLocalDateTime } from '../utils/format'
// `mailboxes` holds one mailbox (edit its policy, or clear/delete it) or several
// (batch policy: every field starts at "不修改" and only changed fields are sent;
// batch delete: one atomic request, any source).
const props = defineProps({
  show: Boolean,
  mailboxes: { type: /** @type {import('vue').PropType<any[]>} */ (Array), default: () => [] },
  initialView: { type: String, default: 'policy' }
})
const emit = defineEmits(['update:show', 'updated'])
// view: policy | delete (connection) | clear (local history, keep connection)
const notice = useMessage(), busy = ref(false), error = ref(''), view = ref('policy'), history = ref('keep')
const enabled = ref('keep'), ttl = ref(''), mode = ref('keep'), days = ref(30), extraction = ref(''), linked = ref('keep'), expiry = ref(''), expiryChanged = ref(false)
// Batch only: ttl/extraction are 不修改 / 继承全局 / 指定 (then the number field).
const ttlMode = ref('keep'), extMode = ref('keep')
// Deleting several mailboxes with their mail cannot be undone: a second switch
// has to be lifted first. Changing the history choice lowers it again.
const armed = ref(false), needsArming = computed(() => batch.value && history.value === 'delete')
watch(history, () => { armed.value = false })
const BULK_LIMIT = 200 // worker/src/mail/routes.ts MAILBOX_BULK_LIMIT
const unread = computed(() => props.mailboxes.reduce((sum, b) => sum + (b.unread || 0), 0))
/** @type {import('vue').Ref<Record<string, any>>} */
const defaults = ref({})
const batch = computed(() => props.mailboxes.length > 1), box = computed(() => props.mailboxes[0])
const allDomain = computed(() => props.mailboxes.length > 0 && props.mailboxes.every(b => b.source === 'domain'))
const title = computed(() => view.value === 'policy' ? (batch.value ? `批量邮箱策略（${props.mailboxes.length} 个）` : '邮箱策略') : view.value === 'clear' ? '清空历史邮件' : batch.value ? `删除 ${props.mailboxes.length} 个邮箱` : '删除此邮箱')
const label = b => (b?.source === 'url' ? b.name : b?.address)
function localDate(time) { const d = new Date(time); return new Date(time - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) }
watch(() => props.show, async show => {
  if (!show || !box.value) return
  error.value = ''; history.value = 'keep'; expiryChanged.value = false
  armed.value = false
  view.value = props.initialView === 'delete' || (props.initialView === 'clear' && !batch.value) ? props.initialView : 'policy'
  if (batch.value) { ttlMode.value = 'keep'; extMode.value = 'keep'; enabled.value = 'keep'; ttl.value = ''; mode.value = 'keep'; days.value = 30; extraction.value = ''; linked.value = 'keep'; expiry.value = '' }
  else {
    const b = box.value
    enabled.value = b.enabled ? '1' : '0'; ttl.value = b.ttl_seconds ?? ''; mode.value = b.retention_mode || 'inherit'; days.value = b.retention_days ?? 30
    extraction.value = b.extraction_retention_seconds ?? ''; linked.value = b.delete_extracted_mail == null ? 'inherit' : String(b.delete_extracted_mail)
    expiry.value = b.expires_at ? localDate(b.expires_at) : ''
  }
  try { defaults.value = await loadSettings() } catch (e) { error.value = e.message }
})
// Single edit sends the whole form (as before); batch sends only what changed.
// `changes` drives the batch save button: "保存 N 项改动", disabled at 0.
const changes = computed(() => (batch.value ? Object.keys(patch({ strict: false })).length : 0))
function patch({ strict = true } = {}) {
  const out = {}
  if (enabled.value !== 'keep') out.enabled = enabled.value === '1'
  if (!batch.value) out.ttl_seconds = ttl.value === '' ? null : Number(ttl.value)
  else if (ttlMode.value !== 'keep') out.ttl_seconds = ttlMode.value === 'inherit' ? null : Number(ttl.value)
  if (mode.value !== 'keep') { out.retention_mode = mode.value; out.retention_days = mode.value === 'days' ? Number(days.value) : null }
  if (!batch.value) out.extraction_retention_seconds = extraction.value === '' ? null : Number(extraction.value)
  else if (extMode.value !== 'keep') out.extraction_retention_seconds = extMode.value === 'inherit' ? null : Number(extraction.value)
  if (linked.value !== 'keep') out.delete_extracted_mail = linked.value === 'inherit' ? null : linked.value === '1'
  if (allDomain.value && (batch.value ? expiryChanged.value : expiry.value !== (box.value.expires_at ? localDate(box.value.expires_at) : ''))) {
    const ms = parseLocalDateTime(expiry.value)
    if (Number.isNaN(ms) && strict) throw new Error('地址过期时间格式无效')
    out.expires_at = ms
  }
  return out
}
async function save() {
  busy.value = true; error.value = ''
  try {
    const body = patch()
    if (batch.value) {
      if (!Object.keys(body).length) { error.value = '没有要修改的项'; return }
      const ids = props.mailboxes.map(b => b.id)
      for (let i = 0; i < ids.length; i += BULK_LIMIT) {
        await api('/api/v1/mailboxes/policy', { method: 'POST', body: JSON.stringify({ ids: ids.slice(i, i + BULK_LIMIT), patch: body }) })
      }
    } else await api(`/api/v1/mailboxes/${box.value.id}`, { method: 'PATCH', body: JSON.stringify(body) })
    emit('update:show', false); emit('updated', 'policy'); notice.success(batch.value ? `已更新 ${props.mailboxes.length} 个邮箱的策略` : '邮箱策略已保存')
  } catch (e) { error.value = e.message } finally { busy.value = false }
}
async function remove() {
  busy.value = true; error.value = ''
  let deleted = 0
  try {
    if (!batch.value) { await api(`/api/v1/mailboxes/${box.value.id}?history=${history.value}`, { method: 'DELETE' }); deleted = 1 }
    else {
      const ids = props.mailboxes.map(b => b.id)
      for (let i = 0; i < ids.length; i += BULK_LIMIT) deleted += (await api('/api/v1/mailboxes/delete', { method: 'POST', body: JSON.stringify({ ids: ids.slice(i, i + BULK_LIMIT), history: history.value }) })).deleted
    }
    const what = batch.value ? `${deleted} 个邮箱` : '邮箱'
    emit('update:show', false); emit('updated', 'delete'); notice.success(history.value === 'keep' ? `${what}已删除，历史邮件保留` : `${what}与本地历史已删除，对象清理将在后台重试`)
  } catch (e) {
    // Over 200 mailboxes go in several requests; earlier ones stay deleted.
    if (deleted) { emit('update:show', false); emit('updated', 'delete'); notice.error(`已删除 ${deleted} 个，其余未删除：${e.message}`) }
    else error.value = e.message
  } finally { busy.value = false }
}
async function clear() {
  busy.value = true; error.value = ''
  try {
    await api(`/api/v1/mailboxes/${box.value.id}/messages?confirm=clear`, { method: 'DELETE' })
    emit('update:show', false); emit('updated', 'clear'); notice.success('历史邮件已清空，对象清理将在后台重试')
  } catch (e) { error.value = e.message } finally { busy.value = false }
}
</script>
<template>
  <AppDialog :show="show" @update:show="value => !busy && emit('update:show', value)" :title="title" size="m" :mask-closable="!busy" :close-on-esc="!busy">
    <p v-if="!batch" class="mailbox-policy-address">{{ label(box) }}</p>
    <div v-else-if="view === 'delete'" class="manifest" role="group" aria-label="将删除的邮箱"><ul><li v-for="b in mailboxes" :key="b.id"><VendorMark :vendor="vendorOfMailbox(b)" :seed="b.address || b.name" :size="22" /><span>{{ label(b) }}</span><b v-if="b.unread">{{ b.unread }} 封未读</b></li></ul></div>
    <details v-else class="policy-targets"><summary>作用于 {{ mailboxes.length }} 个邮箱</summary><ul><li v-for="b in mailboxes" :key="b.id">{{ label(b) }}</li></ul></details>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <form v-if="view === 'policy'" @submit.prevent="save">
      <p v-if="batch" class="notice-line">每一项默认“不修改”，只会保存你改动的项；保存按钮会显示改动数量。</p>
      <label>收件或取件<select v-model="enabled"><option v-if="batch" value="keep">不修改</option><option value="1">启用</option><option value="0">停用</option></select><small>停用后历史邮件仍可查看；当前有效取码接口停止返回。</small></label>
      <template v-if="allDomain"><label>地址过期时间<input v-model="expiry" type="datetime-local" @input="expiryChanged = true" /><small v-if="batch && expiryChanged">{{ expiry ? '将把所选邮箱的过期时间改为所填时间。' : '将把所选邮箱改为不过期。' }}<button type="button" class="link-button" @click="expiry = ''; expiryChanged = false">恢复为不修改</button></small><small v-else>{{ batch ? '不填写则不修改；' : '留空表示地址不过期，' }}按本地时区输入。</small></label><ExpiryPresets @pick="value => { expiry = value; expiryChanged = true }" /></template>
      <template v-if="batch"><label>新邮件有效期<select v-model="ttlMode"><option value="keep">不修改</option><option value="inherit">继承全局（{{ defaults.mail_ttl_seconds || 300 }} 秒）</option><option value="set">指定秒数</option></select></label><label v-if="ttlMode === 'set'">新邮件有效期（秒）<input v-model="ttl" type="number" min="180" max="300" required /><small>180–300 秒。已归档邮件的有效窗口固定。</small></label></template>
      <label v-else>新邮件有效期（秒）<input v-model="ttl" type="number" min="180" max="300" :placeholder="`继承全局：${defaults.mail_ttl_seconds || 300}`" /><small>留空继承全局；180–300 秒。已归档邮件的有效窗口固定。</small></label>
      <label>邮件保留方式<select v-model="mode"><option v-if="batch" value="keep">不修改</option><option value="inherit">继承全局</option><option value="permanent">永久保留</option><option value="days">指定天数</option></select><small>全局：{{ defaults.mail_retention_days == null ? '永久保留' : `${defaults.mail_retention_days} 天` }}。修改后下一次清理按新策略处理历史邮件。</small></label>
      <label v-if="mode === 'days'">邮件保留天数<input v-model="days" type="number" min="1" required /></label>
      <template v-if="batch"><label>提取记录保留时长<select v-model="extMode"><option value="keep">不修改</option><option value="inherit">继承全局（{{ defaults.extraction_retention_seconds || 86400 }} 秒）</option><option value="set">指定秒数</option></select></label><label v-if="extMode === 'set'">提取记录保留时长（秒）<input v-model="extraction" type="number" min="300" required /><small>从首次生成计时，读取与重提取不续期。</small></label></template>
      <label v-else>提取记录保留时长（秒）<input v-model="extraction" type="number" min="300" :placeholder="`继承全局：${defaults.extraction_retention_seconds || 86400}`" /><small>留空继承全局；从首次生成计时，读取与重提取不续期。保留时长不改变验证码有效期。</small></label>
      <label>提取到期时删除整封邮件<select v-model="linked"><option v-if="batch" value="keep">不修改</option><option value="inherit">继承全局</option><option value="0">关闭，保留邮件</option><option value="1">开启，联动删除本地邮件</option></select><small>全局：{{ defaults.delete_extracted_mail ? '开启' : '关闭' }}。开启后也会删除原文与附件。</small></label>
      <div class="form-actions"><button type="button" :disabled="busy" @click="emit('update:show', false)">取消</button><button class="primary" :disabled="busy || (batch && !changes)">{{ busy ? '保存中…' : batch ? (changes ? `保存 ${changes} 项改动` : '尚无改动') : '保存邮箱策略' }}</button></div>
    </form>
    <form v-else-if="view === 'clear'" @submit.prevent="clear">
      <p>删除此邮箱在本地保存的全部邮件、提取记录、原文和附件。邮箱地址和连接保留，之后的新邮件照常接收。</p>
      <p class="error">本地历史删除无法撤销；已删除的邮件再次同步或重新投递也不会恢复。外部邮箱中的上游邮件不受影响。</p>
      <div class="form-actions"><button type="button" :disabled="busy" @click="emit('update:show', false)">取消</button><button class="primary" :disabled="busy">{{ busy ? '清空中…' : '确认清空历史邮件' }}</button></div>
    </form>
    <form v-else @submit.prevent="remove">
      <p>停止{{ batch ? '这些' : '此' }}入口的收件与取码。外部邮箱的上游邮件不会被删除；域名地址会保留停止收件标记。</p>
      <p v-if="batch && unread" class="notice-line">其中还有 {{ unread }} 封未读邮件。</p>
      <fieldset><legend>历史邮件如何处理？</legend><label class="checkbox"><input v-model="history" type="radio" value="keep" />保留历史邮件，稍后可从历史连接查看</label><label class="checkbox"><input v-model="history" type="radio" value="delete" />一并删除本地邮件、提取记录、原文和附件</label></fieldset>
      <p v-if="history === 'delete'" class="error">本地历史删除无法撤销，后台会继续重试对象清理。</p>
      <label v-if="needsArming" class="guard" :class="{ armed }"><input v-model="armed" type="checkbox" role="switch" /><span class="guard-cover" aria-hidden="true" /><span>解除保险：我确认永久删除这 {{ mailboxes.length }} 个邮箱的全部本地邮件</span></label>
      <div class="form-actions"><button type="button" :disabled="busy" @click="emit('update:show', false)">取消</button><button class="primary" :disabled="busy || (needsArming && !armed)">{{ busy ? '删除中…' : batch ? `确认删除 ${mailboxes.length} 个邮箱` : '确认删除此邮箱' }}</button></div>
    </form>
  </AppDialog>
</template>
