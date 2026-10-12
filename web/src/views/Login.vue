<template>
  <div class="auth-page">
    <form class="auth-card" @submit.prevent="submit">
      <h1>登录 TSMusicBot</h1>
      <label>
        <span>用户名</span>
        <input v-model="username" type="text" autocomplete="username" autofocus required />
      </label>
      <label>
        <span>密码</span>
        <input v-model="password" type="password" autocomplete="current-password" required />
      </label>
      <div v-if="turnstileRequired" class="turnstile-box">
        <TurnstileWidget
          ref="turnstileRef"
          :site-key="session.turnstileSiteKey.value"
          action="login"
          :theme="playerStore.theme"
          @token="onTurnstileToken"
          @expired="onTurnstileExpired"
          @error="onTurnstileError"
        />
      </div>
      <p v-if="error" class="auth-error">{{ error }}</p>
      <button type="submit" :disabled="loading || (turnstileRequired && !turnstileToken)">
        {{ loading ? '登录中…' : '登录' }}
      </button>
    </form>
    <button
      v-if="session.guestAllowed.value"
      type="button"
      class="guest-btn"
      :disabled="loading || (turnstileRequired && !turnstileToken)"
      @click="enterAsGuest"
    >
      以游客身份进入
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSession } from '../composables/useSession.js';
import { usePlayerStore } from '../stores/player.js';
import TurnstileWidget from '../components/TurnstileWidget.vue';

const username = ref('');
const password = ref('');
const error = ref('');
const loading = ref(false);
const turnstileToken = ref('');
const turnstileRef = ref<InstanceType<typeof TurnstileWidget> | null>(null);
const router = useRouter();
const route = useRoute();
const session = useSession();
const playerStore = usePlayerStore();

const turnstileRequired = computed(
  () => session.turnstileEnabled.value && Boolean(session.turnstileSiteKey.value),
);

function onTurnstileToken(token: string) {
  turnstileToken.value = token;
  if (error.value === '请先完成人机验证') {
    error.value = '';
  }
}

function onTurnstileExpired() {
  turnstileToken.value = '';
}

function onTurnstileError(msg: string) {
  turnstileToken.value = '';
  error.value = msg;
}

function resetTurnstile() {
  turnstileToken.value = '';
  turnstileRef.value?.reset();
}

onMounted(() => {
  void session.refreshNeedsSetup();
});

async function submit() {
  if (turnstileRequired.value && !turnstileToken.value) {
    error.value = '请先完成人机验证';
    return;
  }
  error.value = '';
  loading.value = true;
  try {
    await session.login(
      username.value,
      password.value,
      turnstileRequired.value ? turnstileToken.value : undefined,
    );
    const rawNext = typeof route.query.next === 'string' ? route.query.next : '/';
    const next = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';
    router.replace(next);
  } catch (e) {
    error.value = (e as Error).message;
    if (turnstileRequired.value) resetTurnstile();
  } finally {
    loading.value = false;
  }
}

async function enterAsGuest() {
  if (turnstileRequired.value && !turnstileToken.value) {
    error.value = '请先完成人机验证';
    return;
  }
  error.value = '';
  loading.value = true;
  try {
    await session.continueAsGuest(
      turnstileRequired.value ? turnstileToken.value : undefined,
    );
    const rawNext = typeof route.query.next === 'string' ? route.query.next : '/';
    const next = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';
    router.replace(next);
  } catch (e) {
    error.value = (e as Error).message;
    if (turnstileRequired.value) resetTurnstile();
  } finally {
    loading.value = false;
  }
}
</script>

<style scoped lang="scss">
.auth-page {
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: calc(var(--navbar-height) + 24px) 16px 24px;
  background: var(--bg-primary);

  @media (max-width: 768px) {
    padding-bottom: calc(var(--mobile-tabbar-height, 60px) + env(safe-area-inset-bottom, 0px) + 24px);
  }
}
.auth-card {
  width: 380px;
  max-width: calc(100vw - 32px);
  padding: 32px;
  background: var(--bg-secondary);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 16px;
  box-shadow: var(--shadow-dropdown);
}
.auth-card h1 { margin: 0 0 8px; font-size: 20px; color: var(--text-primary); }
.auth-card label { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: var(--text-secondary); }
.auth-card input {
  height: 36px; padding: 0 10px; border-radius: var(--radius-sm);
  background: var(--bg-primary); color: var(--text-primary); border: 1px solid var(--border-color);
}
.auth-card button[type="submit"] {
  height: 38px; border-radius: var(--radius-sm); border: 0;
  background: var(--color-primary); color: var(--color-on-primary); font-weight: 500; cursor: pointer;
}
.auth-card button[type="submit"]:disabled { opacity: 0.6; cursor: not-allowed; }
.turnstile-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.auth-error { color: #e26a6a; font-size: 13px; margin: 0; }
.guest-btn {
  width: 380px; max-width: calc(100vw - 32px); height: 38px; margin-top: 8px; border-radius: var(--radius-sm);
  background: transparent; color: var(--text-secondary);
  border: 1px solid var(--border-color); cursor: pointer;
}
.guest-btn:hover:not(:disabled) { color: var(--text-primary); }
.guest-btn:disabled { opacity: 0.6; cursor: not-allowed; }
</style>
