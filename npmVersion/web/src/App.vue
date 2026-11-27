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
import PromoView from './components/PromoView.vue';
import ServerList from './components/ServerList.vue';
import ToastHost from './components/ToastHost.vue';
import WelcomeView from './components/WelcomeView.vue';
import WorkbenchView from './components/WorkbenchView.vue';
import { isLive, serverKey } from './servers.js';

const hasToken = initToken();
/** /api/state 的结果：{ version, servers, computerName, sessions, promo } */
const state = ref(null);
const fatal = ref(hasToken ? null : '这个网页需要从黑窗口打开。请回到黑窗口，点它打印的地址，或重新运行启动命令。');
const quitDone = ref(false);
/** 在看哪一页：home（欢迎页或服务器列表）/ form / server（某一台的连接，带 id）/ promo（推荐页） */
const route = ref({ name: 'home' });
const busy = ref(false);
const showKeys = ref(false);

const emptyDraft = { host: '', port: '22', user: 'root', password: '', name: '', group: 'auto', remember: true, computerName: '', error: null };
const draft = reactive({ ...emptyDraft });
const fill = (values) => Object.assign(draft, emptyDraft, { computerName: state.value?.computerName ?? '' }, values);
const formFor = (server, name) => ({ host: server.host, port: String(server.port), user: server.user, name: name ?? '' });
const draftKey = () => serverKey({ host: draft.host, port: draft.port, user: draft.user });

const sessions = computed(() => state.value?.sessions ?? []);

/** 列表的一行 = 记住的一台服务器 + 它现在的连接；没记住、但连着的也列出来 */
const rows = computed(() => {
  const saved = state.value?.servers ?? [];
  const live = new Map(sessions.value.map((session) => [serverKey(session.target), session]));
  const list = saved.map(({ key, ...server }) => ({ ...server, id: serverKey(server), hasKey: key, session: live.get(serverKey(server)) ?? null }));
  const listed = new Set(list.map((row) => row.id));
  for (const session of sessions.value) {
    const id = serverKey(session.target);
    if (!listed.has(id)) list.push({ ...session.target, name: session.name, id, hasKey: false, session });
  }
  return list;
});

const hasPromo = computed(() => (state.value?.promo?.providers.length ?? 0) > 0);
const current = computed(() => (route.value.name === 'server' ? sessions.value.find((s) => s.id === route.value.id) ?? null : null));
const saved = computed(() => rows.value.find((row) => row.id === draftKey()));

const view = computed(() => {
  if (quitDone.value) return 'quit';
  if (fatal.value) return 'fatal';
  if (!state.value) return 'loading';
  const phase = current.value?.phase;
  if (phase === 'connecting' || phase === 'confirm' || phase === 'conflict') return 'progress';
  if (phase && phase !== 'failed') return 'workbench';
  if (route.value.name === 'form') return 'form';
  if (route.value.name === 'promo' && hasPromo.value) return 'promo';
  return rows.value.length ? 'list' : 'welcome';
});
const viewKey = computed(() => (view.value === 'progress' || view.value === 'workbench' ? `${view.value}-${route.value.id}` : view.value));

function home() {
  route.value = { name: 'home' };
  showKeys.value = false;
}

function showPromo() {
  route.value = { name: 'promo' };
  showKeys.value = false;
}

let timer = null;
let latest = 0;

/** 出错了：回到表单，填过的都还在，错误写在按钮上方 */
async function showFailure(failed) {
  if (draftKey() !== serverKey(failed.target)) fill(formFor(failed.target, failed.name));
  draft.error = failed.error;
  route.value = { name: 'form' };
  // 只清掉出错的这一次，不会误伤别的连接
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
  if (route.value.name === 'server') {
    // 只有正在看的这一台出错才跳到表单；别的出错就留在列表里标出来
    const watched = next.sessions.find((s) => s.id === route.value.id);
    if (!watched) home();
    else if (watched.phase === 'failed') {
      await showFailure(watched);
      next.sessions = next.sessions.filter((s) => s.id !== watched.id);
    } else if (watched.phase === 'connected') draft.password = ''; // 连上以后，表单里的密码就不留了
  }
  state.value = next;
}

async function loop() {
  await refresh();
  // 操作之后会插进来刷新一次：这里先清掉再定下一次，始终只有一个定时器
  clearTimeout(timer);
  if (quitDone.value || !hasToken) return;
  const fast = sessions.value.some((s) => s.phase === 'connecting' || s.phase === 'confirm');
  timer = setTimeout(loop, fast ? 400 : 1000);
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
  fill({});
  route.value = { name: 'form' };
}

function edit(row) {
  fill(formFor(row, row.name));
  route.value = { name: 'form' };
}

async function connect({ resetHostKey }) {
  if (busy.value) return;
  busy.value = true;
  draft.error = null;
  const result = await api('/api/connect', {
    host: draft.host.trim(), port: Number(draft.port), user: draft.user.trim(), password: draft.password, name: draft.name,
    group: draft.group === 'auto' ? 'auto' : Number(draft.group), remember: draft.remember, resetHostKey,
    saveKey: draft.remember, computerName: draft.computerName,
  });
  if (result.ok) route.value = { name: 'server', id: result.data.id };
  else {
    draft.error = { message: result.message };
    route.value = { name: 'form' };
  }
  await loop();
  busy.value = false;
}

