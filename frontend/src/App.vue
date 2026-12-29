<script setup>
import { computed, defineAsyncComponent, h, nextTick, ref, onMounted, onUnmounted, watch } from 'vue'
import { NConfigProvider, NDrawer, NMessageProvider } from 'naive-ui'
import { api, setCsrf } from './api'
import { cancelReauth } from './reauth'
import { invalidateSettings } from './settings'
import { isDark, revealTheme } from './theme'
import { reducedMotion } from './motion'
import { PAGES, pageFromPath, pageOf, pageOfSource, requestMailbox } from './navigation'
import { gateOpening, pageWipe } from './preferences'
import { useIdle } from './composables/useIdle'
import ReauthDialog from './components/ReauthDialog.vue'
import ThemeSwitch from './components/ThemeSwitch.vue'
import HatchScene from './components/HatchScene.vue'
import Icon from './components/Icon.vue'
import BrandMark from './components/BrandMark.vue'
import GlideSlab from './components/GlideSlab.vue'

const AsyncLoading = {
  render: () => h('main', { id: 'workspace-main', tabindex: '-1', class: 'settings-page', 'aria-busy': 'true' }, [
    h('p', { class: 'muted', role: 'status' }, '正在加载…')
  ])
}
const AsyncLoadError = {
  render() {
    const offline = navigator.onLine === false
    return h('main', { id: 'workspace-main', tabindex: '-1', class: 'settings-page' }, [
      h('p', { class: 'error', role: 'alert' }, offline ? '页面加载失败，请重试' : '页面已更新，请刷新页面后重试'),
      h('div', { class: 'form-actions' }, [
        h('button', { onClick: () => location.reload() }, '刷新')
      ])
    ])
  }
}
const lazyView = loader => defineAsyncComponent({ loader, loadingComponent: AsyncLoading, errorComponent: AsyncLoadError, delay: 120, timeout: 15000 })
// Secondary views, MailWorkspace and overlays load on demand so the logged-out shell stays slim.
const MailWorkspace = lazyView(() => import('./components/MailWorkspace.vue'))
const RulesView = lazyView(() => import('./components/RulesView.vue'))
const OtpView = lazyView(() => import('./components/OtpView.vue'))
const SettingsView = lazyView(() => import('./components/SettingsView.vue'))
const ApiView = lazyView(() => import('./components/ApiView.vue'))
const StandbyScreen = defineAsyncComponent({
  loader: () => import('./components/StandbyScreen.vue'),
  onError(_err, _retry, fail) { standby.value = false; standbyReady.value = false; fail() }
})
const CommandPalette = defineAsyncComponent({
  loader: () => import('./components/CommandPalette.vue'),
  onError(_err, _retry, fail) { palette.value = false; fail() }
})

