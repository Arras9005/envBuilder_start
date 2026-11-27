<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { api, initToken } from './api.js';
import { askConfirm } from './composables/confirm.js';
import { showToast } from './composables/toast.js';
import AppIcon from './components/AppIcon.vue';
import AppMenu from './components/AppMenu.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';
import ConnectView from './components/ConnectView.vue';
import KeysDialog from './components/KeysDialog.vue';
import ProgressView from './components/ProgressView.vue';
import ServerList from './components/ServerList.vue';
import ToastHost from './components/ToastHost.vue';
import WelcomeView from './components/WelcomeView.vue';
import WorkbenchView from './components/WorkbenchView.vue';

const hasToken = initToken();
/** /api/state 的结果：{ version, servers, session } */
const state = ref(null);
const fatal = ref(hasToken ? null : '这个网页需要从黑窗口打开。请回到黑窗口，点它打印的地址，或重新运行启动命令。');
const quitDone = ref(false);
/** 没有连接时看哪一页：home（欢迎页或服务器列表）/ form */
const page = ref('home');
const busy = ref(false);
const showKeys = ref(false);

const freshDraft = () => ({ host: '', port: '22', user: 'root', password: '', group: 'auto', remember: true, computerName: state.value?.computerName ?? '', error: null });
const draft = reactive({ host: '', port: '22', user: 'root', password: '', group: 'auto', remember: true, computerName: '', error: null });

const session = computed(() => state.value?.session ?? null);
const servers = computed(() => state.value?.servers ?? []);
/** 表单里填的这一台，有没有记过 */
const saved = computed(() => servers.value.find((s) => s.host === draft.host && String(s.port) === draft.port && s.user === draft.user));

const view = computed(() => {
  if (quitDone.value) return 'quit';
  if (fatal.value) return 'fatal';
  if (!state.value) return 'loading';
  const phase = session.value?.phase;
  if (phase === 'connecting' || phase === 'confirm') return 'progress';
  if (phase === 'connected' || phase === 'reconnecting' || phase === 'password') return 'workbench';
  if (page.value === 'form') return 'form';
  return servers.value.length ? 'list' : 'welcome';
});

let timer = null;
let latest = 0;

/** 出错了：回到表单，填过的都还在，错误写在按钮上方 */
async function showFailure(failed) {
  if (!draft.host) Object.assign(draft, { host: failed.target.host, port: String(failed.target.port), user: failed.target.user, computerName: state.value?.computerName ?? '' });
  draft.error = failed.error;
  page.value = 'form';
  // 只清掉出错的这一次，不会误伤之后新开的连接
  await api('/api/disconnect', { id: failed.id });
}

async function refresh() {
  latest += 1;
  const mine = latest;
  const result = await api('/api/state');
  // 后发的请求已经回来过了，旧结果丢掉
  if (mine !== latest || quitDone.value) return;
  if (!result.ok) {
    fatal.value = result.message;
    return;
  }
  fatal.value = null;
  const next = result.data;
  if (next.session?.phase === 'failed') {
    await showFailure(next.session);
    next.session = null;
  }
  // 连上以后，表单里的密码就不留了
  if (next.session?.phase === 'connected') draft.password = '';
  state.value = next;
}

async function loop() {
  await refresh();
  // 操作之后会插进来刷新一次：这里先清掉再定下一次，始终只有一个定时器
  clearTimeout(timer);
  if (quitDone.value || !hasToken) return;
  const phase = session.value?.phase;
  timer = setTimeout(loop, phase === 'connecting' || phase === 'confirm' ? 400 : 1000);
}

onMounted(() => { if (hasToken) loop(); });
onBeforeUnmount(() => clearTimeout(timer));

/** 发一个操作，马上刷新状态 */
async function act(path, body = {}) {
  const result = await api(path, body);
  if (!result.ok) showToast(result.message, 5000);
  await loop();
  return result;
}

function newServer() {
  Object.assign(draft, freshDraft());
  page.value = 'form';
}

function openServer(server) {
  Object.assign(draft, freshDraft(), { host: server.host, port: String(server.port), user: server.user });
  page.value = 'form';
}

