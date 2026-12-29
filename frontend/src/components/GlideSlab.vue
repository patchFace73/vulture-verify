<script setup>
import { onMounted, onUnmounted, ref } from 'vue'
// The selection cursor: an ink slab that glides to the selected row, with a red
// one arriving a beat later. Sits inside the positioned container it serves and
// follows `selector` there by itself; the row only inverts its text.
const props = defineProps({ selector: { type: String, required: true } })
/** @type {import('vue').Ref<HTMLElement | null>} */
const root = ref(null)
/** @type {import('vue').Ref<{ top: number; height: number } | null>} */
const box = ref(null)
const settled = ref(false)
let changes, sizes, frame
function measure() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(() => {
    const parent = root.value?.parentElement, target = /** @type {HTMLElement | null} */ (parent?.querySelector(props.selector) ?? null)
    if (!target) { box.value = null; settled.value = false; return }
    let top = 0
    for (let /** @type {Element | null} */ el = target; el && el !== parent; el = /** @type {HTMLElement} */ (el).offsetParent) top += /** @type {HTMLElement} */ (el).offsetTop
    const next = { top, height: target.offsetHeight }
    if (box.value?.top === next.top && box.value?.height === next.height) return
    // The first placement appears in position; only later moves glide.
    settled.value = Boolean(box.value); box.value = next
  })
}
onMounted(() => {
  const parent = root.value?.parentElement
  if (!parent) return
  changes = new MutationObserver(records => {
    if (records.every(record => root.value?.contains(record.target))) return
    measure()
  })
  changes.observe(parent, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-current', 'aria-selected'] })
  sizes = new ResizeObserver(measure); sizes.observe(parent); measure()
})
onUnmounted(() => { cancelAnimationFrame(frame); changes?.disconnect(); sizes?.disconnect() })
</script>
<template>
  <span ref="root" class="glide" :class="{ settled }" aria-hidden="true"><template v-if="box"><i v-for="layer in 2" :key="layer" :style="{ transform: `translateY(${box.top}px)`, height: `${box.height}px` }"><b /></i></template></span>
</template>
