import { ref } from 'vue'
import { readStorage, writeStorage } from '../utils/storage'
export const LIST_MIN = 320, LIST_MAX = 480
export function useListLayout() {
  // Desktop layout preferences persist; narrower layouts always use the drawer.
  const listWidth = ref(Math.min(LIST_MAX, Math.max(LIST_MIN, Number(readStorage('vv-list-width')) || 360)))
  const collapsed = ref(readStorage('vv-sidebar') === 'collapsed')
  function setCollapsed(value) {
    collapsed.value = value
    writeStorage('vv-sidebar', value ? 'collapsed' : 'open')
  }
  function setListWidth(value) {
    listWidth.value = Math.min(LIST_MAX, Math.max(LIST_MIN, Math.round(value)))
    writeStorage('vv-list-width', String(listWidth.value))
  }
  function resizeKey(event) {
    const step = event.shiftKey ? 40 : 20
    const next = { ArrowLeft: listWidth.value - step, ArrowRight: listWidth.value + step, Home: LIST_MIN, End: LIST_MAX }[
      event.key
    ]
    if (next === undefined) return
    event.preventDefault()
    setListWidth(next)
  }
  function resizeStart(event) {
    const startX = event.clientX,
      startWidth = listWidth.value,
      handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    const move = e => setListWidth(startWidth + e.clientX - startX)
    const end = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }
  return { listWidth, collapsed, setCollapsed, resizeKey, resizeStart }
}
