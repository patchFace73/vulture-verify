<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { blockRemoteContent } from '../utils/remote-content-policy'
import { clock, countdown, folderName, fullDate, secondsLeft, windowLeft } from '../utils/format'
import { useSecretScope } from '../composables/useSecretScope'
import FlapCode from './FlapCode.vue'
import Icon from './Icon.vue'
import VendorMark from './VendorMark.vue'
import { senderAddress, vendorOfSender } from '../utils/vendors'
// The reading pane: metadata, the current code, extraction details, body and
// attachments. State and requests stay in MailWorkspace; the slot fills the
// pane while no message is open.
const notice = useMessage()
const props = defineProps({ mail: { type: Object, default: null }, mailbox: { type: Object, default: null }, source: String, now: { type: Number, default: () => Date.now() }, reading: Boolean, valid: Boolean, copied: Boolean, copying: Boolean, remoteAllowed: Boolean, actionBusy: { type: Object, default: null } })
const emit = defineEmits(['back', 'unread', 'delete', 'copy', 'rule', 'reextract', 'fetch-original', 'ask-remote', 'block-remote', 'raw-fetched'])
const htmlMode = defineModel('htmlMode', { type: Boolean })
const URGENT_SECONDS = 60
const downloading = ref(false)
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_INLINE_TOTAL_BYTES = 10 * 1024 * 1024
const INLINE_IMAGE_MIME = /^image\/(?:png|jpe?g|gif|webp|avif)$/i
/** @type {import('vue').Ref<Record<string, string>>} */
const cidUrls = ref({})
const cidLoading = ref(false)
const wakeTick = ref(0)
let cidSeq = 0
/** @type {AbortController | null} */
let cidAbort = null
/** @type {ReturnType<typeof setTimeout> | undefined} */
let cidPaintTimer
// Separate scopes so switching messages or reloading inline cid: images never
// revokes an in-flight .eml/attachment download Blob URL; vv-clear-secrets clears both.
const cidScope = useSecretScope(() => { cidSeq++; clearTimeout(cidPaintTimer); cidAbort?.abort(); cidAbort = null; cidLoading.value = false; cidUrls.value = {} })
const downloadScope = useSecretScope()
const onStandbyWake = () => { wakeTick.value++ }
onMounted(() => window.addEventListener('vv-standby-wake', onStandbyWake))
onUnmounted(() => { clearTimeout(cidPaintTimer); cidAbort?.abort(); cidAbort = null; window.removeEventListener('vv-standby-wake', onStandbyWake) })
const vendor = computed(() => vendorOfSender(props.mail?.sender, props.mail?.subject)), seed = computed(() => senderAddress(props.mail?.sender).split('@')[1] || props.mail?.sender || '')
const remaining = computed(() => (props.mail?.expires_at ? secondsLeft(props.mail.expires_at, props.now) : 0))
const normalizeCid = value => String(value || '').trim().replace(/^<|>$/g, '').toLowerCase()
const cleanMime = value => String(value || '').split(';')[0].trim().toLowerCase()
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error || new Error('read_failed'))
    reader.readAsDataURL(blob)
  })
}
// Convert inline raster image attachments referenced by cid: into data: URLs:
// sandboxed srcdoc iframes without allow-same-origin have an opaque origin and
// real browsers block them from loading parent-origin blob: URLs.
watch(
  () => [props.mail?.id, props.mail?.attachments, htmlMode.value, wakeTick.value],
  async () => {
    const seq = ++cidSeq
    clearTimeout(cidPaintTimer)
    cidAbort?.abort()
    cidAbort = null
    cidScope.revokeAll()
    cidUrls.value = {}
    cidLoading.value = false
    const mail = props.mail
    if (!mail?.html || !htmlMode.value || !Array.isArray(mail.attachments)) return
    let totalBytes = 0
    const seenCids = new Set()
    const inlineImages = []
    for (const att of mail.attachments) {
      const cid = normalizeCid(att.content_id)
      const mime = cleanMime(att.mime_type)
      if (!cid || seenCids.has(cid) || !INLINE_IMAGE_MIME.test(mime)) continue
      const sz = Number(att.size || 0)
      if (!Number.isFinite(sz) || sz <= 0 || sz > MAX_INLINE_IMAGE_BYTES) continue
      if (totalBytes + sz > MAX_INLINE_TOTAL_BYTES) continue
      seenCids.add(cid)
      totalBytes += sz
      inlineImages.push({ att, cid, mime })
    }
    if (!inlineImages.length) return
    const controller = new AbortController()
    cidAbort = controller
    cidLoading.value = true
    // Briefly defer the first srcdoc mount so fast inline cid: images do not
    // recreate the iframe document and wipe selection/scroll.
    cidPaintTimer = setTimeout(() => { if (seq === cidSeq) cidLoading.value = false }, 120)
    /** @type {Record<string, string>} */
    const map = {}
    const epoch = cidScope.epoch()
    await Promise.all(inlineImages.map(async ({ att, cid, mime }) => {
      try {
        const res = await fetch(`/api/v1/messages/${encodeURIComponent(mail.id)}/attachments/${encodeURIComponent(att.id)}`, { credentials: 'same-origin', signal: controller.signal })
        if (!res.ok) {
          if (res.status === 401 && seq === cidSeq && cidScope.isCurrent(epoch)) {
            const data = await res.json().catch(() => null)
            if (data?.error?.code === 'unauthorized') {
              window.dispatchEvent(new CustomEvent('vv-session-expired', { detail: new Error(data?.error?.message || '登录已失效') }))
            }
          }
          return
        }
        if (seq !== cidSeq || !cidScope.isCurrent(epoch)) return
        const rawBlob = await res.blob()
        if (seq !== cidSeq || !cidScope.isCurrent(epoch) || rawBlob.size > MAX_INLINE_IMAGE_BYTES) return
        const dataUrl = await blobToDataUrl(new Blob([rawBlob], { type: mime }))
        if (seq !== cidSeq || !cidScope.isCurrent(epoch)) return
        if (/^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]+$/i.test(dataUrl)) {
          map[cid] = dataUrl
        }
      } catch { /* Leave unresolved cid: falling back to the transparent pixel. */ }
    }))
    clearTimeout(cidPaintTimer)
    if (cidAbort === controller) cidAbort = null
    if (seq === cidSeq && cidScope.isCurrent(epoch)) {
      cidUrls.value = map
      cidLoading.value = false
    }
  },
  { immediate: true }
)
const cleanedHtml = computed(() =>
  props.mail?.html ? blockRemoteContent(props.mail.html, { allowRemote: props.remoteAllowed, preserveDirection: true, cidMap: cidUrls.value }) : { html: '', blocked: 0, actionableBlocked: 0, direction: '' }
)
const safeHtml = computed(() => {
  if (!props.mail?.html) return ''
  // Even when remote images are explicitly allowed for this message, keep
  // style-src inline-only and font-src none to block zero-JS CSS/font exfiltration.
  const policy = props.remoteAllowed
    ? "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src 'none'; form-action 'none'; base-uri 'none'"
    : "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; form-action 'none'; base-uri 'none'"
  const dirAttr = cleanedHtml.value.direction ? ` dir="${cleanedHtml.value.direction}"` : ''
  return `<!doctype html><html${dirAttr}><head><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><style>body{font:15px/1.6 system-ui,sans-serif;padding:16px;color:#171717;background:#fff;overflow-wrap:anywhere}img{max-width:100%}pre{white-space:pre-wrap}</style></head><body>${cleanedHtml.value.html}</body></html>`
})
function candidates(extraction) {
  try {
    return JSON.parse(extraction?.candidates || '[]')
  } catch {
    return []
  }
}
const readerContext = computed(() => {
  const m = props.mail
  if (!m) return ''
  return `${m.parse_status === 'failed' ? '解析失败 · ' : ''}${(props.source === 'url' ? props.mailbox?.name : props.mailbox?.address) || ''}${m.mailbox_folder ? ` · ${folderName(m.mailbox_folder)}` : ''}`
})
function filenameFromDisposition(header, fallback) {
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header || '')
  if (utf8) { try { return decodeURIComponent(utf8[1]) } catch { /* ignore */ } }
  const plain = /filename="([^"]+)"/i.exec(header || '')
  return plain?.[1] || fallback
}
async function downloadAsset(url, fallbackName, { isRaw = false } = {}) {
  if (downloading.value) return
  const epoch = downloadScope.epoch()
  const wasUnmaterialized = isRaw && Boolean(props.mail?.can_fetch_raw)
  const messageId = props.mail?.id
  downloading.value = true
  try {
    const response = await fetch(url, { credentials: 'same-origin' })
    if (!downloadScope.isCurrent(epoch)) return
    if (!response.ok) {
      const data = await response.json().catch(() => null)
      const code = data?.error?.code
      if (response.status === 401 && code === 'unauthorized') {
        window.dispatchEvent(new CustomEvent('vv-session-expired', { detail: new Error(data?.error?.message || '登录已失效') }))
        return
      }
      notice.error(data?.error?.message || '无法下载，请稍后重试')
      return
    }
    const blob = await response.blob()
    if (!downloadScope.isCurrent(epoch)) return
    downloadScope.downloadBlob(blob, filenameFromDisposition(response.headers.get('Content-Disposition'), fallbackName))
    if (wasUnmaterialized && props.mail?.id === messageId) emit('raw-fetched', messageId)
  } catch {
    if (downloadScope.isCurrent(epoch)) notice.error('下载失败')
  } finally {
    downloading.value = false
  }
}
</script>
<template>
  <section class="reader" aria-label="邮件内容" :aria-busy="reading">
    <template v-if="mail">
      <div class="reader-toolbar">
        <button class="mobile-back" @click="emit('back')">返回列表</button>
        <span class="reader-context">{{ readerContext }}</span>
        <div class="tool-row reader-tools">
          <a v-if="mail.has_raw || mail.can_fetch_raw" class="tool tool-quiet" :aria-disabled="downloading || undefined" :href="`/api/v1/messages/${encodeURIComponent(mail.id)}/raw`" download @click.prevent="downloadAsset(`/api/v1/messages/${encodeURIComponent(mail.id)}/raw`, 'message.eml', { isRaw: true })"><Icon name="download" />下载原文</a>
          <button class="tool reader-action" :disabled="reading || actionBusy?.unread" @click="emit('unread')"><Icon name="mail" />标为未读</button>
          <button class="tool tool-danger reader-action" :disabled="reading" @click="emit('delete')"><Icon name="trash" />删除邮件</button>
        </div>
      </div>
      <article :key="mail.id" class="reader-content fade-in">
        <header class="reader-title"><VendorMark :vendor="vendor" :seed="seed" :size="64" /><h1>{{ mail.subject || '无主题' }}</h1></header>
        <dl class="reader-meta">
          <div><dt>发件人</dt><dd>{{ mail.sender || '未知发件人' }}</dd></div>
          <div v-if="source !== 'url' && mailbox?.address"><dt>收件</dt><dd>{{ mailbox.address }}</dd></div>
          <div><dt>收件时间</dt><dd><time :datetime="mail.received_at == null ? undefined : new Date(mail.received_at).toISOString()">{{ fullDate(mail.received_at) }}</time></dd></div>
        </dl>
        <!-- Same language as the list's code chip: red side bar, countdown bar along the bottom, green "已复制". -->
        <div v-if="valid" class="verification" :class="{ done: copied, urgent: remaining <= URGENT_SECONDS }">
          <div class="verification-head">
            <span class="eyebrow">当前有效{{ mail.extraction.type === 'link' ? '验证链接' : '验证码' }}</span>
            <span class="verification-expiry"><span class="countdown" aria-hidden="true">{{ countdown(remaining) }}</span><span class="sr-only">剩余 {{ remaining }} 秒</span> 后过期 · {{ clock(mail.expires_at) }}</span>
          </div>
          <div class="verification-code" :class="{ link: mail.extraction.link }"><FlapCode v-if="mail.extraction.code" :value="mail.extraction.code" /><template v-else>{{ mail.extraction.link }}</template></div>
          <span class="code-chip-bar" aria-hidden="true"><span :style="{ width: `${windowLeft(mail, now) * 100}%` }" /></span>
          <button class="tool" :class="copied ? 'done' : 'primary'" :disabled="copying || reading" @click="emit('copy')"><Icon :name="copied ? 'check' : 'copy'" :size="20" />{{ copied ? '已复制' : '复制' }}</button>
        </div>
        <p v-else-if="mail.received_at === null" class="info-state">收件时间未知，仅供查看，不作为当前有效验证码。</p>
        <p v-else-if="mail.extraction?.status === 'ambiguous'" class="info-state no-code">识别到多个候选，无法确定唯一验证码。<button class="link-button" @click="emit('rule')">用这封邮件写规则</button></p>
        <p v-else-if="mail.extraction && !mail.extraction.code && !mail.extraction.link" class="info-state no-code">未识别到验证码或验证链接。如果这封邮件里有，<button class="link-button" @click="emit('rule')">用这封邮件写规则</button></p>
        <details v-else-if="mail.extraction?.code || mail.extraction?.link" class="historical">
          <summary>历史提取结果 · 已过期</summary>
          <code>{{ mail.extraction.code || mail.extraction.link }}</code>
        </details>
        <details v-if="mail.extraction" class="extraction-details">
          <summary>提取规则与候选</summary>
          <p class="muted">规则评分用于比较候选，不代表统计正确概率。</p>
          <ul>
            <li v-for="(candidate, i) in candidates(mail.extraction)" :key="i"><code>{{ candidate.value }}</code><small>{{ candidate.reason }}</small></li>
          </ul>
          <button :disabled="reading || actionBusy?.reextract" @click="emit('reextract')">按当前规则重新提取</button>
        </details>
        <div v-if="mail.html" class="body-switch">
          <button :aria-pressed="htmlMode" :disabled="reading" @click="htmlMode = true">原始排版</button>
          <button :aria-pressed="!htmlMode" :disabled="reading" @click="htmlMode = false">纯文本</button>
          <span v-if="htmlMode" class="muted">独立浅色正文<template v-if="remoteAllowed"> · 已允许本封邮件的 HTTPS 外部图片</template><template v-else-if="cleanedHtml.actionableBlocked"> · 已阻止 {{ cleanedHtml.actionableBlocked }} 项外部资源</template></span>
        </div>
        <div v-if="htmlMode && (remoteAllowed || cleanedHtml.actionableBlocked)" class="remote-content-actions">
          <button v-if="!remoteAllowed" :disabled="reading" @click="emit('ask-remote')">加载外部资源…</button>
          <button v-else @click="emit('block-remote')">再次阻止外部资源</button>
        </div>
        <iframe v-if="htmlMode && !cidLoading" title="隔离的邮件正文" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" :srcdoc="safeHtml" class="html-mail" />
        <p v-else-if="htmlMode && cidLoading" class="muted" role="status">正在加载邮件正文…</p>
        <pre v-else class="plain-mail">{{ mail.text || '此邮件没有纯文本正文。' }}</pre>
        <button v-if="mail.can_fetch_raw" :disabled="reading || actionBusy?.materialize || downloading" @click="emit('fetch-original')">下载并保存原文与附件</button>
        <p v-if="mail.mime_status === 'parse_failed'" class="info-state">原始 MIME 已保存，但附件解析失败；可下载原文排查。</p>
        <p v-if="mail.attachments_truncated" class="info-state">附件数量超过 64 个，仅显示前 64 个；可下载原文查看完整邮件。</p>
        <section v-if="mail.attachments.length" class="attachments">
          <h2>附件</h2>
          <a v-for="att in mail.attachments" :key="att.id" :aria-disabled="downloading || undefined" :href="`/api/v1/messages/${encodeURIComponent(mail.id)}/attachments/${encodeURIComponent(att.id)}`" download @click.prevent="downloadAsset(`/api/v1/messages/${encodeURIComponent(mail.id)}/attachments/${encodeURIComponent(att.id)}`, att.filename)">{{ att.filename }} <span class="muted">{{ Math.ceil(att.size / 1024) }} KB</span></a>
        </section>
      </article>
    </template>
    <div v-else class="reader-empty">
      <slot />
      <div class="reader-empty-text">
        <h2>未选择邮件</h2>
        <div><p>从列表选择一封邮件，查看正文和当前有效的验证信息。</p><small>验证码从邮件收到时开始计算有效期，过期后仍可查看正文。画面中的色带完整，表示没有未读邮件。</small></div>
        <p class="keyboard-hint" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd> 切换邮件</span><span><kbd>Enter</kbd> 打开</span><span><kbd>c</kbd> 复制验证码</span><span><kbd>Ctrl K</kbd> 查找</span></p>
      </div>
    </div>
  </section>
</template>
