<script setup>
/** 密码输入框：带「显示 / 隐藏」，不让浏览器记住或填充（见 inputs.js） */
import { ref } from 'vue';
import { canMask, noFill } from '../inputs.js';

const model = defineModel({ type: String, required: true });
defineProps({ placeholder: String, testId: String });

const input = ref(null);
const shown = ref(false);
/** 中文输入法开着的时候，打出来的会是拼音候选，提醒切换 */
const composing = ref(false);
const attrs = canMask ? noFill : { ...noFill, autocomplete: 'new-password' };
defineExpose({ focus: () => input.value?.focus() });
</script>

<template>
  <span class="input pw">
    <input
      ref="input"
      v-model="model"
      v-bind="attrs"
      :type="shown || canMask ? 'text' : 'password'"
      :class="{ masked: canMask && !shown }"
      :data-test="testId"
      :placeholder="placeholder"
      @compositionstart="composing = true"
      @compositionend="composing = false"
    />
    <button type="button" class="pw-eye" :aria-label="shown ? '隐藏密码' : '显示密码'" @click="shown = !shown">{{ shown ? '隐藏' : '显示' }}</button>
  </span>
  <small v-if="composing" class="hint warn-text">现在是中文输入法，请切换到英文再输入密码</small>
</template>
