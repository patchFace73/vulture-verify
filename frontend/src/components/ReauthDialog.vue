<script setup>
import { nextTick, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { reauthState, submitReauth, cancelReauth } from '../reauth'
const password = ref(''), totp = ref(''), recovery = ref(''), useRecovery = ref(false)
/** @type {import('vue').Ref<HTMLInputElement | null>} */
const totpInput = ref(null)
function clearFields() { password.value = ''; totp.value = ''; recovery.value = ''; useRecovery.value = false }
watch(() => reauthState.show, () => clearFields())
watch(() => reauthState.error, msg => {
  if (msg && reauthState.totp && !useRecovery.value) {
    void nextTick(() => { totpInput.value?.focus(); totpInput.value?.select() })
  }
})
function submit() {
  void submitReauth(reauthState.totp ? (useRecovery.value ? { recovery_code: recovery.value } : { totp: totp.value }) : { password: password.value })
}
</script>
<template>
  <AppDialog data-secret-dialog :show="reauthState.show" :title="reauthState.totp ? '输入登录动态码' : '确认所有者密码'" size="s" :mask-closable="!reauthState.busy" :close-on-esc="!reauthState.busy" @update:show="value => !value && !reauthState.busy && cancelReauth()">
    <form @submit.prevent="submit">
      <p class="muted">{{ reauthState.totp ? '此操作需要验证登录验证器。验证后 5 分钟内不再询问。' : '此操作需要验证所有者密码。验证后 5 分钟内不再询问；建议在设置中启用登录验证器。' }}</p>
      <template v-if="reauthState.totp">
        <label v-if="!useRecovery">登录动态码<input ref="totpInput" v-model="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required /><small>输入登录验证器中的 6 位码</small></label>
        <label v-else>恢复码<input v-model="recovery" autocomplete="off" required /><small>每个恢复码只能使用一次</small></label>
        <button type="button" class="link-button" @click="useRecovery = !useRecovery">{{ useRecovery ? '改用动态码' : '无法使用验证器？使用恢复码' }}</button>
      </template>
      <label v-else>当前密码<input v-model="password" type="password" autocomplete="current-password" required /></label>
      <p v-if="reauthState.error" class="error" role="alert">{{ reauthState.error }}</p>
      <div class="form-actions"><button type="button" :disabled="reauthState.busy" @click="cancelReauth">取消</button><button class="primary" :disabled="reauthState.busy">{{ reauthState.busy ? '验证中…' : '验证并继续' }}</button></div>
    </form>
  </AppDialog>
</template>
