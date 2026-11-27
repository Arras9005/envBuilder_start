<script setup>
import AppIcon from './AppIcon.vue';

defineProps({ servers: { type: Array, required: true } });
defineEmits(['open', 'add', 'quick']);

/** 名字下面的小字：只写和默认不一样的 */
const sub = (server) => [`用户 ${server.user}`, `SSH 端口 ${server.port}`].join(' · ');
</script>

<template>
  <section class="page wide">
    <div class="list-head">
      <h1 class="title-left">我的服务器</h1>
      <button type="button" class="btn ghost sm" data-test="add" @click="$emit('add')"><AppIcon name="plus" />添加服务器</button>
    </div>
    <ul class="srv-list">
      <li v-for="server in servers" :key="`${server.user}@${server.host}:${server.port}`" class="srv-item">
        <!-- 开了免密码的：点一下直接连 -->
        <button type="button" class="srv" data-test="server-row" @click="$emit(server.key ? 'quick' : 'open', server)">
          <span class="srv-ic"><AppIcon name="server" /></span>
          <span class="srv-main">
            <span class="srv-name">{{ server.host }}</span>
            <span class="srv-sub">{{ sub(server) }}</span>
          </span>
          <span v-if="server.key" class="pill ok" data-test="key-badge">免密码</span>
          <span class="srv-go">连接<AppIcon name="chevron" class="rot" /></span>
        </button>
        <button v-if="server.key" type="button" class="icon-btn" data-test="server-edit" :aria-label="`修改或忘记 ${server.host}`" title="修改或忘记" @click="$emit('open', server)"><AppIcon name="more" /></button>
      </li>
    </ul>
  </section>
</template>
