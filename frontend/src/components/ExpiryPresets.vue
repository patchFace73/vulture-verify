<script setup>
// Quick values for a datetime-local expiry field: temp addresses mostly live an
// hour, a day or a week. Emits the local "YYYY-MM-DDTHH:mm" string ('' = never).
const emit = defineEmits(['pick'])
const presets = [['1 小时', 3600_000], ['1 天', 86400_000], ['7 天', 7 * 86400_000], ['不过期', 0]]
function local(time) { return new Date(time - new Date(time).getTimezoneOffset() * 60000).toISOString().slice(0, 16) }
function pick(ms) { emit('pick', ms ? local(Date.now() + ms) : '') }
</script>
<template>
  <div class="preset-row" role="group" aria-label="快捷有效期"><button v-for="[name, ms] in presets" :key="name" type="button" @click="pick(ms)">{{ name }}</button></div>
</template>
