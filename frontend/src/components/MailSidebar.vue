<script setup>
import { computed, ref, watch } from 'vue'
import { sourceHealth } from '../utils/source-health'
import VendorMark from './VendorMark.vue'
import { vendorOfMailbox } from '../utils/vendors'
import GlideSlab from './GlideSlab.vue'
import Icon from './Icon.vue'
// Layout (all sources): title → management → address list (with select mode)
// → "显示历史连接". Management acts on the current mailbox, or on the picked
// set while selecting. Picked ids live in MailWorkspace so the desktop column
// and the phone drawer show the same selection.
const props = defineProps({
  source: String,
  mailboxes: { type: /** @type {import('vue').PropType<any[]>} */ (Array), default: () => [] },
  selectedMailbox: String,
  now: { type: Number, default: () => Date.now() },
  loading: Boolean,
  includeHistory: Boolean,
  collapsible: Boolean,
  picking: Boolean,
  picked: { type: /** @type {import('vue').PropType<string[]>} */ (Array), default: () => [] },
  highlighted: { type: /** @type {import('vue').PropType<string[]>} */ (Array), default: () => [] }
})
const emit = defineEmits(['close', 'create', 'import', 'url', 'export', 'history', 'choose', 'policy', 'collapse', 'picking', 'pick', 'pick-set', 'delete'])
const sourceName = computed(() => ({ outlook_graph: 'Outlook Graph', imap: 'IMAP', url: 'URL 邮箱', domain: '域名邮箱' })[props.source])
const mailbox = computed(() => props.mailboxes.find(b => b.id === props.selectedMailbox))
const external = computed(() => props.source !== 'domain')
// Local filter (no request). The selected mailbox always stays visible so the
// current context never disappears behind a query.
const search = ref('')
const label = box => (props.source === 'url' ? box.name : box.address)
const visible = computed(() => {
  const q = search.value.trim().toLowerCase()
  const rows = props.mailboxes.filter(b => !q || b.id === props.selectedMailbox || label(b).toLowerCase().includes(q))
  // Catch-all domain addresses: most recently written-to first, never-used ones last.
  return props.source === 'domain' ? [...rows].sort((a, b) => (b.last_received_at ?? -1) - (a.last_received_at ?? -1) || label(a).localeCompare(label(b))) : rows
})
// Batch actions apply to live mailboxes only; history connections are read-only.
const live = computed(() => props.mailboxes.filter(b => !b.deleted_at))
const targets = computed(() => props.picking ? live.value.filter(b => props.picked.includes(b.id)) : mailbox.value && !mailbox.value.deleted_at ? [mailbox.value] : [])
// “全选” means the rows the search shows (not the current mailbox kept on screen
// beside them): a batch can delete, so nothing hidden may slip in.
const matching = computed(() => { const q = search.value.trim().toLowerCase(); return visible.value.filter(b => !b.deleted_at && (!q || label(b).toLowerCase().includes(q))) })
const allPicked = computed(() => matching.value.length > 0 && matching.value.every(b => props.picked.includes(b.id)))
const pickAll = () => { const ids = matching.value.map(b => b.id); emit('pick-set', allPicked.value ? props.picked.filter(id => !ids.includes(id)) : [...new Set([...props.picked, ...ids])]) }
// Usual reason for a clean-up: addresses that no longer receive anything.
const dead = computed(() => matching.value.filter(b => !b.enabled || (b.expires_at && b.expires_at <= props.now) || sourceHealth(b)?.tone === 'error'))
const count = n => (props.picking ? ` ${n}` : '')
// Every source: one primary action, then the same small toolbar.
const primary = computed(() => ({ domain: ['create', '创建邮箱'], url: ['url', '添加来源'] })[props.source] || ['import', '导入账号'])
// Only problems get a mark; a healthy list stays quiet.
const problem = box => { if (box.deleted_at || !box.enabled) return null; const h = sourceHealth(box); return h && ['error', 'wait', 'warn'].includes(h.tone) ? h : null }
const split = box => { const a = label(box), at = a.lastIndexOf('@'); return props.source !== 'url' && at > 0 ? [a.slice(0, at), a.slice(at)] : [a, ''] }
// Shift extends the selection from the last clicked row.
let anchor = null
watch(() => props.picking, on => { if (!on) anchor = null })
function click(box, event) {
  if (!props.picking) { emit('choose', box.id); return }
  if (box.deleted_at) return
  const rows = visible.value.filter(b => !b.deleted_at).map(b => b.id), from = rows.indexOf(anchor), to = rows.indexOf(box.id)
  if (event.shiftKey && from !== -1) emit('pick-set', [...new Set([...props.picked, ...rows.slice(Math.min(from, to), Math.max(from, to) + 1)])])
  else emit('pick', box.id)
  anchor = box.id
}
function listKey(event) {
  if (event.key !== 'Delete' || !props.picking || !targets.value.length) return
  event.preventDefault(); emit('delete', targets.value)
}
</script>
<template>
    <aside class="mail-sidebar" aria-label="邮箱选择">
      <div class="sidebar-title"><h1>{{ sourceName }}</h1><button class="drawer-close" aria-label="关闭邮箱导航" @click="emit('close')">关闭</button><button v-if="collapsible" class="sidebar-collapse" aria-label="收起邮箱侧栏" title="收起侧栏" @click="emit('collapse')"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10"/></svg></button></div>
      <div class="mailbox-manage" role="group" aria-label="邮箱管理">
        <button class="new-mailbox" @click="emit(primary[0])"><Icon :name="primary[0] === 'create' ? 'plus' : primary[0] === 'url' ? 'plus' : 'upload'" />{{ primary[1] }}</button>
        <div class="tool-row">
          <button v-if="external" class="tool" :disabled="!targets.length" @click="emit('export', targets)"><Icon name="download" />{{ source === 'url' ? '导出来源' : '导出账号' }}<span v-if="picking" class="tool-count">{{ targets.length }}</span></button>
          <button class="tool" :disabled="!targets.length" @click="emit('policy', targets)"><Icon name="sliders" />邮箱策略<span v-if="picking" class="tool-count">{{ targets.length }}</span></button>
        </div>
      </div>
      <div class="list-head"><span class="section-label">全部地址 <span>{{ mailboxes.length }}</span></span><button v-if="live.length" class="tool tool-quiet" :aria-pressed="picking" @click="emit('picking', !picking)"><Icon :name="picking ? 'check' : 'select'" />{{ picking ? '完成' : '选择' }}</button></div>
      <Transition name="slide"><div v-if="picking" class="pick-bar" role="toolbar" aria-label="批量选择">
        <span aria-live="polite">已选 {{ targets.length }} 个</span>
        <button v-if="dead.length && !dead.every(b => picked.includes(b.id))" class="link-button" title="已停用、已过期或授权失效的地址" @click="emit('pick-set', [...new Set([...picked, ...dead.map(b => b.id)])])">选中失效 {{ dead.length }}</button>
        <button class="link-button" @click="pickAll">{{ allPicked ? '取消全选' : '全选' }}</button>
        <button class="tool tool-danger pick-delete" :disabled="!targets.length" @click="emit('delete', targets)"><Icon name="trash" />{{ targets.length ? `删除所选 ${targets.length} 个邮箱` : '删除所选邮箱' }}</button>
      </div></Transition>
      <label v-if="mailboxes.length > 6 || search" class="mailbox-search"><span class="sr-only">搜索地址</span><input v-model="search" type="search" placeholder="搜索地址" /></label>
      <div class="glide-host"><GlideSlab v-if="!picking" selector=".mailbox-item.active" />
      <TransitionGroup tag="div" name="list" appear class="mailbox-list" @keydown="listKey">
        <button v-for="(box, i) in visible" :key="box.id" :style="{ '--i': Math.min(i, 12) }" class="mailbox-item" :data-box-id="box.id" :class="{ active: !picking && box.id === selectedMailbox, picked: picking && picked.includes(box.id), 'has-unread': box.unread, picking, 'just-added': highlighted.includes(box.id) }"
        :aria-pressed="picking ? picked.includes(box.id) : box.id === selectedMailbox" :disabled="picking && Boolean(box.deleted_at)" @click="click(box, $event)">
        <VendorMark v-if="!picking" :vendor="vendorOfMailbox(box)" :seed="box.address || box.name" :size="26" />
        <span v-if="picking" class="pick-box" aria-hidden="true"><Icon v-if="picked.includes(box.id)" name="check" :size="14" /></span>
        <span class="mailbox-label"><span class="mailbox-local">{{ split(box)[0] }}</span><wbr /><span class="mailbox-domain">{{ split(box)[1] }}</span></span>
        <span v-if="problem(box)" class="health-mark" :class="`tone-${problem(box)?.tone}`" :title="problem(box)?.text"><span class="sr-only">{{ problem(box)?.text }}</span></span>
        <span v-if="box.unread" class="unread-count">{{ box.unread > 99 ? '99+' : box.unread }}<span class="sr-only"> 封未读</span></span>
        <small v-if="box.deleted_at">已删除 · 历史</small><small v-else-if="!box.enabled">已停用</small><small v-else-if="box.expires_at && box.expires_at <= now">已过期</small><small v-else-if="box.expires_at && box.expires_at - now <= 86400_000" class="expiry-soon">{{ Math.max(1, Math.ceil((box.expires_at - now) / 3600_000)) }} 小时后过期</small>
      </button>
      </TransitionGroup></div>
      <p v-if="search && visible.length <= 1 && mailboxes.length > 1" class="muted mailbox-search-empty">没有其他匹配的地址</p>
      <label class="checkbox history-toggle"><input :checked="includeHistory" type="checkbox" @change="emit('history', /** @type {HTMLInputElement} */ ($event.target).checked)" />显示历史连接</label>
      <div class="sidebar-foot"><span class="status-dot" />邮件仅保存本地副本</div>
    </aside>
</template>
