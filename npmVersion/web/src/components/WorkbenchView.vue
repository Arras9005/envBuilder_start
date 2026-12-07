<script setup>
import { computed, ref } from 'vue';
import done from '../assets/done.webp';
import { showToast } from '../composables/toast.js';
import AppIcon from './AppIcon.vue';
import SecretInput from './SecretInput.vue';
import StepsBar from './StepsBar.vue';

const props = defineProps({ session: { type: Object, required: true } });
const emit = defineEmits(['disconnect', 'retry', 'password', 'keys']);

const up = computed(() => props.session.phase === 'connected');
const asking = computed(() => props.session.phase === 'password');
const password = ref('');
const showLog = ref(false);

const manage = computed(() => (props.session.url ? new URL(props.session.url).port : ''));
const nameOf = (port) => (port >= 35890 && port <= 35897 ? '浏览器桌面' : port >= 33890 && port <= 33897 ? '远程桌面' : '工作区');
/** 页面上开着的隧道，按端口说清楚是什么；记住的（下次连上自动打开）标出来 */
const tunnels = computed(() => {
  const kept = new Set(props.session.kept ?? []);
  return props.session.tunnels.map((port) => ({ port, name: nameOf(port), kept: kept.has(port) }));
});
/** 记住了、这次没打开的（本机端口被占着之类），原因放在提示里 */
const waiting = computed(() => (props.session.waiting ?? []).map(({ port, error }) => ({ port, name: nameOf(port), error })));
const anyKept = computed(() => (props.session.kept ?? []).length > 0);

const clock = (at) => new Date(at).toTimeString().slice(0, 8);

async function copy() {
  try {
    await navigator.clipboard.writeText(props.session.url);
    showToast('已复制工作台链接');
  } catch {
    showToast('复制不了，请用「打开工作台」', 4000);
  }
}

function sendPassword() {
  if (!password.value) return;
  emit('password', password.value);
  password.value = '';
}
</script>

<template>
  <section class="page workbench" :class="{ warned: up && session.warning }">
    <StepsBar :at="3" />

    <img v-if="up" class="done-art" :src="done" alt="" width="140" height="140" />
    <div v-else-if="!asking" class="spinner huge warn" aria-hidden="true" />

    <h2 class="headline" data-test="headline">{{ up ? '工作台已就绪' : asking ? '需要重新输入密码' : '连接断开了，正在重连' }}</h2>

    <div v-if="asking" class="card form" data-test="password-card" @keydown.enter="sendPassword">
      <p class="hint">服务器不认原来的密码了（可能刚改过）。输入新密码后继续。</p>
      <SecretInput v-model="password" test-id="new-password" placeholder="新密码" />
      <button type="button" class="btn primary xl block" data-test="send-password" :disabled="!password" @click="sendPassword">继续连接</button>
    </div>

    <template v-else>
      <div v-if="!up" class="tip warn" role="status" data-test="reconnecting">
        <span class="tip-ic">!</span>
        <div class="grow">
          <p>{{ session.reason }}</p>
          <p>{{ session.retryIn ? `${session.retryIn} 秒后自动重试。` : '正在重试……' }}不用重新输密码，也不用关掉工作台页面。</p>
          <p v-if="session.hint"><b>{{ session.hint }}</b></p>
        </div>
        <button type="button" class="btn ghost sm" data-test="retry" :disabled="!session.retryIn" @click="$emit('retry')">立即重试</button>
      </div>

      <div v-if="up && session.warning" class="tip warn" role="status" data-test="warning"><span class="tip-ic">!</span><p>{{ session.warning }}</p></div>

      <a v-if="up" class="btn primary xl block open" data-test="open" :href="session.url" target="_blank" rel="noopener noreferrer">打开工作台 ↗</a>
      <button v-else type="button" class="btn primary xl block open" data-test="open" disabled>打开工作台 ↗</button>
    </template>

    <div class="cred">
      <div class="cred-row">
        <span class="cred-k">服务器</span>
        <span class="cred-v" data-test="server-name">
          {{ session.name || `${session.target.user}@${session.target.host}` }}
          <small class="cred-sub">{{ session.name ? `${session.target.user}@${session.target.host} · ` : '' }}SSH 端口 {{ session.target.port }}</small>
        </span>
        <span class="pill" :class="up ? 'ok' : 'warn'" data-test="pill">{{ up ? '已连接' : '未连接' }}</span>
      </div>
      <div class="cred-row">
        <span class="cred-k">工作台</span>
        <span class="cred-v">127.0.0.1:{{ manage }}</span>
        <button type="button" class="cred-copy" data-test="copy" @click="copy">复制链接</button>
      </div>
      <div class="cred-row">
        <span class="cred-k">隧道</span>
        <span v-if="tunnels.length || waiting.length" class="chips" data-test="tunnels">
          <span v-for="t in tunnels" :key="t.port" class="chip" :title="t.kept ? '已记住：下次连上这台自动打开。在工作台里关掉开关就不再记住' : ''">{{ t.name }} {{ t.port }}</span>
          <span v-for="t in waiting" :key="`w${t.port}`" class="chip warn" data-test="tunnel-waiting" :title="t.error">{{ t.name }} {{ t.port }} 没打开</span>
          <small class="cred-sub" data-test="tunnels-note">{{ anyKept ? '打开过的开关已记住，下次连上自动打开；在工作台里关掉才不再记住' : '只在这次连接里有效' }}</small>
        </span>
        <span v-else class="cred-v dim" data-test="tunnels">在工作台里打开开关后列在这里。打开一次就记住，下次连上自动打开</span>
      </div>
      <div class="cred-row">
        <span class="cred-k">免密码</span>
        <span class="cred-v dim" data-test="key-state">{{ session.keyOn ? '已开启，下次启动程序自动连上' : '没有开启，下次要输密码' }}</span>
        <button type="button" class="cred-copy" data-test="keys" :disabled="asking" @click="$emit('keys')">管理</button>
      </div>
    </div>

    <p class="hint center keep"><AppIcon name="warn" />用工作台的时候，黑窗口要一直开着。网络断了会自动重连。</p>

    <div class="quiet-links">
      <button type="button" class="linkbtn quiet" data-test="toggle-log" @click="showLog = !showLog">{{ showLog ? '收起连接记录' : '连接记录' }}</button>
      <span class="dot-sep">·</span>
      <button type="button" class="linkbtn danger" data-test="disconnect" @click="$emit('disconnect')">断开这台</button>
    </div>
    <pre v-if="showLog" class="log" data-test="log">{{ session.events.length ? session.events.map((e) => `[${clock(e.at)}] ${e.text}`).join('\n') : '连接一直正常，还没有记录。' }}</pre>
  </section>
</template>
