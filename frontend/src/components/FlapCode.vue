<script setup>
// A code on split-flap cells. The text itself is present from the first frame
// (copy, screen readers and tests read it); only a cover flips away, cell by cell.
defineProps({ value: { type: String, required: true } })
const cover = (char, i) => (/\d/.test(char) ? String((Number(char) + 3 + i * 2) % 10) : '#')
</script>
<template><span class="flap" :key="value" :style="{ '--cells': value.length }"><span v-for="(char, i) in value" :key="i" class="flap-cell" :data-cover="cover(char, i)" :style="{ '--i': i }">{{ char }}</span></span></template>
