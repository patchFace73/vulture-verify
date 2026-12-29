<script setup>
// One stroke icon set (24px grid, 1.75 stroke) for toolbars, so every action
// button shares the same weight and size. Decorative: the button text names it.
defineProps({ name: { type: String, required: true }, size: { type: Number, default: 16 } })
const PATHS = {
  plus: 'M12 5v14M5 12h14',
  upload: 'M12 15V4M7 9l5-5 5 5M5 20h14',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  sliders: 'M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  check: 'm5 12 5 5 9-10',
  refresh: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4',
  select: 'M5 5h5v5H5zM5 14h5v5H5zM14 7h6M14 16h6',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  eraser: 'M4 20h16M7 16 17 6l3 3-9 9H7zM11 8l5 5',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  search: 'M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14ZM20 20l-4-4',
  chevrons: 'm8 9 4-4 4 4M8 15l4 4 4-4',
  chevron: 'm9 6 6 6-6 6',
  x: 'm6 6 12 12M18 6 6 18',
  filter: 'M4 5h16l-6 8v6l-4-2v-4z',
  mail: 'M4 6h16v12H4zM4 7l8 6 8-6',
  sidebar: 'M4 5h16v14H4zM9 5v14',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6Z',
  'eye-off': 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM4 20 20 4',
  play: 'M7 5v14l11-7z',
  pause: 'M8 5v14M16 5v14',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  command: 'M4 6h16M4 12h10M4 18h7M17 15l3 3-3 3',
  undo: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  star: 'm12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9z'
}
</script>
<template>
  <svg class="icon" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true" focusable="false"><path :d="PATHS[name]" /></svg>
</template>
