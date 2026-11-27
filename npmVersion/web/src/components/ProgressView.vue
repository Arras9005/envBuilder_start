<script setup>
import { computed } from 'vue';
import StepsBar from './StepsBar.vue';

const props = defineProps({ session: { type: Object, required: true } });
defineEmits(['confirm', 'cancel']);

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
</script>

<template>
  <section class="page">
    <StepsBar :at="2" />

    <div v-if="asking" class="card confirm-card" data-test="fingerprint-card">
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
      <h2 class="headline">正在连接 {{ session.target.host }}</h2>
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
