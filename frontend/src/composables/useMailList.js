import { onUnmounted, ref } from 'vue'
import { api } from '../api'

// Message list loading with sequence + AbortController race protection so fast
// subject search, folder switching, load-more and background polls never clobber
// each other.
export function useMailList({ selectedMailbox, syncServerTime, onLoaded, onAfterLoad }) {
  /** @type {import('vue').Ref<any[]>} */
  const mails = ref([])
  const loading = ref(true)
  const error = ref('')
  const query = ref('')
  const folder = ref('')
  const nextCursor = ref(null)
  const searchPending = ref(false)
  let listSeq = 0, listController = null, searchTimer

  function cancelList() {
    ++listSeq
    listController?.abort()
    listController = null
    loading.value = false
    clearTimeout(searchTimer)
    searchPending.value = false
  }

  async function loadMails(append = false, { silent = false } = {}) {
    clearTimeout(searchTimer)
    searchPending.value = false
    const box = selectedMailbox.value
    if (!box) {
      loading.value = false
      onAfterLoad?.()
      return true
    }
    const seq = ++listSeq
    listController?.abort()
    const controller = new AbortController()
    listController = controller
    let ok = false
    if (!silent) {
      loading.value = true
      error.value = ''
    }
    try {
      const params = new URLSearchParams({ subject: query.value, ...(folder.value ? { folder: folder.value } : {}) })
      if (append && nextCursor.value) params.set('cursor', nextCursor.value)
      const result = await api(`/api/v1/mailboxes/${box}/messages?${params}`, { signal: controller.signal })
      if (seq !== listSeq || box !== selectedMailbox.value) return false
      mails.value = append ? [...mails.value, ...result.items] : result.items
      nextCursor.value = result.next_cursor
      syncServerTime?.(result.server_time)
      if (!append) onLoaded?.(result.items)
      ok = true
    } catch (e) {
      if (e.name !== 'AbortError' && seq === listSeq && !silent) error.value = e.message
    } finally {
      if (listController === controller) listController = null
      // Always clear loading for the latest sequence even when a silent poll
      // superseded an earlier non-silent request.
      if (seq === listSeq) loading.value = false
      onAfterLoad?.()
    }
    return ok
  }

  function searchSoon() {
    clearTimeout(searchTimer)
    searchPending.value = true
    searchTimer = setTimeout(() => { searchPending.value = false; void loadMails() }, 300)
  }

  onUnmounted(cancelList)

  return { mails, loading, error, query, folder, nextCursor, searchPending, loadMails, searchSoon, cancelList }
}