async function connect({ resetHostKey }) {
  if (busy.value) return;
  busy.value = true;
  draft.error = null;
  const result = await api('/api/connect', {
    host: draft.host.trim(), port: Number(draft.port), user: draft.user.trim(), password: draft.password,
    group: draft.group === 'auto' ? 'auto' : Number(draft.group), remember: draft.remember, resetHostKey,
    saveKey: draft.remember, computerName: draft.computerName,
  });
  if (!result.ok) {
    draft.error = { message: result.message };
    page.value = 'form';
  }
  await loop();
  busy.value = false;
}

/** 开了免密码的服务器：点一下直接连 */
async function quick(server) {
  Object.assign(draft, freshDraft(), { host: server.host, port: String(server.port), user: server.user });
  page.value = 'home';
  await connect({ resetHostKey: false });
}

async function cancel() {
  page.value = 'form';
  await act('/api/disconnect');
}

async function disconnect() {
  const ok = await askConfirm({ title: '断开连接？', body: ['工作台和打开的隧道都会关掉。服务器上的工作区不受影响，继续运行。'], ok: '断开', danger: true });
  if (!ok) return;
  page.value = 'home';
  showKeys.value = false;
  await act('/api/disconnect');
}

async function forget() {
  const ok = await askConfirm({ title: '忘记这台服务器？', body: ['删掉这台电脑上记的地址、指纹和免密码钥匙。', '服务器本身不受影响。如果想连服务器上的钥匙记录一起删掉，先连上它，在「免密码」那一行点「管理」。'], ok: '忘记', danger: true });
  if (!ok) return;
  page.value = 'home';
  await act('/api/forget', { host: draft.host, port: Number(draft.port), user: draft.user });
}

async function quit() {
  const connected = view.value === 'workbench';
  const ok = await askConfirm({
    title: '退出程序？',
    body: [connected ? '连接会断开，工作台打不开了。服务器上的工作区不受影响。' : '下次要用，重新运行启动命令就行。'],
    ok: '退出',
    danger: connected,
  });
  if (!ok) return;
  const result = await api('/api/quit', {});
  if (!result.ok) return showToast(result.message, 5000);
  quitDone.value = true;
  clearTimeout(timer);
}
</script>

<template>
  <div class="shell">
    <header class="bar">
      <button type="button" class="logo" data-test="home" @click="page = 'home'">
        <img src="/favicon.svg" alt="" width="32" height="32" />
        <span>连接工作台</span>
      </button>
      <span class="grow" />
      <AppMenu v-if="state && !quitDone && !fatal" :version="state.version" @quit="quit" />
    </header>

    <main class="main">
      <Transition name="page" mode="out-in" appear>
        <div :key="view" class="view" :data-view="view">
          <section v-if="view === 'quit'" class="page center-page">
            <div class="big-mark ok"><AppIcon name="check" /></div>
            <h1 class="title">已退出。可以关掉这个网页和黑窗口了。</h1>
          </section>
          <section v-else-if="view === 'fatal'" class="page center-page">
            <div class="big-mark warn"><AppIcon name="warn" /></div>
            <h1 class="title">打不开</h1>
            <p class="lead sm">{{ fatal }}</p>
          </section>
          <WelcomeView v-else-if="view === 'welcome'" @start="newServer" />
          <ServerList v-else-if="view === 'list'" :servers="servers" @open="openServer" @quick="quick" @add="newServer" />
          <template v-else-if="view === 'form'">
            <div class="back-row"><button type="button" class="back" data-test="back" @click="page = 'home'"><AppIcon name="chevron" class="rot-back" />返回</button></div>
            <ConnectView :draft="draft" :saved="!!saved" :has-key="!!saved?.key" :busy="busy" @submit="connect" @forget="forget" />
          </template>
          <ProgressView v-else-if="view === 'progress' && session" :session="session" @confirm="(fingerprint) => act('/api/confirm', { fingerprint })" @cancel="cancel" />
          <WorkbenchView
            v-else-if="view === 'workbench' && session"
            :session="session"
            @disconnect="disconnect"
            @retry="act('/api/retry')"
            @password="(password) => act('/api/password', { password })"
            @keys="showKeys = true"
          />
        </div>
      </Transition>
    </main>
  </div>
  <KeysDialog v-if="showKeys && view === 'workbench'" @close="showKeys = false" />
  <ConfirmDialog />
  <ToastHost />
</template>
