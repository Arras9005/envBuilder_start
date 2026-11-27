<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import AppIcon from './AppIcon.vue';

defineProps({ version: { type: String, required: true } });
const emit = defineEmits(['quit']);
const open = ref(false);
const root = ref(null);

function outside(event) {
  if (open.value && !root.value?.contains(event.target)) open.value = false;
}
function onKey(event) {
  if (event.key === 'Escape') open.value = false;
}
onMounted(() => { document.addEventListener('click', outside); document.addEventListener('keydown', onKey); });
onBeforeUnmount(() => { document.removeEventListener('click', outside); document.removeEventListener('keydown', onKey); });

function quit() {
  open.value = false;
  emit('quit');
}
</script>

<template>
  <div ref="root" class="menu-wrap">
    <button type="button" class="icon-btn" :class="{ on: open }" aria-label="更多" :aria-expanded="open" data-test="menu" @click="open = !open"><AppIcon name="more" /></button>
    <div v-if="open" class="menu" role="menu">
      <button type="button" role="menuitem" class="danger" data-test="quit" @click="quit">退出程序</button>
      <div class="menu-sep" />
      <p class="menu-note">envbuilder-start {{ version }} · 开源免费</p>
    </div>
  </div>
</template>