const loggedIn = ref(false), checking = ref(true), busy = ref(false), error = ref('')
// Off again after every login: a shown password must not greet the next visitor.
const showPassword = ref(false)
const password = ref(''), totp = ref(''), recovery = ref('')
const page = ref(pageFromPath(location.pathname)), current = computed(() => pageOf(page.value))
// Naive UI only draws dialogs, drawers and toasts here; our own CSS tokens dress
// both light and dark modes so we do not need to bundle Naive UI's full darkTheme.
const overrides = (() => {
  const toast = { textColor: 'var(--background)', color: 'var(--text)', boxShadow: 'var(--cast-s)', closeIconColor: 'var(--background)' }
  const states = Object.fromEntries(['Info', 'Success', 'Warning', 'Error', 'Loading'].flatMap(s => [[`color${s}`, toast.color], [`textColor${s}`, toast.textColor], [`boxShadow${s}`, toast.boxShadow], [`iconColor${s}`, toast.textColor]]))
  return {
    common: { borderRadius: '0px', fontFamily: 'var(--sans)', bodyColor: 'var(--background)', cardColor: 'var(--surface)', modalColor: 'var(--surface)', textColorBase: 'var(--text)', textColor1: 'var(--text)', textColor2: 'var(--muted)' },
    Drawer: { color: 'var(--surface)', textColor: 'var(--text)' },
    Message: { ...toast, ...states, padding: '12px 18px', borderRadius: '0px' }
  }
})()
function clearClientSecrets() {
  cancelReauth()
  invalidateSettings()
  window.dispatchEvent(new Event('vv-clear-secrets'))
}
async function login() {
  busy.value = true; error.value = ''
  try {
    const result = await api('/auth/login', { method: 'POST', body: JSON.stringify({ password: password.value, totp: totp.value, recovery_code: recovery.value }) })
    setCsrf(result.csrf); loggedIn.value = true; password.value = ''; showPassword.value = false; totp.value = ''; recovery.value = ''; sessionNote.value = ''; openGate()
  } catch (e) { error.value = e.message; failures.value++; gate.value?.knock() } finally { busy.value = false }
}
async function logout() {
  try { await api('/auth/logout', { method: 'POST' }) }
  catch (e) { if (e.status !== 401) { error.value = e.message; return } }
  loggedIn.value = false; standby.value = false; standbyReady.value = false; palette.value = false; paletteLoaded.value = false; menu.value = false; setCsrf(''); error.value = ''
  clearClientSecrets()
}
// Below 900px the eight full-name entries no longer fit;
// one menu replaces a sideways-scrolling nav that hides items.
const compact = matchMedia('(max-width: 899px)'), isCompact = ref(compact.matches), menu = ref(false)
function handleCompact(event) { isCompact.value = event.matches; if (!event.matches) menu.value = false }
function navigate(value) {
  menu.value = false
  if (value === page.value) return
  page.value = value; history.pushState({}, '', `/${value}`)
}
// Page change: the four stripes sweep through with the page's name riding on them,
// while the new page is already in place underneath. Purely visual, never delays input.
const wipe = ref(0)
let wipeTimer, lastWipe = 0
function playWipe({ preview = false } = {}) {
  if (pageWipe.value === 'off' && !preview) return
  // At most one per second: quick navigation must never add up to a flicker.
  if (reducedMotion.value || Date.now() - lastWipe < 1000) return
  lastWipe = Date.now(); wipe.value++; clearTimeout(wipeTimer); wipeTimer = setTimeout(() => { wipe.value = 0 }, 900)
}
watch(page, () => playWipe())
const previewWipe = () => playWipe({ preview: true })
// The rail shows short names; pointing at an entry throws out the full one.
/** @type {import('vue').Ref<{ name: string; top: number } | null>} */
const flyout = ref(null)
function showFlyout(event, name) { const box = event.currentTarget.getBoundingClientRect(); flyout.value = { name, top: box.top + box.height / 2 } }
const failures = ref(0)
// The hatch in front of everything while logged out. After a login it stays for
// a second, opening onto the page that is already usable behind it.
/** @type {import('vue').Ref<{ open: () => void; knock: () => void; notch: () => void } | null>} */
const gate = ref(null)
const opening = ref(false)
// The form is gone the moment the login succeeds; what flies off is a picture of it.
function retire(el) { el.inert = true; el.setAttribute('aria-hidden', 'true') }
async function openGate() { if (gateOpening.value === 'off') return; opening.value = true; await nextTick(); if (gate.value) gate.value.open(); else opening.value = false }
const palette = ref(false), paletteLoaded = ref(false), standby = ref(false), standbyReady = ref(false)
watch(palette, open => { if (open) paletteLoaded.value = true })
let standbyReturnTo = null
function enterStandby() {
  if (standby.value) return
  menu.value = false
  // Capture focus before :inert on .application clears document.activeElement.
  // Only set .application inert once StandbyScreen has actually mounted so a
  // failed async chunk load can never lock the UI.
  standbyReturnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null
  standbyReady.value = false
  standby.value = true
}
// Walking away while viewing a read-only secret or reauth dialog must still
// engage standby and clear secrets; active editing dialogs keep the screen awake.
useIdle(() => {
  if (!loggedIn.value) return
  if (document.querySelector('.app-dialog:not([data-secret-dialog])')) return
  palette.value = false
  window.dispatchEvent(new Event('vv-clear-secrets'))
  cancelReauth()
  enterStandby()
})
watch(standby, on => { if (on) window.dispatchEvent(new Event('vv-clear-secrets')) })
async function openMailbox(box) {
  const wasStandby = standby.value
  standbyReturnTo = null; standby.value = false; standbyReady.value = false
  navigate(pageOfSource(box.source).key); requestMailbox(box)
  if (wasStandby) {
    await nextTick()
    window.dispatchEvent(new Event('vv-standby-wake'))
    focusMain()
  }
}
async function wake() {
  if (!standby.value) return
  standby.value = false; standbyReady.value = false
  await nextTick()
  window.dispatchEvent(new Event('vv-standby-wake'))
  if (standbyReturnTo?.isConnected) standbyReturnTo.focus({ preventScroll: true })
  else focusMain()
  standbyReturnTo = null
}
function toggleTheme() { revealTheme(isDark.value ? 'light' : 'dark', innerWidth / 2, innerHeight / 2) }
function handleShortcut(event) {
  if (!loggedIn.value || standby.value || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
  // An open dialog or drawer keeps the keyboard; the palette would stack focus traps.
  if (!palette.value && document.querySelector('.app-dialog:not([class*=leave-active]), .n-drawer')) return
  event.preventDefault(); palette.value = !palette.value
}
function focusMain() { /** @type {HTMLElement | null} */ (document.querySelector('.application main'))?.focus() }
function handlePopState() { page.value = pageFromPath(location.pathname) }
// Components ask for a page change without importing App (e.g. reader → rules).
function handleNavigate(event) { if (PAGES.some(p => p.key === event.detail)) navigate(event.detail) }
// Any 401 from a cookie session (api.js): back to the login panel with a note.
// `page` keeps its value, so logging in again lands on the same page.
const sessionNote = ref('')
function handleSessionExpired() {
  if (!loggedIn.value) return
  loggedIn.value = false; standby.value = false; standbyReady.value = false; palette.value = false; paletteLoaded.value = false; menu.value = false; setCsrf(''); error.value = ''
  clearClientSecrets()
  sessionNote.value = '登录已失效，请重新登录。登录后会回到刚才的页面。'
}
onMounted(async () => {
  window.addEventListener('popstate', handlePopState)
  window.addEventListener('vv-navigate', handleNavigate)
  window.addEventListener('vv-session-expired', handleSessionExpired)
  window.addEventListener('vv-mail-arrived', wake)
  window.addEventListener('vv-preview-wipe', previewWipe)
  window.addEventListener('keydown', handleShortcut)
  compact.addEventListener('change', handleCompact)
  try { const session = await api('/auth/session'); setCsrf(session.csrf); loggedIn.value = true }
  catch (e) { if (e.status !== 401) error.value = e.message }
  finally { checking.value = false }
})
onUnmounted(() => { clearTimeout(wipeTimer); window.removeEventListener('vv-mail-arrived', wake); window.removeEventListener('vv-preview-wipe', previewWipe); window.removeEventListener('keydown', handleShortcut); window.removeEventListener('popstate', handlePopState); window.removeEventListener('vv-navigate', handleNavigate); window.removeEventListener('vv-session-expired', handleSessionExpired); compact.removeEventListener('change', handleCompact) })
</script>

<template>
  <NConfigProvider :theme-overrides="overrides">
    <NMessageProvider placement="bottom-right">
      <ReauthDialog v-if="loggedIn" />
      <div v-if="checking" class="checking" role="status"><BrandMark class="checking-mark" :size="56" />正在恢复会话…</div>
      <div v-if="!checking && (!loggedIn || opening)" class="gate" :class="{ opening }" aria-hidden="true">
        <HatchScene ref="gate" variant="login" :locked="!opening" @opened="opening = false"><BrandMark class="hub-mark" /></HatchScene>
      </div>
      <Transition name="eject" @before-leave="retire"><main v-if="!checking && !loggedIn" class="login-shell">
        <form class="login-panel cut" :class="failures ? `refused-${failures % 2}` : undefined" @submit.prevent="login" @input="gate?.notch()">
          <div class="brand"><BrandMark :size="44" /> Verify</div>
          <h1 class="plates" aria-label="回到工作空间"><span>回到</span><span>工作空间</span></h1>
          <p v-if="sessionNote" class="notice-line" role="status">{{ sessionNote }}</p>
          <p v-else class="muted">登录以查看邮件和管理验证信息。</p>
          <div class="password-field">
            <label for="owner-password">所有者密码</label>
            <input id="owner-password" v-model="password" :type="showPassword ? 'text' : 'password'" autocomplete="current-password" autocapitalize="off" spellcheck="false" required autofocus />
            <button type="button" :aria-label="showPassword ? '隐藏密码' : '显示密码'" @mousedown.prevent @click="showPassword = !showPassword"><Icon :name="showPassword ? 'eye-off' : 'eye'" :size="20" />{{ showPassword ? '隐藏' : '显示' }}</button>
            <small v-if="password !== password.trim()" role="status">密码前后有空格，如果是复制时带上的，请删除。</small>
          </div>
          <details><summary>使用登录验证器或恢复码</summary>
            <label>登录动态码<input v-model="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></label>
            <label>离线恢复码<input v-model="recovery" autocomplete="off" /></label>
          </details>
          <p v-if="error" class="error" role="alert">{{ error }}</p>
          <button class="primary" :disabled="busy">{{ busy ? '正在验证…' : '登录' }}</button>
          <div class="theme-label"><ThemeSwitch label="外观" /></div>
        </form>
      </main></Transition>
      <div v-if="!checking && loggedIn" class="application" :inert="(standby && standbyReady) || undefined">
        <a href="#workspace-main" class="skip-link" @click.prevent="focusMain">跳到主要内容</a>
        <header class="app-header">
          <a href="/domain" class="brand" aria-label="V Verify 首页" @click.prevent="navigate('domain')"><BrandMark :size="isCompact ? 36 : 48" /><span class="brand-name"> Verify</span></a>
          <template v-if="!isCompact">
            <nav aria-label="主导航" @mouseleave="flyout = null"><GlideSlab selector="[aria-current=page]" /><button v-for="p in PAGES" :key="p.key" :aria-current="page === p.key ? 'page' : undefined" :aria-label="p.name" @mouseenter="showFlyout($event, p.name)" @focus="showFlyout($event, p.name)" @blur="flyout = null" @click="navigate(p.key)"><b aria-hidden="true">{{ p.number }}</b><span aria-hidden="true">{{ p.short }}</span></button></nav>
            <div class="header-actions"><button class="rail-search" aria-label="快速查找" aria-haspopup="dialog" title="Ctrl / ⌘ + K" @click="palette = true"><Icon name="command" />查找</button><ThemeSwitch /><button @click="logout">退出</button></div>
          </template>
          <template v-else>
            <span class="header-page"><b aria-hidden="true">{{ current.number }}</b>{{ current.name }}</span>
            <button class="header-search" aria-label="快速查找" aria-haspopup="dialog" @click="palette = true"><Icon name="search" :size="18" /></button>
            <button class="menu-trigger" aria-haspopup="dialog" :aria-expanded="menu" @click="menu = true">菜单</button>
          </template>
        </header>
        <NDrawer v-model:show="menu" placement="right" :width="320" class="app-menu-drawer" :trap-focus="true" :auto-focus="true" :close-on-esc="true">
          <div class="app-menu">
            <div class="app-menu-heading"><span class="brand"><BrandMark :size="34" /> Verify</span><button aria-label="关闭菜单" @click="menu = false">关闭</button></div>
            <nav aria-label="主导航"><button v-for="p in PAGES" :key="p.key" :aria-current="page === p.key ? 'page' : undefined" @click="navigate(p.key)"><b aria-hidden="true">{{ p.number }}</b>{{ p.name }}</button></nav>
            <button class="app-menu-standby" @click="menu = false; enterStandby()">待机画面</button>
            <ThemeSwitch label="外观" />
            <button @click="logout">退出</button>
          </div>
        </NDrawer>
        <div class="application-body">
          <p v-if="error" class="error" role="alert">{{ error }}</p>
          <SettingsView v-if="page === 'settings'" />
          <ApiView v-else-if="page === 'developer'" />
          <RulesView v-else-if="page === 'rules'" /><OtpView v-else-if="page === 'otp'" /><MailWorkspace v-else :key="page" :source="current.source" @standby="enterStandby" />
        </div>
        <CommandPalette v-if="paletteLoaded" v-model:show="palette" @navigate="navigate" @theme="toggleTheme" @standby="enterStandby" @logout="logout" />
      </div>
      <Transition name="curtain"><StandbyScreen v-if="standby && loggedIn" @ready="standbyReady = true" @wake="wake" @open="openMailbox" /></Transition>
      <Transition name="flyout"><div v-if="flyout && loggedIn && !isCompact" :key="flyout.name" class="flyout plates" aria-hidden="true" :style="{ top: `${flyout.top}px` }"><span>{{ flyout.name }}</span></div></Transition>
      <div v-if="wipe" :key="wipe" class="wipe" aria-hidden="true"><i v-for="n in 4" :key="n" :style="{ '--i': n - 1 }" /><p class="plates"><span>{{ current.number }}</span><span>{{ current.name }}</span></p></div>
    </NMessageProvider>
  </NConfigProvider>
</template>
