<script setup>
import { nextTick, ref, watch } from 'vue';
import { answerConfirm, useConfirm } from '../composables/confirm.js';

const state = useConfirm();
const dialog = ref(null);

watch(() => state.current, async (current) => {
  await nextTick();
  if (current && dialog.value && !dialog.value.open) dialog.value.showModal();
  if (!current && dialog.value?.open) dialog.value.close();
});
</script>

<template>
  <dialog ref="dialog" class="dlg" data-test="confirm" @cancel.prevent="answerConfirm(false)">
    <template v-if="state.current">
      <h2>{{ state.current.title }}</h2>
      <p v-for="line in state.current.body" :key="line">{{ line }}</p>
      <div class="dlg-foot">
        <button type="button" class="btn ghost" @click="answerConfirm(false)">取消</button>
        <button type="button" class="btn" :class="state.current.danger ? 'danger' : 'primary'" data-test="confirm-ok" @click="answerConfirm(true)">{{ state.current.ok }}</button>
      </div>
    </template>
  </dialog>
</template>
