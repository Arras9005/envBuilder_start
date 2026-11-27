import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

/** 网页界面。构建结果由 build.mjs 打进 dist/cli.cjs，发布的包里没有单独的网页文件。 */
export default defineConfig({
  root: 'web',
  base: '/',
  plugins: [vue()],
  define: { __VUE_OPTIONS_API__: false },
  logLevel: 'warn',
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    // 页面的内容安全策略不允许 data: 图片，图片一律是单独的文件
    assetsInlineLimit: 0,
  },
});
