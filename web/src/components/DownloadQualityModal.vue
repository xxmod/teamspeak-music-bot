<template>
  <div v-if="modal.open && modal.song" class="edit-modal-overlay" @click.self="close">
    <div class="edit-modal" role="dialog" aria-modal="true" aria-labelledby="download-modal-title">
      <h3 id="download-modal-title" class="modal-title">选择下载音质</h3>

      <div class="form-group">
        <div class="song-info-box">
          <CoverArt :url="modal.song.coverUrl" :size="44" :radius="8" />
          <div class="song-meta">
            <div class="song-title-row">
              <span class="song-title" :title="modal.song.name">{{ modal.song.name }}</span>
              <span class="platform-badge" :class="`badge-${modal.song.platform}`">
                {{ platformLabel(modal.song.platform) }}
              </span>
            </div>
            <div class="song-artist" :title="modal.song.artist">{{ modal.song.artist || '未知歌手' }}</div>
          </div>
        </div>
      </div>

      <div class="form-group">
        <label>音质档位（若平台无所选高音质，将自动降级为可用最高完整音质）</label>
        <div class="quality-list">
          <button
            v-for="opt in DOWNLOAD_QUALITY_OPTIONS"
            :key="opt.value"
            type="button"
            class="quality-item"
            :class="{ active: selectedQuality === opt.value }"
            :disabled="modal.loading"
            @click="selectedQuality = opt.value"
            @dblclick="!modal.loading && confirmDownload(opt.value)"
          >
            <div class="quality-left">
              <span class="quality-radio">
                <Icon :icon="selectedQuality === opt.value ? 'mdi:radiobox-marked' : 'mdi:radiobox-blank'" />
              </span>
              <span class="quality-name">{{ opt.label }}</span>
            </div>
            <span class="quality-desc">{{ opt.desc }}</span>
          </button>
        </div>
      </div>

      <label class="remember-row">
        <input v-model="rememberChoice" type="checkbox" :disabled="modal.loading" />
        <span>记住偏好</span>
      </label>

      <div class="modal-actions">
        <button type="button" class="btn-secondary" :disabled="modal.loading" @click="close">取消</button>
        <button
          type="button"
          class="btn-primary"
          :disabled="modal.loading"
          @click="confirmDownload(selectedQuality)"
        >
          <Icon v-if="modal.loading" icon="mdi:loading" class="spin" />
          {{ modal.loading ? '准备中...' : '开始下载' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { Icon } from '@iconify/vue';
import { usePlayerStore } from '../stores/player.js';
import {
  DOWNLOAD_QUALITY_OPTIONS,
  clearRememberedDownloadQuality,
  normalizeQualityForDownload,
  rememberedDownloadQuality,
  setRememberedDownloadQuality,
  type DownloadQualityValue,
} from '../composables/useDownloadPreference.js';
import CoverArt from './CoverArt.vue';

const store = usePlayerStore();
const modal = computed(() => store.downloadModal);

const selectedQuality = ref<DownloadQualityValue>('exhigh');
const rememberChoice = ref(false);

watch(
  () => modal.value.open,
  (open) => {
    if (!open || !modal.value.song) return;
    const remembered = rememberedDownloadQuality.value;
    if (remembered) {
      selectedQuality.value = remembered;
      rememberChoice.value = true;
    } else {
      selectedQuality.value = normalizeQualityForDownload(
        store.platformQuality[modal.value.song.platform],
      );
      rememberChoice.value = false;
    }
  },
  { immediate: true },
);

function platformLabel(platform: string): string {
  if (platform === 'qq') return 'QQ';
  if (platform === 'kugou') return '酷狗';
  return '网易云';
}

function close() {
  store.closeDownloadModal();
}

async function confirmDownload(quality: DownloadQualityValue) {
  const song = modal.value.song;
  if (!song || modal.value.loading) return;
  if (rememberChoice.value) {
    setRememberedDownloadQuality(quality);
  } else {
    clearRememberedDownloadQuality();
  }
  await store.executeDownload(song, quality);
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && modal.value.open && !modal.value.loading) {
    close();
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<style lang="scss" scoped>
.edit-modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
}

.edit-modal {
  background: var(--bg-secondary);
  border-radius: var(--radius-lg);
  padding: 28px;
  width: 460px;
  max-width: 92vw;
  max-height: 86vh;
  display: flex;
  flex-direction: column;
}

.modal-title {
  font-size: 20px;
  font-weight: 700;
  margin-bottom: 18px;
  color: var(--text-primary);
}

.form-group {
  margin-bottom: 16px;
  display: flex;
  flex-direction: column;
  min-height: 0;

  label {
    display: block;
    font-size: 12px;
    font-weight: 600;
    margin-bottom: 8px;
    opacity: 0.7;
    color: var(--text-primary);
  }
}

.song-info-box {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  background: var(--hover-bg);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);

  .song-meta {
    flex: 1;
    min-width: 0;
  }

  .song-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    margin-bottom: 2px;
  }

  .song-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .song-artist {
    font-size: 12px;
    color: var(--text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

.platform-badge {
  flex-shrink: 0;
  font-size: var(--fs-micro);
  font-weight: var(--fw-semi);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  line-height: 1.4;
}

.badge-netease {
  background: var(--brand-netease-15);
  color: var(--brand-netease);
}

.badge-qq {
  background: var(--brand-qq-15);
  color: var(--brand-qq);
}

.badge-kugou {
  background: var(--brand-kugou-12);
  color: var(--brand-kugou);
}

.quality-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
  padding-right: 4px;
}

.quality-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 10px 14px;
  background: var(--hover-bg);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  cursor: pointer;
  color: var(--text-primary);
  text-align: left;
  transition: all var(--transition-fast);

  &:hover:not(:disabled) {
    border-color: var(--color-primary);
  }

  &.active {
    border-color: var(--color-primary);
    background: var(--color-primary-15, rgba(0, 161, 214, 0.15));

    .quality-radio,
    .quality-name {
      color: var(--color-primary);
      font-weight: 600;
    }
  }

  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
}

.quality-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.quality-radio {
  display: flex;
  align-items: center;
  font-size: 16px;
  color: var(--text-tertiary);
}

.quality-name {
  font-size: 13px;
}

.quality-desc {
  font-size: 12px;
  color: var(--text-secondary);
}

.remember-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  margin-bottom: 16px;
  user-select: none;

  input {
    margin-top: 2px;
    accent-color: var(--color-primary);
  }
}

.modal-actions {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
}

.btn-primary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 10px 20px;
  background: var(--color-primary);
  color: white;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  border: none;
  cursor: pointer;
  transition: transform var(--transition-fast);

  &:hover:not(:disabled) {
    transform: scale(1.02);
  }
  &:active:not(:disabled) {
    transform: scale(0.98);
  }
  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.btn-secondary {
  padding: 10px 20px;
  background: var(--hover-bg);
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  border: none;
  cursor: pointer;
  transition: opacity var(--transition-fast);

  &:hover:not(:disabled) {
    opacity: 0.8;
  }
  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
