<script setup>
import { computed } from 'vue'
import { autoStandby, setAutoStandby } from '../composables/useIdle'
import { motionPaused, reducedMotion, setMotionPaused } from '../motion'
import { gateOpening, pageWipe, setGateOpening, setPageWipe, setTitleStyle, titleStyle } from '../preferences'
// 设置 → 外观与动效. Every choice applies at once and stays in this browser.
const SWITCHES = [
  { key: 'wipe', name: '换页大动画', text: '切换页面时，四色带和页名横扫整个屏幕。关闭后直接换页。', on: computed(() => pageWipe.value === 'on'), set: on => setPageWipe(on ? 'on' : 'off'), preview: true },
  { key: 'gate', name: '登录开门动画', text: '登录成功后，舱门从中心打开。关闭后直接进入。', on: computed(() => gateOpening.value === 'on'), set: on => setGateOpening(on ? 'on' : 'off') },
  { key: 'scene', name: '舱门画面动画', text: '收件箱旁、待机画面和页首的锁环转动。关闭后画面静止，仍然反映未读数。', on: computed(() => !motionPaused.value), set: on => setMotionPaused(!on) },
  { key: 'standby', name: '自动进入待机画面', text: '闲置 5 分钟后显示时钟和未读总数，遮住邮件内容。', on: autoStandby, set: setAutoStandby }
]
const TITLES = [['tilt', '倾斜', '标题牌和文字一起倾斜'], ['text', '文字端正', '标题牌保持斜切，文字摆正'], ['upright', '全部端正', '标题牌、登录卡都摆正']]
const preview = () => window.dispatchEvent(new CustomEvent('vv-preview-wipe'))
</script>
<template>
  <section class="settings-section"><h2>外观与动效</h2>
    <p class="muted">立即生效，只保存在当前浏览器。按钮、列表和弹窗的小动画始终保留。</p>
    <p v-if="reducedMotion" class="notice-line">系统已开启“减少动态效果”，所有动画都已关闭；下面的开关在系统设置关闭后生效。</p>
    <ul class="maintenance-list toggle-list"><li v-for="s in SWITCHES" :key="s.key">
      <label><input type="checkbox" role="switch" class="switch" :checked="s.on.value" :aria-describedby="`fx-${s.key}`" @change="s.set(/** @type {HTMLInputElement} */ ($event.target).checked)" /><span><strong>{{ s.name }}</strong><small :id="`fx-${s.key}`">{{ s.text }}</small></span></label>
      <button v-if="s.preview" class="tool" type="button" :disabled="reducedMotion" @click="preview">看一次</button>
    </li></ul>
    <fieldset class="title-styles"><legend>标题文字</legend>
      <label v-for="[value, name, text] in TITLES" :key="value" class="title-style" :class="{ chosen: titleStyle === value }">
        <span class="title-sample" :data-titles="value" aria-hidden="true"><span class="plates"><span>有效期</span><span>设置</span></span></span>
        <span class="title-choice"><input type="radio" name="title-style" :value="value" :checked="titleStyle === value" @change="setTitleStyle(value)" /><span><strong>{{ name }}</strong><small>{{ text }}</small></span></span>
      </label>
    </fieldset>
  </section>
</template>
