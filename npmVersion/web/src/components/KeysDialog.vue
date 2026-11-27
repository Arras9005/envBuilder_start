<script setup>
/** 查看、撤销服务器上能免密码登录的电脑。要服务器密码；密码只在这个框开着的时候留在内存里。 */
import { nextTick, onMounted, ref } from 'vue';
import { api } from '../api.js';
import { askConfirm } from '../composables/confirm.js';
import { showToast } from '../composables/toast.js';
import SecretInput from './SecretInput.vue';

/** id：哪个连接 */
const props = defineProps({ id: { type: Number, required: true } });
const emit = defineEmits(['close']);
const dialog = ref(null);
const password = ref('');
const needPassword = ref(false);
const keys = ref(null);
const error = ref('');
const busy = ref(false);

async function call(path, body = {}) {
  busy.value = true;
  error.value = '';
  const result = await api(path, { id: props.id, ...body, ...(password.value ? { password: password.value } : {}) });
  busy.value = false;
  if (result.ok) {
    keys.value = result.data.keys;
    needPassword.value = false;
    return true;
  }
  if (result.code === 'NEED_PASSWORD') needPassword.value = true;
  else error.value = result.message;
  return false;
}

onMounted(async () => {
  await nextTick();
  dialog.value.showModal();
  call('/api/keys');
});

function look() {
  if (password.value) call('/api/keys');
}

async function revoke(entry) {
  const ok = await askConfirm({
    title: entry ? `撤销「${entry.name}」？` : '撤销全部电脑？',
    body: [
      entry?.mine ? '这台电脑下次连接要重新输密码。' : '撤销掉的电脑会马上断开，不能再免密码连接。',
      '注意：它如果还知道服务器密码，仍然能用密码登录。要彻底收回权限，再把密码改掉。',
    ],
    ok: '撤销',
    danger: true,
  });
  if (ok && await call('/api/keys/revoke', { revoke: entry ? entry.id : 'all' })) showToast('已撤销');
}
</script>

<template>
  <dialog ref="dialog" class="dlg keys-dlg" data-test="keys-dialog" @cancel.prevent="emit('close')">
    <h2>能免密码连接的电脑</h2>
    <p>改服务器密码<b>不会</b>让这些钥匙失效。要收回某台电脑的权限，在这里撤销。</p>

    <div v-if="needPassword" class="form keys-password" @keydown.enter="look">
      <p>查看和撤销要输一次服务器密码。</p>
      <SecretInput v-model="password" test-id="keys-password" placeholder="服务器密码" />
      <button type="button" class="btn primary" data-test="keys-look" :disabled="!password || busy" @click="look">查看</button>
    </div>
    <ul v-else-if="keys?.length" class="keys-list" data-test="keys-list">
      <li v-for="entry in keys" :key="entry.id">
        <span class="grow">
          <span class="keys-name">{{ entry.name }}<span v-if="entry.mine" class="soft-badge">这台电脑</span></span>
          <span class="hint">{{ entry.added }} 开启</span>
        </span>
        <button type="button" class="linkbtn danger" data-test="revoke" :disabled="busy" @click="revoke(entry)">撤销</button>
      </li>
    </ul>
    <p v-else-if="keys" data-test="keys-empty">现在没有任何电脑能免密码连接。</p>
    <p v-else-if="busy" class="keys-loading"><span class="spinner sm" /> 正在查看……</p>

    <div v-if="error" class="tip bad" role="alert" data-test="keys-error"><span class="tip-ic">!</span><div>{{ error }}</div></div>

    <div class="dlg-foot">
      <button v-if="!needPassword && keys?.length > 1" type="button" class="linkbtn danger grow-left" data-test="revoke-all" :disabled="busy" @click="revoke(null)">全部撤销</button>
      <button type="button" class="btn ghost" data-test="keys-close" @click="emit('close')">关闭</button>
    </div>
  </dialog>
</template>
