<script setup>
import { isDark, revealTheme } from '../theme'
// Light on the left (sun), dark on the right (moon), after the reference pill
// switch: knob and track always contrast. Before any choice it shows the system
// appearance; a click stores an explicit choice that is then kept.
// The moon is a disc of r 8.5 centred on (12,12), with a bite cut at the upper
// right. Its outer arc is concentric with the round knob, so the crescent reads
// as centred; centring its bounding box or centroid instead makes it look off.
defineProps({ label: { type: String, default: '' } })
function toggle(event) {
  // Keyboard activation has no pointer position: spread from the switch itself.
  const box = event.currentTarget.getBoundingClientRect()
  const pointer = event.detail > 0 && (event.clientX || event.clientY)
  revealTheme(isDark.value ? 'light' : 'dark', pointer ? event.clientX : box.left + box.width / 2, pointer ? event.clientY : box.top + box.height / 2)
}
</script>
<template>
  <div class="theme-switch">
    <span v-if="label" class="theme-switch-label" aria-hidden="true">{{ label }}</span>
    <button type="button" role="switch" class="theme-switch-track" :aria-checked="isDark" aria-label="深色模式" :title="isDark ? '切换到浅色' : '切换到深色'" @click="toggle">
      <span class="theme-switch-knob" aria-hidden="true">
        <svg class="theme-icon sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></svg>
        <svg class="theme-icon moon" viewBox="0 0 24 24" fill="currentColor"><path d="M20.48 12.53A8.5 8.5 0 1 1 11.47 3.52A6.6 6.6 0 0 0 20.48 12.53Z" /></svg>
      </span>
    </button>
  </div>
</template>
