import { ref, computed, nextTick } from 'vue'
import { readStorage, writeStorage } from './utils/storage'
export const theme = ref(readStorage('vv-theme') ?? 'system')
const media = matchMedia('(prefers-color-scheme: dark)')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const systemDark = ref(media.matches)
export const isDark = computed(() => theme.value === 'dark' || theme.value === 'system' && systemDark.value)
export function applyTheme(value = theme.value) {
  theme.value = value && ['light', 'dark', 'system'].includes(value) ? value : 'system'
  writeStorage('vv-theme', theme.value)
  document.documentElement.dataset.theme = isDark.value ? 'dark' : 'light'
}
// The new theme spreads as a circle from the click point. Reduced motion,
// unsupported browsers or a click mid-transition switch instantly instead.
// `data-theme-transition` marks the animation so tests can wait for it.
let transitioning = false
export function revealTheme(value, x, y) {
  const root = document.documentElement
  if (!document.startViewTransition || reduced.matches || transitioning) { applyTheme(value); return }
  transitioning = true; root.dataset.themeTransition = ''
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
  const transition = document.startViewTransition(async () => { applyTheme(value); await nextTick() })
  transition.ready.then(() => root.animate(
    { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
    { duration: 520, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' }
  )).catch(() => {})
  transition.finished.catch(() => {}).finally(() => { transitioning = false; delete root.dataset.themeTransition })
}
media.addEventListener('change', event => { systemDark.value = event.matches; applyTheme() })
applyTheme()
