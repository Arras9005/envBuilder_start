<script setup>
import AppIcon from './AppIcon.vue';
import { useToasts } from '../composables/toast.js';

const toasts = useToasts();
</script>

<template>
  <div class="toasts" role="status" aria-live="polite">
    <TransitionGroup name="toast">
      <div v-for="item in toasts.items" :key="item.id" class="toast"><AppIcon name="check" />{{ item.text }}</div>
    </TransitionGroup>
  </div>
</template>
