<script setup>
import { ref } from 'vue';
import hero from '../assets/hero.webp';

defineProps({ hasPromo: Boolean });
defineEmits(['start', 'need']);
const ready = ref(false);
</script>

<template>
  <section class="welcome page">
    <!-- 图片解码好了再淡入，不会先空一块、再「啪」地出现 -->
    <img class="welcome-art" :class="{ ready }" :src="hero" alt="" width="380" height="328" decoding="async" @load="ready = true" />
    <h1>打开你的工作台</h1>
    <p class="lead">填上服务器地址和密码，剩下的自动完成。</p>
    <button type="button" class="btn primary xl" data-test="start" @click="$emit('start')">开始连接</button>
    <button v-if="hasPromo" type="button" class="linkbtn" data-test="need" @click="$emit('need')">还没有服务器？看看我推荐的 VPS →</button>
    <p class="hint center under">密码只在你这台电脑上使用，不保存，也不上传到任何地方</p>
  </section>
</template>
