<script setup>
import HatchScene from './HatchScene.vue'
// Title block of the full-width pages (2FA, rules, API, settings): a very large
// title, and the hatch turning into line with the page number in its hub.
defineProps({ number: { type: String, required: true }, eyebrow: { type: String, required: true }, title: { type: String, required: true } })
</script>
<template>
  <header class="masthead">
    <div class="masthead-copy"><p class="eyebrow plate">{{ eyebrow }}</p><h1>{{ title }}</h1><div v-if="$slots.default" class="masthead-note"><slot /></div></div>
    <HatchScene class="masthead-figure" variant="masthead"><b class="hub-number">{{ number }}</b></HatchScene>
    <div v-if="$slots.actions" class="form-actions masthead-actions"><slot name="actions" /></div>
  </header>
</template>
