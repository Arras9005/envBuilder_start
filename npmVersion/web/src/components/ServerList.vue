<script setup>
/** 我的服务器：每台一行，写着现在的状态；连着的直接在行里打开工作台。 */
import { computed } from 'vue';
import { isLive } from '../servers.js';
import AppIcon from './AppIcon.vue';

const props = defineProps({ rows: { type: Array, required: true }, hasPromo: Boolean });
defineEmits(['open', 'edit', 'add', 'need']);

const STATUS = {
  connecting: ['连接中', 'busy'], confirm: ['等你确认', 'warn'], conflict: ['等你确认', 'warn'], password: ['要输密码', 'warn'],
  reconnecting: ['重连中', 'warn'], connected: ['已连接', 'ok'], failed: ['没连上', 'bad'],
};

const connected = computed(() => props.rows.filter((row) => row.session?.phase === 'connected').length);

/** 和这一台用同一组端口、现在连着的另一台：连这台要先断开它 */
function holder(row) {
  if (row.session || row.group === undefined) return null;
  const other = props.rows.find((o) => o.session && isLive(o.session) && o.session.target.group === row.group);
  return other ? other.name || other.host : null;
}

const title = (row) => row.name || row.host;
function sub(row) {
  const group = row.session?.target.group ?? row.group;
  return [row.name ? `${row.user}@${row.host}` : `用户 ${row.user}`, `SSH 端口 ${row.port}`, group ? `端口组 ${group}` : ''].filter(Boolean).join(' · ');
}
</script>

<template>
  <section class="page wide">
    <div class="list-head">
      <div class="grow">
        <h1 class="title-left">我的服务器</h1>
        <p v-if="connected" class="hint" data-test="connected-count">已连接 {{ connected }} 台</p>
      </div>
      <button type="button" class="btn ghost sm" data-test="add" @click="$emit('add')"><AppIcon name="plus" />添加服务器</button>
    </div>
    <ul class="srv-list">
      <li v-for="row in rows" :key="row.id" class="srv" data-test="server-row">
        <button type="button" class="srv-hit" data-test="server-open" @click="$emit('open', row)">
          <span class="srv-ic"><AppIcon name="server" /></span>
          <span class="srv-main">
            <span class="srv-name">{{ title(row) }}</span>
            <span class="srv-sub">{{ sub(row) }}</span>
            <span v-if="row.session?.phase === 'failed'" class="srv-note bad" data-test="server-note">{{ row.session.error.message.split('\n')[0] }}</span>
            <span v-else-if="holder(row)" class="srv-note" data-test="server-note">和「{{ holder(row) }}」同一组端口，两台不能同时连</span>
          </span>
        </button>
        <span v-if="row.session" class="pill" :class="STATUS[row.session.phase][1]" data-test="status">{{ STATUS[row.session.phase][0] }}</span>
        <span v-else-if="row.hasKey" class="pill idle" data-test="key-badge">免密码</span>
        <a v-if="row.session?.phase === 'connected'" class="btn primary sm" data-test="row-open" :href="row.session.url" target="_blank" rel="noopener noreferrer">打开工作台 ↗</a>
        <button v-else type="button" class="btn ghost sm" data-test="row-connect" @click="$emit('open', row)">{{ row.session ? '查看' : holder(row) ? '切换到这台' : '连接' }}</button>
        <button v-if="row.session && row.session.phase !== 'failed'" type="button" class="icon-btn" data-test="server-detail" :aria-label="`${title(row)} 的详情`" title="详情、断开" @click="$emit('open', row)"><AppIcon name="more" /></button>
        <button v-else-if="!row.session && row.hasKey" type="button" class="icon-btn" data-test="server-edit" :aria-label="`修改或忘记 ${title(row)}`" title="修改或忘记" @click="$emit('edit', row)"><AppIcon name="more" /></button>
        <span v-else class="srv-slot" />
      </li>
    </ul>

    <!-- 个人推荐：放在列表下面，不抢眼，想再买一台的时候看得到 -->
    <button v-if="hasPromo" type="button" class="promo-tip" data-test="need" @click="$emit('need')">
      <span class="soft-badge">个人推荐</span>
      <span class="grow">想再买一台？看看我推荐的 VPS</span>
      <AppIcon name="chevron" class="rot" />
    </button>
  </section>
</template>
