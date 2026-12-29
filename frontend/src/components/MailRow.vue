<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'
import VendorMark from './VendorMark.vue'
import { senderAddress, vendorOfSender } from '../utils/vendors'
import { countdown, fullDate, rowCode, secondsLeft, senderName, shortDate, windowLeft } from '../utils/format'
// One message in the list. The code ticket is a sibling of the open button
// (buttons cannot nest) and copies without opening the mail.
const props = defineProps({ mail: { type: Object, required: true }, now: { type: Number, default: () => Date.now() }, open: Boolean, selecting: Boolean, picked: Boolean, copied: Boolean })
const emit = defineEmits(['open', 'pick', 'copy'])
const vendor = computed(() => vendorOfSender(props.mail.sender, props.mail.subject)), seed = computed(() => senderAddress(props.mail.sender).split('@')[1] || props.mail.sender || '')
const hasCode = computed(() => rowCode(props.mail, props.now)), active = computed(() => (props.selecting ? props.picked : props.open))
</script>
<template>
  <div class="mail-item" :class="{ 'has-code': hasCode && !selecting }">
    <button :data-mail-id="mail.id" class="mail-row" :class="{ selected: active, unread: !mail.is_read, picking: selecting }" :aria-pressed="active" @click="selecting ? emit('pick', $event.shiftKey) : emit('open')">
      <span v-if="selecting" class="pick-box" aria-hidden="true"><Icon v-if="picked" name="check" :size="12" /></span>
      <VendorMark v-else :vendor="vendor" :seed="seed" :size="34" />
      <span class="mail-row-top">
        <strong :title="mail.sender || undefined">{{ senderName(mail) }}</strong>
        <time :datetime="mail.received_at == null ? undefined : new Date(mail.received_at).toISOString()" :title="fullDate(mail.received_at)">{{ shortDate(mail.received_at, now) }}</time>
      </span>
      <span class="mail-subject">{{ mail.subject }}</span>
      <span class="mail-summary">{{ mail.summary || (mail.parse_status === 'failed' ? '解析失败，可下载原文' : '此邮件没有文本摘要') }}</span>
      <span class="mail-flags"><span v-if="mail.has_valid_code && mail.expires_at > now && !hasCode">有效验证信息</span><span v-if="mail.attachments">{{ mail.attachments }} 个附件</span></span>
    </button>
    <button v-if="hasCode && !selecting" class="code-chip" :class="{ done: copied }" @click="emit('copy')">
      <span class="sr-only">{{ mail.valid_code ? '复制验证码' : '复制' }}</span>
      <span class="code-chip-value">{{ mail.valid_code || '验证链接' }}</span>
      <span class="code-chip-meta">{{ countdown(secondsLeft(mail.expires_at, now)) }} · <span class="code-chip-action">{{ copied ? '已复制' : '复制' }}</span></span>
      <span class="code-chip-bar" aria-hidden="true"><span :style="{ width: `${windowLeft(mail, now) * 100}%` }" /></span>
    </button>
  </div>
</template>
