import { computed, onUnmounted, ref } from 'vue'
import { api } from '../api'
// Select mode, bulk read / delete and undo for the open mailbox's messages.
// The server takes at most one list page of ids per request; after “加载更多”
// a selection can be larger, so it is sent page by page.
const BULK_LIMIT = 50, UNDO_MS = 60_000, UNDO_MARGIN_MS = 5_000
const chunks = ids => Array.from({ length: Math.ceil(ids.length / BULK_LIMIT) }, (_, i) => ids.slice(i * BULK_LIMIT, (i + 1) * BULK_LIMIT))

export function useBulkMail({ mails, mailboxId, notice, bumpUnread, closeIfOpen, reload, refreshCounts, focusList, onDeleted, onRestored }) {
  // Bulk selection is a mode, so a plain row click still opens the message.
  /** @type {import('vue').Ref<string | null>} */
  const confirmDelete = ref(null)
  const selecting = ref(false), picked = ref(new Set()), deleting = ref(false), markingRead = ref(false)
  let anchor = null, unmounted = false
  const allPicked = computed(() => mails.value.length > 0 && mails.value.every(m => picked.value.has(m.id)))
  function endSelecting() { selecting.value = false; picked.value = new Set(); anchor = null }
  function toggleSelecting() { const on = !selecting.value; endSelecting(); selecting.value = on }
  // Shift extends from the last clicked row, like a file manager.
  function pick(mail, range = false) {
    const rows = mails.value.map(m => m.id), from = rows.indexOf(anchor), to = rows.indexOf(mail.id), next = new Set(picked.value)
    if (range && from !== -1) for (const id of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(id)
    else if (next.has(mail.id)) next.delete(mail.id)
    else next.add(mail.id)
    anchor = mail.id; picked.value = next
  }
  function pickAll() { picked.value = allPicked.value ? new Set() : new Set(mails.value.map(m => m.id)) }
  // Picks never outlive the page they were made on (switched mailbox, deleted rows).
  function keepPicks(items) {
    picked.value = new Set([...picked.value].filter(id => items.some(m => m.id === id)))
    if (!items.length) selecting.value = false
  }
  async function markPickedRead() {
    if (markingRead.value) return
    const ids = [...picked.value], boxId = mailboxId.value
    if (!ids.length) return
    markingRead.value = true
    const done = []
    try {
      for (const part of chunks(ids)) {
        const result = await api(`/api/v1/mailboxes/${boxId}/messages/read`, { method: 'POST', body: JSON.stringify({ ids: part }) })
        done.push(...part)
        if (mailboxId.value === boxId) {
          const fresh = mails.value.filter(m => part.includes(m.id) && !m.is_read)
          for (const m of fresh) m.is_read = 1
          bumpUnread(-(result.updated ?? fresh.length), boxId)
        } else {
          bumpUnread(-(result.updated ?? 0), boxId)
        }
      }
      if (!unmounted && mailboxId.value === boxId) endSelecting()
      if (!unmounted) notice.success(`已将 ${ids.length} 封标为已读`)
    } catch (e) {
      if (unmounted) return
      // Partial batch failure: remove already-marked IDs from selection and reconcile counts.
      if (done.length && mailboxId.value === boxId) {
        const doneSet = new Set(done)
        picked.value = new Set([...picked.value].filter(id => !doneSet.has(id)))
      }
      if (done.length) void refreshCounts()
      notice.error(done.length ? `已标为已读 ${done.length} 封，其余失败：${e.message}` : e.message)
    } finally {
      markingRead.value = false
    }
  }
  // Deleting hides the mail at once; the server keeps it intact for `undo_ms`
  // (worker/src/mail/cleanup.ts DELETE_GRACE_MS). An undo bar above the list
  // offers to restore within that window. It is a bar, not a toast: a toast
  // would stack with "收到新邮件" / "已复制" in the corner and vanish unnoticed.
  /** @type {import('vue').Ref<{ boxId: string; ids: string[]; count: number; unreadCount: number; busy: boolean } | null>} */
  const undo = ref(null) // { boxId, ids, count, unreadCount, busy }
  let undoTimer
  function clearUndo() { clearTimeout(undoTimer); undo.value = null }
  function offerUndo(boxId, ids, ms, unreadCount = 0) {
    clearTimeout(undoTimer)
    undo.value = { boxId, ids, count: ids.length, unreadCount, busy: false }
    undoTimer = setTimeout(clearUndo, Math.min(ms || UNDO_MS, UNDO_MS) - UNDO_MARGIN_MS)
  }
  async function undoDelete() {
    const pending = undo.value
    if (!pending || pending.busy) return
    clearTimeout(undoTimer)
    undo.value = { ...pending, busy: true }
    let restored = 0
    const restoredChunks = []
    try {
      for (const ids of chunks(pending.ids)) {
        restored += (await api(`/api/v1/mailboxes/${pending.boxId}/messages/restore`, { method: 'POST', body: JSON.stringify({ ids }) })).restored
        restoredChunks.push(...ids)
      }
      if (unmounted) return
      clearUndo()
      if (restored) {
        onRestored?.(restoredChunks)
        if (pending.unreadCount > 0) bumpUnread(pending.unreadCount, pending.boxId)
        notice.success(restored === 1 ? '已恢复这封邮件' : `已恢复 ${restored} 封邮件`)
      } else {
        notice.warning('撤销窗口已过，邮件已被清理')
      }
      if (pending.boxId === mailboxId.value) await reload()
      await refreshCounts()
    } catch (e) {
      if (unmounted) return
      const doneSet = new Set(restoredChunks)
      const remaining = pending.ids.filter(id => !doneSet.has(id))
      if (remaining.length) offerUndo(pending.boxId, remaining, UNDO_MS, 0)
      else clearUndo()
      if (restoredChunks.length) {
        onRestored?.(restoredChunks)
        if (pending.boxId === mailboxId.value) void reload()
        void refreshCounts()
      }
      notice.error(e.message)
    }
  }
  // confirmDelete is 'picked' or one message id.
  async function deleteConfirmed() {
    const target = confirmDelete.value, boxId = mailboxId.value, bulk = target === 'picked', done = []
    const unreadIds = new Set(mails.value.filter(m => !m.is_read).map(m => m.id))
    let undoMs, failure
    deleting.value = true
    try {
      if (bulk) for (const ids of chunks([...picked.value])) {
        const result = await api(`/api/v1/mailboxes/${boxId}/messages/delete`, { method: 'POST', body: JSON.stringify({ ids }) })
        undoMs ??= result.undo_ms; done.push(...ids)
      }
      else { undoMs = (await api(`/api/v1/messages/${target}`, { method: 'DELETE' })).undo_ms; done.push(target) }
    } catch (e) { failure = e }
    try {
      if (unmounted) return
      // A later page may fail after earlier ones went through: say so, and keep those undoable.
      if (failure) notice.error(done.length ? `已删除 ${done.length} 封，其余未删除：${failure.message}` : failure.message)
      if (!done.length) return
      const deletedUnread = done.filter(id => unreadIds.has(id)).length
      if (deletedUnread > 0) bumpUnread(-deletedUnread, boxId)
      onDeleted?.(done)
      closeIfOpen(done)
      if (bulk && mailboxId.value === boxId) {
        if (failure) {
          const doneSet = new Set(done)
          picked.value = new Set([...picked.value].filter(id => !doneSet.has(id)))
        } else {
          endSelecting()
        }
      }
      confirmDelete.value = null
      offerUndo(boxId, done, undoMs, deletedUnread)
      if (mailboxId.value === boxId) await reload()
      await refreshCounts()
      if (!unmounted && mailboxId.value === boxId) await focusList()
    } finally { deleting.value = false }
  }
  onUnmounted(() => { unmounted = true; clearTimeout(undoTimer) })
  return { selecting, picked, allPicked, markingRead, endSelecting, toggleSelecting, pick, pickAll, keepPicks, markPickedRead, undo, clearUndo, undoDelete, confirmDelete, deleting, deleteConfirmed }
}
