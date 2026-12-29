<script setup>
import { useId } from 'vue'
import { NModal } from 'naive-ui'

// Keep Naive UI's focus trap, Escape handling and focus restoration. Supply
// semantic heading markup ourselves: its card preset nests two role=heading
// elements without aria-level. All dialogs share the same bounded scroll area.
defineOptions({ inheritAttrs: false })
// size: s for a question, m for a form, l for a form with a preview.
const props = defineProps({ show: Boolean, title: String, size: { type: String, default: 'm' }, maskClosable: { type: Boolean, default: true }, closeOnEsc: { type: Boolean, default: true } })
const emit = defineEmits(['update:show'])
function requestClose() { if (props.maskClosable || props.closeOnEsc) emit('update:show', false) }
const headingId = useId()
function revealFocus(event) {
  // The focus trap wraps with preventScroll. A field near the top of a long
  // form can otherwise receive keyboard focus while remaining out of view.
  if (event.target instanceof HTMLElement) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
</script>

<template>
  <NModal :show="show" :mask-closable="maskClosable" :close-on-esc="closeOnEsc" :trap-focus="true" :auto-focus="true" @update:show="emit('update:show', $event)">
    <!-- vueuc's focus trap requires a DIV root; role supplies dialog semantics. -->
    <div v-bind="$attrs" class="app-dialog cut" :class="`size-${size}`" role="dialog" aria-modal="true" :aria-labelledby="headingId" tabindex="-1">
      <header class="dialog-heading"><h2 :id="headingId" class="plate">{{ title }}</h2><button type="button" aria-label="关闭弹窗" :disabled="!maskClosable && !closeOnEsc" @click="requestClose"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m6 6 12 12M18 6 6 18" /></svg></button></header>
      <div class="dialog-content" @focusin="revealFocus"><slot /></div>
    </div>
  </NModal>
</template>
