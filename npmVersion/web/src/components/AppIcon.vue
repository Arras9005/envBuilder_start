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
  cpu: ['M4 4h8v8H4z', 'M6.5 6.5h3v3h-3z', 'M6 2v2', 'M10 2v2', 'M6 12v2', 'M10 12v2', 'M2 6h2', 'M2 10h2', 'M12 6h2', 'M12 10h2'],
  clock: ['M8 14.2A6.2 6.2 0 1 0 8 1.8a6.2 6.2 0 0 0 0 12.4z', 'M8 4.8V8l2.2 1.4'],
  tag: ['M2.5 2.5h5.3l5.7 5.7-5.3 5.3-5.7-5.7z', 'M5.3 5.3h.01'],
  globe: ['M8 14.2A6.2 6.2 0 1 0 8 1.8a6.2 6.2 0 0 0 0 12.4z', 'M1.8 8h12.4', 'M8 1.8c1.7 1.7 2.5 3.8 2.5 6.2S9.7 12.5 8 14.2C6.3 12.5 5.5 10.4 5.5 8S6.3 3.5 8 1.8z'],
  search: ['M7 12.2A5.2 5.2 0 1 0 7 1.8a5.2 5.2 0 0 0 0 10.4z', 'M10.8 10.8l3.4 3.4'],
};
defineProps({ name: { type: String, required: true } });
</script>

<template>
  <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path v-for="(d, i) in ICONS[name]" :key="i" :d="d" />
  </svg>
</template>