/** 点列表里的一台：连着的看详情；出过错的看原因；开了免密码的直接连；别的去填密码 */
async function openRow(row) {
  if (row.session?.phase === 'failed') {
    await showFailure(row.session);
    return loop();
  }
  if (row.session) {
    route.value = { name: 'server', id: row.session.id };
    return undefined;
  }
  edit(row);
  if (row.hasKey) await connect({ resetHostKey: false });
  return undefined;
}

async function cancel(session) {
  if (draftKey() !== serverKey(session.target)) fill(formFor(session.target, session.name));
  route.value = { name: 'form' };
  await act('/api/disconnect', { id: session.id });
}

async function disconnect(session) {
  const others = sessions.value.filter((s) => s.id !== session.id && isLive(s)).length;
  const ok = await askConfirm({
    title: `断开「${session.name || session.target.host}」？`,
    body: ['这一台的工作台和打开的隧道都会关掉。服务器上的工作区不受影响，继续运行。', ...(others ? ['别的服务器不受影响。'] : [])],
    ok: '断开',
    danger: true,
  });
  if (!ok) return;
  home();
  await act('/api/disconnect', { id: session.id });
}

async function forget() {
  const ok = await askConfirm({ title: '忘记这台服务器？', body: ['删掉这台电脑上记的地址、指纹和免密码钥匙。', '服务器本身不受影响。如果想连服务器上的钥匙记录一起删掉，先连上它，在「免密码」那一行点「管理」。'], ok: '忘记', danger: true });
  if (!ok) return;
  home();
  await act('/api/forget', { host: draft.host, port: Number(draft.port), user: draft.user });
}

async function quit() {
  const count = sessions.value.filter(isLive).length;
  const ok = await askConfirm({
    title: '退出程序？',
    body: [count ? `${count > 1 ? `${count} 台服务器的` : ''}连接会断开，工作台打不开了。服务器上的工作区不受影响。` : '下次要用，重新运行启动命令就行。'],
    ok: '退出',
    danger: count > 0,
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
      <button type="button" class="logo" data-test="home" @click="home">
        <img src="/favicon.svg" alt="" width="32" height="32" />
        <span>连接工作台</span>
      </button>
      <span class="grow" />
      <AppMenu v-if="state && !quitDone && !fatal" :version="state.version" :has-promo="hasPromo" @quit="quit" @promo="showPromo" />
    </header>

    <main class="main">
      <Transition name="page" mode="out-in" appear>
        <div :key="viewKey" class="view" :data-view="view">
          <section v-if="view === 'quit'" class="page center-page">
            <div class="big-mark ok"><AppIcon name="check" /></div>
            <h1 class="title">已退出。可以关掉这个网页和黑窗口了。</h1>
          </section>
          <section v-else-if="view === 'fatal'" class="page center-page">
            <div class="big-mark warn"><AppIcon name="warn" /></div>
            <h1 class="title">打不开</h1>
            <p class="lead sm">{{ fatal }}</p>
          </section>
          <WelcomeView v-else-if="view === 'welcome'" :has-promo="hasPromo" @start="newServer" @need="showPromo" />
          <ServerList v-else-if="view === 'list'" :rows="rows" :has-promo="hasPromo" @open="openRow" @edit="edit" @add="newServer" @need="showPromo" />
          <template v-else-if="view !== 'loading'">
            <div class="back-row" :class="{ wide: view === 'promo' }"><button type="button" class="back" data-test="back" @click="home"><AppIcon name="chevron" class="rot-back" />{{ rows.length ? '我的服务器' : '返回' }}</button></div>
            <ConnectView v-if="view === 'form'" :draft="draft" :multi="rows.some((row) => row !== saved)" :saved="!!saved" :has-key="!!saved?.hasKey" :busy="busy" @submit="connect" @forget="forget" />
            <PromoView v-else-if="view === 'promo'" :promo="state.promo" @bought="newServer" />
            <ProgressView
              v-else-if="view === 'progress' && current"
              :session="current"
              @confirm="(fingerprint) => act('/api/confirm', { id: current.id, fingerprint })"
              @switch="act('/api/switch', { id: current.id })"
              @cancel="cancel(current)"
            />
            <WorkbenchView
              v-else-if="view === 'workbench' && current"
              :session="current"
              @disconnect="disconnect(current)"
              @retry="act('/api/retry', { id: current.id })"
              @password="(password) => act('/api/password', { id: current.id, password })"
              @keys="showKeys = true"
            />
          </template>
        </div>
      </Transition>
    </main>
  </div>
  <KeysDialog v-if="showKeys && view === 'workbench' && current" :id="current.id" @close="showKeys = false" />
  <ConfirmDialog />
  <ToastHost />
</template>
