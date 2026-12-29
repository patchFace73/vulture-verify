import { ref } from 'vue'
import { readStorage, writeStorage } from './utils/storage'
// How this browser shows the interface. Kept in localStorage like the theme:
// it belongs to the device, holds nothing private, and has to work on the login page.
/**
 * @param {string} key
 * @param {string[]} allowed
 * @param {(next: string) => void} [onChange]
 * @returns {[import('vue').Ref<string>, (next: string) => void]}
 */
function stored(key, allowed, onChange) {
  const saved = readStorage(key)
  const value = ref(saved && allowed.includes(saved) ? saved : allowed[0])
  return [value, next => {
    if (!allowed.includes(next)) return
    value.value = next; onChange?.(next)
    writeStorage(key, next)
  }]
}
// The stripes that cross the screen when the page changes.
export const [pageWipe, setPageWipe] = stored('vv-wipe', ['on', 'off'])
// The hatch opening after a login.
export const [gateOpening, setGateOpening] = stored('vv-gate', ['on', 'off'])
// Title plates. tilt: plate and text lean; text: the text stands straight on a
// slanted plate; upright: everything square. public/theme-init.js applies it
// before the first paint, styles/tokens.css says what each one means.
export const TITLE_STYLES = ['tilt', 'text', 'upright']
export const [titleStyle, setTitleStyle] = stored('vv-titles', TITLE_STYLES, applyTitleStyle)
export function applyTitleStyle(value = titleStyle.value) { document.documentElement.dataset.titles = value }
applyTitleStyle()
