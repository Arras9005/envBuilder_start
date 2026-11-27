<script setup>
/** 顶上的「① 填写信息 — ② 连接 — ③ 工作台」 */
defineProps({ at: { type: Number, required: true }, failed: Boolean });
const NAMES = ['填写信息', '连接', '工作台'];
</script>

<template>
  <ol class="stepsbar" aria-label="步骤">
    <template v-for="(name, i) in NAMES" :key="name">
      <li v-if="i > 0" class="stepsbar-line" aria-hidden="true" />
      <li :class="{ done: i + 1 < at, now: i + 1 === at, bad: failed && i + 1 === at }">
        <span class="stepsbar-dot">{{ i + 1 < at ? '✓' : failed && i + 1 === at ? '!' : i + 1 }}</span>{{ name }}
      </li>
    </template>
  </ol>
</template>
