<script setup>
import { computed, nextTick, onUnmounted, ref, useId } from 'vue'
import Icon from './Icon.vue'
import VendorMark from './VendorMark.vue'
// A select that looks like the rest of the toolbar: trigger with an up/down
// chevron, animated listbox. Keyboard: Enter/Space/↓ open, ↑↓ Home End move,
// Enter selects, Esc/Tab close (focus returns to the trigger).
// `label` names the control for assistive tech; `heading` styles the trigger as a pane title.
const props = defineProps({
  modelValue: { type: String, default: '' },
  options: { type: /** @type {import('vue').PropType<Array<{ value: string; label: string; hint?: string; seed?: string; vendor?: string | null }>>} */ (Array), required: true },
  label: { type: String, required: true },
  heading: Boolean,
  align: { type: String, default: 'start' }
})
const emit = defineEmits(['update:modelValue'])
const open = ref(false), active = ref(0)
/** @type {import('vue').Ref<HTMLButtonElement | null>} */
const trigger = ref(null)
/** @type {import('vue').Ref<HTMLElement | null>} */
const list = ref(null)
const id = useId()
const current = computed(() => props.options.find(o => o.value === props.modelValue) ?? props.options[0])
function focusActive() { nextTick(() => /** @type {HTMLElement | undefined} */ (list.value?.querySelectorAll('[role=option]')[active.value])?.focus()) }
function show() {
  if (open.value) { focusActive(); return }
  active.value = Math.max(0, props.options.findIndex(o => o.value === props.modelValue))
  open.value = true; focusActive()
  document.addEventListener('pointerdown', outside, true)
}
function hide(refocus = true) {
  open.value = false; document.removeEventListener('pointerdown', outside, true)
  if (refocus) trigger.value?.focus()
}
function outside(event) { if (!trigger.value?.parentElement?.contains(event.target)) hide(false) }
function choose(option) { emit('update:modelValue', option.value); hide() }
function onTrigger(event) {
  if (event.key === 'Escape' && open.value) { event.preventDefault(); event.stopPropagation(); hide(); return }
  if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) { event.preventDefault(); show() }
}
function onList(event) {
  const n = props.options.length
  if (!n) { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); hide() } return }
  const move = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (move) { event.preventDefault(); active.value = (active.value + move + n) % n; focusActive() }
  else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); active.value = event.key === 'Home' ? 0 : n - 1; focusActive() }
  else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(props.options[active.value]) }
  else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); hide() }
  else if (event.key === 'Tab') { if (list.value) list.value.inert = true; trigger.value?.focus(); hide(false) }
}
onUnmounted(() => document.removeEventListener('pointerdown', outside, true))
</script>
<template>
  <div class="select-menu" :class="{ heading, open, 'align-end': align === 'end' }">
    <button ref="trigger" type="button" class="select-trigger" :aria-haspopup="'listbox'" :aria-expanded="open" :aria-controls="`${id}-list`" @click="open ? hide() : show()" @keydown="onTrigger">
      <span class="sr-only">{{ label }}：</span><span class="select-value">{{ current?.label }}</span><Icon name="chevrons" :size="heading ? 16 : 14" />
    </button>
    <Transition name="pop">
      <ul v-if="open" :id="`${id}-list`" ref="list" class="select-list" role="listbox" :aria-label="label" @keydown="onList">
        <li v-for="(option, i) in options" :key="option.value" role="option" :tabindex="i === active ? 0 : -1" :aria-selected="option.value === modelValue" @click="choose(option)" @mouseenter="active = i">
          <VendorMark v-if="option.seed" :vendor="option.vendor ?? undefined" :seed="option.seed" :size="22" /><span>{{ option.label }}</span><small v-if="option.hint">{{ option.hint }}</small><Icon v-if="option.value === modelValue" name="check" :size="14" />
        </li>
      </ul>
    </Transition>
  </div>
</template>
