<script>
// Hoisted to module scope so import.meta.glob's 100+ vendor URLs are indexed
// once per page load rather than rebuilt on every VendorMark mount.
/** @type {Record<string, string>} */
const ICONS = Object.fromEntries(
  Object.entries(import.meta.glob('../assets/vendors/*.svg', { eager: true, query: '?url&no-inline', import: 'default' }))
    .map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1, -4), String(url)])
)
</script>
<script setup>
import { computed, ref, watch } from 'vue'
import { VENDORS } from '../utils/vendors'
import Emblem from './Emblem.vue'
// A known service's own icon, otherwise the generated emblem for `seed`. Same
// square either way, so lists stay aligned. Decorative: the name is beside it.
const props = defineProps({ vendor: { type: /** @type {import('vue').PropType<string | null>} */ (String), default: null }, seed: { type: String, default: '' }, size: { type: Number, default: 28 } })
const failed = ref(false), url = computed(() => (failed.value || !props.vendor ? null : ICONS[props.vendor]))
watch(() => props.vendor, () => { failed.value = false })
</script>
<template>
  <img v-if="url" class="emblem vendor" :src="url" :width="size" :height="size" alt="" aria-hidden="true" :title="vendor ? VENDORS[vendor]?.name : undefined" :data-vendor="vendor" draggable="false" @error="failed = true" />
  <Emblem v-else :seed="seed || '?'" :size="size" />
</template>
