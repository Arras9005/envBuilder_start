<script setup>
/** 16×16 描边图标。不用外部图标库，也不加载任何外部资源。 */
const ICONS = {
  plus: ['M8 3v10', 'M3 8h10'],
  chevron: ['M4 6l4 4 4-4'],
  check: ['M3.5 8.5l3 3 6-7'],
  warn: ['M8 2.2 14.2 13H1.8z', 'M8 6.6v3', 'M8 11.4v.01'],
  server: ['M3.2 2.5h9.6c.7 0 1.2.5 1.2 1.2v1.9c0 .7-.5 1.2-1.2 1.2H3.2C2.5 6.8 2 6.3 2 5.6V3.7c0-.7.5-1.2 1.2-1.2z', 'M3.2 9h9.6c.7 0 1.2.5 1.2 1.2v1.9c0 .7-.5 1.2-1.2 1.2H3.2c-.7 0-1.2-.5-1.2-1.2v-1.9C2 9.5 2.5 9 3.2 9z', 'M4.8 4.75h.01', 'M4.8 11.25h.01'],
  shield: ['M8 1.8 13 3.6v4.2c0 3-2.1 5.2-5 6.4-2.9-1.2-5-3.4-5-6.4V3.6z', 'M5.8 8l1.7 1.7 3-3.4'],
  more: ['M3.6 8h.01', 'M8 8h.01', 'M12.4 8h.01'],
};
defineProps({ name: { type: String, required: true } });
</script>

<template>
  <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path v-for="(d, i) in ICONS[name]" :key="i" :d="d" />
  </svg>
</template>
