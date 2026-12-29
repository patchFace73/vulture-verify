import { computed, nextTick, onUnmounted, ref } from 'vue'
import { api } from '../api'
import { loadSettings } from '../settings'
import { takeRequestedMailbox } from '../navigation'

// Mailbox list, selection, sidebar batch picks and unread count updates for one source.
export function useMailboxes({ source, onSelectionCleared, onReady, onError }) {
  /** @type {import('vue').Ref<any[]>} */
  const mailboxes = ref([])
  const selectedMailbox = ref('')
  /** @type {import('vue').Ref<string[]>} */
  const domains = ref([])
  const domain = ref('')
  const includeHistory = ref(false)
  const boxPicking = ref(false)
  /** @type {import('vue').Ref<string[]>} */
  const boxPicked = ref([])
  /** @type {import('vue').Ref<string[]>} */
  const highlightedBoxes = ref([])
  let boxSeq = 0, countSeq = 0, boxHighlightTimer
  /** @type {Map<string, number>} */
  const unreadSeqByBox = new Map()

  const mailbox = computed(() => mailboxes.value.find(b => b.id === selectedMailbox.value))

  function setBoxPicking(on) {
    boxPicking.value = on
    boxPicked.value = []
  }
  function pickBox(id) {
    boxPicked.value = boxPicked.value.includes(id) ? boxPicked.value.filter(x => x !== id) : [...boxPicked.value, id]
  }
  function setPickedBoxes(ids) {
    boxPicked.value = ids
  }
  function bumpUnread(delta, boxId = selectedMailbox.value) {
    const box = mailboxes.value.find(b => b.id === boxId)
    if (box) {
      box.unread = Math.max(0, (box.unread ?? 0) + delta)
      unreadSeqByBox.set(boxId, ++countSeq)
    }
  }
  function setUnread(unread, boxId = selectedMailbox.value) {
    const box = mailboxes.value.find(b => b.id === boxId)
    if (box && Number.isFinite(unread)) {
      const next = Math.max(0, unread)
      if (box.unread !== next) box.unread = next
      unreadSeqByBox.set(boxId, ++countSeq)
    }
  }

  async function loadMailboxes() {
    const seq = ++boxSeq
    const myCountSeq = ++countSeq
    try {
      const [boxes, settings] = await Promise.all([
        api(`/api/v1/mailboxes?source=${source()}${includeHistory.value ? '&include_deleted=1' : ''}`),
        loadSettings()
      ])
      if (seq !== boxSeq) return
      const localById = new Map(mailboxes.value.map(b => [b.id, b]))
      mailboxes.value = boxes.items.map(item => {
        const localSeq = unreadSeqByBox.get(item.id) ?? 0
        const local = localById.get(item.id)
        return localSeq > myCountSeq && local ? { ...item, unread: local.unread } : item
      })
      // Drop picks for mailboxes that disappeared (deleted, or history hidden).
      boxPicked.value = boxPicked.value.filter(id => boxes.items.some(b => b.id === id && !b.deleted_at))
      domains.value = settings.domains
      domain.value ||= domains.value[0] || ''
      if (!mailboxes.value.some(b => b.id === selectedMailbox.value)) {
        onSelectionCleared?.()
        const requested = takeRequestedMailbox(source())
        selectedMailbox.value = (mailboxes.value.find(b => b.id === requested) ?? mailboxes.value[0])?.id || ''
      }
      await onReady?.(selectedMailbox.value)
    } catch (e) {
      if (seq === boxSeq) onError?.(e)
    }
  }

  // Merges server counts into the current list rather than replacing it, so a
  // mailbox created or imported while this request was in flight is not lost,
  // and stale responses never roll back a newer optimistic unread update.
  async function refreshMailboxCounts() {
    const seq = boxSeq
    const myCountSeq = ++countSeq
    try {
      const boxes = await api(`/api/v1/mailboxes?source=${source()}${includeHistory.value ? '&include_deleted=1' : ''}`)
      if (seq !== boxSeq) return
      const localById = new Map(mailboxes.value.map(b => [b.id, b]))
      const merged = boxes.items.map(item => {
        const localSeq = unreadSeqByBox.get(item.id) ?? 0
        const local = localById.get(item.id)
        return localSeq > myCountSeq && local ? { ...item, unread: local.unread } : item
      })
      const fresh = new Map(merged.map(b => [b.id, b]))
      const kept = mailboxes.value.filter(b => !fresh.has(b.id) && b.id === selectedMailbox.value)
      mailboxes.value = [...merged, ...kept]
    } catch {
      /* Counts are a hint; keep the old ones. */
    }
  }

  async function openNew(ids) {
    if (!ids?.length) return loadMailboxes()
    onSelectionCleared?.()
    selectedMailbox.value = ids[0]
    highlightedBoxes.value = ids
    clearTimeout(boxHighlightTimer)
    boxHighlightTimer = setTimeout(() => { highlightedBoxes.value = [] }, 4000)
    await loadMailboxes()
    await nextTick()
    document.querySelector(`.mail-sidebar:not(.n-drawer *) [data-box-id="${CSS.escape(ids[0])}"]`)?.scrollIntoView({ block: 'nearest' })
  }

  onUnmounted(() => {
    ++boxSeq
    clearTimeout(boxHighlightTimer)
  })

  return {
    mailboxes, selectedMailbox, mailbox, domains, domain, includeHistory,
    boxPicking, boxPicked, highlightedBoxes,
    setBoxPicking, pickBox, setPickedBoxes, bumpUnread, setUnread,
    loadMailboxes, refreshMailboxCounts, openNew
  }
}
