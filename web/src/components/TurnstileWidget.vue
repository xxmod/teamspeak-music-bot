<template>
  <div class="turnstile-wrapper">
    <div ref="containerRef" class="turnstile-container" />
    <div v-if="loading && !loadFailed" class="turnstile-status">正在加载人机验证…</div>
    <div v-if="loadFailed" class="turnstile-error">
      <span>人机验证组件加载失败，请检查网络连接</span>
      <button type="button" class="turnstile-retry" @click="reloadWidget">重试加载</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';

interface TurnstileRenderOptions {
  sitekey: string;
  action?: string;
  theme?: 'light' | 'dark' | 'auto';
  size?: 'normal' | 'compact' | 'flexible';
  language?: string;
  callback?: (token: string) => void;
  'expired-callback'?: () => void;
  'error-callback'?: (code?: string) => void;
}

interface TurnstileApi {
  render(container: HTMLElement, options: TurnstileRenderOptions): string;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

const TURNSTILE_SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let scriptLoadPromise: Promise<TurnstileApi> | null = null;

function getTurnstileApi(): TurnstileApi | null {
  const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
  return api && typeof api.render === 'function' ? api : null;
}

function loadTurnstileScript(): Promise<TurnstileApi> {
  const existing = getTurnstileApi();
  if (existing) return Promise.resolve(existing);
  if (scriptLoadPromise) return scriptLoadPromise;

  scriptLoadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const prevScript = document.querySelector<HTMLScriptElement>('script[data-cf-turnstile="1"]');
    if (prevScript) {
      prevScript.remove();
    }

    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.dataset.cfTurnstile = '1';

    let settled = false;
    const timeout = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      script.remove();
      scriptLoadPromise = null;
      reject(new Error('Turnstile script load timeout'));
    }, 15_000);

    script.addEventListener('load', () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      const api = getTurnstileApi();
      if (api) {
        resolve(api);
      } else {
        script.remove();
        scriptLoadPromise = null;
        reject(new Error('Turnstile API unavailable'));
      }
    });

    script.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      script.remove();
      scriptLoadPromise = null;
      reject(new Error('Failed to load Turnstile script'));
    });

    document.head.appendChild(script);
  });

  return scriptLoadPromise;
}

const props = withDefaults(
  defineProps<{
    siteKey: string;
    action?: string;
    theme?: 'light' | 'dark' | 'auto';
  }>(),
  {
    action: 'login',
    theme: 'dark',
  },
);

const emit = defineEmits<{
  token: [value: string];
  expired: [];
  error: [message: string];
}>();

const containerRef = ref<HTMLElement | null>(null);
const loading = ref(true);
const loadFailed = ref(false);

let widgetId: string | null = null;
let unmounted = false;
let renderGeneration = 0;

function cleanupWidget() {
  const api = getTurnstileApi();
  if (api && widgetId !== null) {
    try {
      api.remove(widgetId);
    } catch {
      // Ignore cleanup errors if DOM already cleared.
    }
  }
  widgetId = null;
}

async function renderWidget() {
  const gen = ++renderGeneration;
  if (!props.siteKey) return;
  loading.value = true;
  loadFailed.value = false;
  cleanupWidget();

  try {
    const api = await loadTurnstileScript();
    if (unmounted || gen !== renderGeneration || !containerRef.value) return;

    widgetId = api.render(containerRef.value, {
      sitekey: props.siteKey,
      action: props.action,
      theme: props.theme,
      size: 'flexible',
      language: 'zh-cn',
      callback: (token: string) => {
        if (!unmounted) emit('token', token);
      },
      'expired-callback': () => {
        if (!unmounted) emit('expired');
      },
      'error-callback': () => {
        if (!unmounted) emit('error', '人机验证校验出错，请点击重试');
      },
    });
    loading.value = false;
  } catch {
    if (unmounted || gen !== renderGeneration) return;
    loading.value = false;
    loadFailed.value = true;
    emit('error', '无法加载人机验证组件，请检查网络或代理设置');
  }
}

function reset() {
  const api = getTurnstileApi();
  if (api && widgetId !== null) {
    try {
      api.reset(widgetId);
    } catch {
      void renderWidget();
    }
  }
}

function reloadWidget() {
  scriptLoadPromise = null;
  void renderWidget();
}

watch(
  [() => props.siteKey, () => props.theme],
  () => {
    emit('expired');
    void renderWidget();
  },
);

onMounted(() => {
  void renderWidget();
});

onBeforeUnmount(() => {
  unmounted = true;
  cleanupWidget();
});

defineExpose({ reset });
</script>

<style scoped lang="scss">
.turnstile-wrapper {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}

.turnstile-container {
  min-height: 65px;
  width: 100%;
}

.turnstile-status {
  font-size: 12px;
  color: var(--text-tertiary);
  text-align: center;
}

.turnstile-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid rgba(226, 106, 106, 0.35);
  background: rgba(226, 106, 106, 0.08);
  color: #e26a6a;
  font-size: 12px;
}

.turnstile-retry {
  flex-shrink: 0;
  padding: 4px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid rgba(226, 106, 106, 0.5);
  background: transparent;
  color: #e26a6a;
  font-size: 12px;
  cursor: pointer;

  &:hover {
    background: rgba(226, 106, 106, 0.14);
  }
}
</style>
