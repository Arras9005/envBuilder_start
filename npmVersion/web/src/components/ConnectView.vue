<script setup>
import { computed, nextTick, onMounted, ref } from 'vue';
import { splitTarget } from '../api.js';
import { askConfirm } from '../composables/confirm.js';
import { noFill } from '../inputs.js';
import AppIcon from './AppIcon.vue';
import SecretInput from './SecretInput.vue';
import StepsBar from './StepsBar.vue';

/** 表单内容放在 App 里：没连上退回来时，填过的都还在 */
/** multi：除了表单里这台，还有别的服务器 */
const props = defineProps({ draft: { type: Object, required: true }, multi: Boolean, saved: Boolean, hasKey: Boolean, busy: Boolean });
const emit = defineEmits(['submit', 'forget']);

const d = props.draft;
const hostInput = ref(null);
const passwordInput = ref(null);
// 打开表单时定下来，打字过程中版面不跳
const multi = props.multi;
const advanced = ref(d.group !== 'auto' || (!multi && !!d.name));

/** 服务器指纹和记录的对不上：要用户明确说「服务器重装过」才重新确认 */
const changed = computed(() => (d.error?.kind === 'hostkey-mismatch' || d.error?.kind === 'hostkey' ? d.error : null));

onMounted(async () => {
  await nextTick();
  if (!d.host) hostInput.value?.focus();
  else if (!d.password) passwordInput.value?.focus();
});

/** 粘贴 root@1.2.3.4:2222 这类写法时，自动拆到三个框里 */
function split() {
  const target = splitTarget(d.host);
  d.host = target.host;
  if (target.port !== null) d.port = String(target.port);
  if (target.user !== null) d.user = target.user;
}

function problem() {
  split();
  if (!d.host) return '请填服务器地址';
  const port = Number(d.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'SSH 端口是 1 到 65535 的数字，不知道就填 22';
  if (!d.user.trim()) return '请填 SSH 用户名，一般是 root';
  if (!d.password && !props.hasKey) return '请填密码';
  return null;
}

function submit(resetHostKey = false) {
  const message = problem();
  if (message) {
    d.error = { message };
    return;
  }
  emit('submit', { resetHostKey });
}

async function trustAgain() {
  const ok = await askConfirm({
    title: '服务器重装过？',
    body: ['只有在向管理员确认服务器刚重装过之后才继续。否则可能有人在冒充这台服务器。', '下一步会显示新的指纹，请核对后再确认。'],
    ok: '确认重装过，继续',
    danger: true,
  });
  if (ok) submit(true);
}

/** 在输入框里按回车就提交；焦点在按钮上时回车本身会触发点击 */
function onEnter(event) {
  if (event.target?.tagName === 'BUTTON' || event.isComposing) return;
  submit();
}
</script>

<template>
  <section class="page">
    <StepsBar :at="1" />

    <!-- 加第二台起，这句话用户见过了；位置留给备注名 -->
    <div v-if="!multi" class="trust">
      <span class="trust-ic"><AppIcon name="shield" /></span>
      <div>
        <p class="trust-title">密码只在你这台电脑上使用</p>
        <p class="trust-sub">从你的电脑直接登录服务器，不保存密码，也不上传到任何地方</p>
      </div>
    </div>

    <!-- 不用 <form>：浏览器看到表单提交会弹「要保存密码吗」 -->
    <div class="card form" @input="d.error = null" @keydown.enter="onEnter">
      <label v-if="multi" class="field">
        <span class="field-label">备注名<small class="optional">选填，方便区分几台服务器</small></span>
        <input v-model="d.name" v-bind="noFill" class="input" data-test="name" maxlength="40" placeholder="例如 香港那台" />
      </label>

      <div class="field-row main-side">
        <label class="field">
          <span class="field-label">服务器地址</span>
          <input ref="hostInput" v-model="d.host" v-bind="noFill" class="input" data-test="host" placeholder="例如 203.0.113.10" @blur="split" />
        </label>
        <label class="field">
          <span class="field-label">SSH 端口</span>
          <input v-model="d.port" v-bind="noFill" class="input" data-test="port" inputmode="numeric" />
        </label>
      </div>

      <div class="field-row main-side">
        <label class="field">
          <span class="field-label">{{ d.user && d.user !== 'root' ? `${d.user} 的密码` : 'root 密码' }}</span>
          <SecretInput ref="passwordInput" v-model="d.password" test-id="password" :placeholder="hasKey ? '已开启免密码，可以不填' : '管理员给的密码'" />
        </label>
        <label class="field">
          <span class="field-label">SSH 用户名</span>
          <input v-model="d.user" v-bind="noFill" class="input" data-test="user" />
        </label>
      </div>

      <div v-if="advanced" :class="{ 'field-row': !multi }">
        <label v-if="!multi" class="field">
          <span class="field-label">备注名<small class="optional">选填</small></span>
          <input v-model="d.name" v-bind="noFill" class="input" data-test="name" maxlength="40" placeholder="例如 香港那台" />
        </label>
        <label class="field">
          <span class="field-label">端口组</span>
          <select v-model="d.group" class="input" data-test="group">
            <option value="auto">自动识别（推荐）</option>
            <option v-for="g in [0, 1, 2, 3]" :key="g" :value="String(g)">{{ g }} 组（工作台端口 {{ 6779 + 1000 * g }}）</option>
          </select>
        </label>
      </div>

      <div class="remember">
        <div class="check-row">
          <label class="check">
            <input v-model="d.remember" type="checkbox" data-test="remember" />
            <span>记住这台服务器，下次不用输密码</span>
          </label>
          <button v-if="!advanced" type="button" class="linkbtn quiet" data-test="advanced" @click="advanced = true">高级设置</button>
        </div>
        <label v-if="d.remember && (d.password || !hasKey)" class="key-name">
          <span>在服务器上放一把只能打开工作台的钥匙，记作</span>
          <input v-model="d.computerName" v-bind="noFill" data-test="computer-name" maxlength="40" aria-label="这台电脑的名字" />
        </label>
      </div>

      <Transition name="fade">
        <div v-if="d.error" class="tip bad" role="alert" data-test="form-error">
          <span class="tip-ic">!</span>
          <div v-if="changed">
            <b>服务器的指纹和以前记录的不一样，已停止连接，密码没有发出去。</b>
            <p v-if="changed.expected" class="fp-line">以前：<span class="fp">{{ changed.expected }}</span></p>
            <p v-if="changed.seen" class="fp-line">现在：<span class="fp">{{ changed.seen }}</span></p>
            <button type="button" class="linkbtn danger" data-test="trust-again" @click="trustAgain">服务器重装过，重新确认指纹</button>
          </div>
          <div v-else>
            <span class="pre">{{ d.error.message }}</span>
            <p v-if="d.error.hint">{{ d.error.hint }}</p>
          </div>
        </div>
      </Transition>

      <button type="button" class="btn primary xl block" data-test="connect" :disabled="busy" @click="submit()">连接</button>
    </div>

    <div v-if="saved" class="quiet-links">
      <button type="button" class="linkbtn quiet" data-test="forget" @click="$emit('forget')">忘记这台服务器</button>
    </div>
  </section>
</template>
