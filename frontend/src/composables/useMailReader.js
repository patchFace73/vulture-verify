import { nextTick, onUnmounted, reactive, ref } from 'vue'
import { api } from '../api'

// Selected message detail, optimistic read state, and independent action locks
// so double-clicking markUnread / reextract / fetchOriginal never fires duplicates.
export function useMailReader({ selectedMailbox, mailbox, mails, getNow, listRef, readerRef, notice, bumpUnread, syncServerTime, syncTimer }) {
  /** @type {import('vue').Ref<any>} */
  const selected = ref(null)
  const reading = ref(false)
  const pendingReads = ref(0)
  const lastReadId = ref('')
  const htmlMode = ref(false)
  const remoteAllowed = ref(false)
  const showRemoteConfirm = ref(false)
  const copying = ref(false)
  const actionBusy = reactive({ unread: false, reextract: false, materialize: false })
  let detailRequest, requestId = 0

  function closeReader() {
    ++requestId
    detailRequest?.abort()
    detailRequest = undefined
    reading.value = false
    remoteAllowed.value = false
    showRemoteConfirm.value = false
    selected.value = null
  }

  async function read(mail, force = false) {
    if (reading.value && lastReadId.value === mail.id) return
    if (!force && selected.value?.id === mail.id && !reading.value) return
    lastReadId.value = mail.id
    detailRequest?.abort()
    const controller = new AbortController()
    detailRequest = controller
    const id = ++requestId, boxId = selectedMailbox.value
    reading.value = true
    remoteAllowed.value = false
    showRemoteConfirm.value = false
    try {
      const result = await api(`/api/v1/messages/${mail.id}`, { signal: controller.signal })
      if (id !== requestId) return
      remoteAllowed.value = false
      showRemoteConfirm.value = false
      selected.value = result
      syncServerTime(result.server_time)
      htmlMode.value = Boolean(result.html)
      syncTimer()
      if (selected.value?.id === mail.id && Array.isArray(result.attachments)) {
        const currentRow = mails.value.find(m => m.id === mail.id)
        if (currentRow) currentRow.attachments = result.attachments.length
      }
      // Flag read before sending PATCH without abort signal so navigating away
      // never cancels an in-flight read-state update.
      if (!mail.is_read) {
        const row = mails.value.find(m => m.id === mail.id)
        if (row) row.is_read = 1
        mail.is_read = 1
        bumpUnread(-1, boxId)
        if (selected.value?.id === mail.id) selected.value.is_read = 1
        pendingReads.value++
        api(`/api/v1/messages/${mail.id}`, { method: 'PATCH', body: JSON.stringify({ is_read: true }) }).catch(e => {
          if (e.status === 404) {
            mails.value = mails.value.filter(m => m.id !== mail.id)
            if (selected.value?.id === mail.id) closeReader()
            return
          }
          const liveRow = mails.value.find(m => m.id === mail.id)
          if (liveRow) liveRow.is_read = 0
          mail.is_read = 0
          bumpUnread(1, boxId)
          notice.error(e.message)
        }).finally(() => { pendingReads.value-- })
      }
    } catch (e) {
      if (e.name !== 'AbortError') notice.error(e.message)
    } finally {
      if (detailRequest === controller) detailRequest = undefined
      if (id === requestId) {
        reading.value = false
        await nextTick()
        if (selected.value && matchMedia('(max-width: 767px)').matches)
          readerRef.value?.$el.querySelector('.mobile-back')?.focus({ preventScroll: true })
      }
    }
  }

  async function markUnread() {
    if (actionBusy.unread || !selected.value) return
    const message = selected.value, boxId = selectedMailbox.value
    actionBusy.unread = true
    try {
      await api(`/api/v1/messages/${message.id}`, { method: 'PATCH', body: JSON.stringify({ is_read: false }) })
      const row = mails.value.find(m => m.id === message.id)
      if (row) row.is_read = 0
      bumpUnread(1, boxId)
      if (selected.value?.id === message.id) closeReader()
      syncTimer()
      notice.success('已标为未读')
    } catch (e) {
      notice.error(e.message)
    } finally {
      actionBusy.unread = false
    }
  }

  async function reextract() {
    if (actionBusy.reextract || !selected.value) return
    const id = selected.value.id
    actionBusy.reextract = true
    try {
      const result = await api(`/api/v1/messages/${id}/reextract`, { method: 'POST' })
      if (selected.value?.id === id)
        selected.value.extraction = { ...result, candidates: JSON.stringify(result.candidates) }
      const row = mails.value.find(m => m.id === id)
      if (row) {
        const currentNow = getNow()
        const fresh = Boolean(
          mailbox.value?.enabled &&
          !mailbox.value?.deleted_at &&
          result.status === 'ok' &&
          row.received_at !== null &&
          row.received_at <= currentNow &&
          row.expires_at > currentNow
        )
        row.has_valid_code = fresh ? 1 : 0
        row.valid_code = fresh ? result.code : null
        row.valid_link = fresh ? result.link : null
        row.valid_type = fresh ? result.type : null
      }
      syncTimer()
      notice.success('已重新提取；收件时间与有效期保持不变')
    } catch (e) {
      notice.error(e.message)
    } finally {
      actionBusy.reextract = false
    }
  }

  async function fetchOriginal() {
    if (actionBusy.materialize || !selected.value) return
    const message = selected.value
    actionBusy.materialize = true
    try {
      await api(`/api/v1/messages/${message.id}/materialize`, { method: 'POST' })
      if (selected.value?.id === message.id) {
        await read(message, true)
        notice.success('原文与附件已保存')
      }
    } catch (e) {
      notice.error(e.message)
    } finally {
      actionBusy.materialize = false
    }
  }

  async function back() {
    closeReader()
    syncTimer()
    await nextTick()
    const row = [...(listRef.value?.querySelectorAll('.mail-row') || [])].find(el => el.dataset.mailId === lastReadId.value)
    ;(row || listRef.value)?.focus({ preventScroll: true })
  }

  onUnmounted(() => { ++requestId; detailRequest?.abort() })

  return {
    selected, reading, pendingReads, lastReadId, htmlMode, remoteAllowed, showRemoteConfirm, copying, actionBusy,
    closeReader, read, markUnread, reextract, fetchOriginal, back
  }
}
