<script setup>
import { computed } from 'vue'
// A mission patch for anything with a name (mailbox, 2FA issuer): the same
// text always gives the same geometric mark, so a mailbox is recognised by
// shape and colour before its address is read. Decorative; text names it nearby.
const props = defineProps({ seed: { type: String, required: true }, size: { type: Number, default: 28 } })
const INK = '#111214', PAPER = '#faf4e9', RED = '#c9202e', YELLOW = '#f2b434', BLUE = '#2f66a0', ORANGE = '#ea5f26'
// Ground, main figure, accent: only pairings that stay legible at 24 px.
const COLORS = [[PAPER, RED, INK], [RED, PAPER, INK], [INK, YELLOW, RED], [YELLOW, INK, RED], [BLUE, PAPER, ORANGE], [PAPER, BLUE, RED], [INK, ORANGE, PAPER], [YELLOW, BLUE, PAPER], [ORANGE, INK, PAPER], [BLUE, YELLOW, PAPER]]
const FIGURES = [
  'M12 4a8 8 0 1 1 0 16 8 8 0 0 1 0-16Z', 'M2 22 22 2v20Z', 'M2 2h20L2 22Z', 'M24 12A12 12 0 0 1 0 12Z', 'M0 0a24 24 0 0 1 24 24H0Z',
  'M4 0h6v24H4ZM14 0h6v24h-6Z', 'M12 2l10 20H2Z', 'M0 24 14 0h10L10 24Z', 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm0 5a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z', 'M0 9h24v6H0ZM9 0h6v24H9Z'
]
const ACCENTS = ['M0 17h24v3H0Z', 'M16 3h5v5h-5Z', 'M6 15a3 3 0 1 1 0 6 3 3 0 0 1 0-6Z', 'M0 24 24 6v4L6 24Z', 'M3 3h3v18H3Z', 'M24 0v9L15 0Z', 'M12 9.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z', 'M0 4h11v3H0Z']
const mark = computed(() => {
  let h = 2166136261
  for (const c of props.seed.toLowerCase()) h = Math.imul(h ^ (c.codePointAt(0) ?? 0), 16777619)
  h = Math.imul(h ^ (h >>> 15), 2246822507); h = (h ^ (h >>> 13)) >>> 0
  const [ground, figure, accent] = COLORS[h % COLORS.length]
  return { ground, figure, accent, main: FIGURES[(h >>> 5) % FIGURES.length], extra: ACCENTS[(h >>> 11) % ACCENTS.length], turn: ((h >>> 17) % 4) * 90 }
})
</script>
<template>
  <svg class="emblem" :width="size" :height="size" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <rect width="24" height="24" :fill="mark.ground" />
    <g :transform="`rotate(${mark.turn} 12 12)`"><path :d="mark.main" :fill="mark.figure" fill-rule="evenodd" /><path :d="mark.extra" :fill="mark.accent" /></g>
  </svg>
</template>
