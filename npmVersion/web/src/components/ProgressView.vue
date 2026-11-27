<script setup>
import { computed } from 'vue';
import StepsBar from './StepsBar.vue';

const props = defineProps({ session: { type: Object, required: true } });
defineEmits(['confirm', 'cancel', 'switch']);

const steps = computed(() => [
  { id: 'probe', name: '连接服务器' },
  { id: 'fingerprint', name: '核对服务器指纹' },
  { id: 'login', name: '登录' },
  { id: 'ports', name: '打开工作台' },
  ...(props.session.savingKey ? [{ id: 'key', name: '设置下次免密码' }] : []),
]);
const at = computed(() => {
  const index = steps.value.findIndex((step) => step.id === props.session.step);
  return index < 0 ? steps.value.length : index;
});
const asking = computed(() => props.session.phase === 'confirm');
const name = computed(() => props.session.name || props.session.target.host);
</script>

<template>
  <section class="page">
    <StepsBar :at="2" />

    <div v-if="session.phase === 'conflict'" class="card confirm-card" data-test="conflict-card">
      <h2 class="title">要切换到「{{ name }}」吗？</h2>
      <p class="hint">它和现在连着的「{{ session.conflict.name }}」用的是同一组端口（端口组 {{ session.conflict.group }}），你电脑上同一时间只能连其中一台。</p>
      <p class="hint">想两台同时用，请管理员给其中一台换一个端口组。</p>
      <div class="btn-row">
        <button type="button" class="btn primary xl grow2" data-test="switch" @click="$emit('switch')">断开「{{ session.conflict.name }}」，连这台</button>
        <button type="button" class="btn ghost xl grow1" data-test="cancel" @click="$emit('cancel')">取消</button>
      </div>
    </div>

    <div v-else-if="asking" class="card confirm-card" data-test="fingerprint-card">
      <h2 class="title">第一次连接这台服务器</h2>
      <p class="hint">请把下面这串指纹和管理员给你的核对一下。一致才继续，密码还没有发出去。</p>
      <p class="fp-box" data-test="fingerprint">{{ session.fingerprint }}</p>
      <p class="hint">管理员在服务器上执行 <code class="sel">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> 能看到它。</p>
      <div class="btn-row">
        <button type="button" class="btn primary xl grow2" data-test="confirm-fingerprint" @click="$emit('confirm', session.fingerprint)">一致，继续</button>
        <button type="button" class="btn ghost xl grow1" data-test="cancel" @click="$emit('cancel')">取消</button>
      </div>
    </div>

    <template v-else>
      <div class="spinner huge" aria-hidden="true" />
      <h2 class="headline">正在连接 {{ name }}</h2>
      <ol class="card progress" data-test="progress">
        <li v-for="(step, i) in steps" :key="step.id" :class="{ done: i < at, now: i === at }">
          <span class="progress-dot"><span v-if="i === at" class="spinner sm" /><template v-else-if="i < at">✓</template></span>{{ step.name }}
        </li>
      </ol>
      <p v-if="session.note" class="hint center note" data-test="note">{{ session.note }}</p>
      <button type="button" class="linkbtn quiet center-block" data-test="cancel" @click="$emit('cancel')">取消</button>
    </template>
  </section>
</template>
