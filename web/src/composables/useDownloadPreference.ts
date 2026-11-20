import { ref } from 'vue';

export type DownloadQualityValue =
  | 'standard'
  | 'higher'
  | 'exhigh'
  | 'lossless'
  | 'hires'
  | 'jymaster';

export interface DownloadQualityOption {
  value: DownloadQualityValue;
  label: string;
  desc: string;
}

export const DOWNLOAD_QUALITY_OPTIONS: DownloadQualityOption[] = [
  { value: 'standard', label: '标准', desc: '128kbps MP3' },
  { value: 'higher', label: '较高', desc: '192kbps MP3' },
  { value: 'exhigh', label: '极高', desc: '320kbps MP3' },
  { value: 'lossless', label: '无损', desc: 'FLAC' },
  { value: 'hires', label: 'Hi-Res', desc: '高解析度' },
  { value: 'jymaster', label: '超清母带', desc: '最高质量' },
];

export const DOWNLOAD_QUALITY_STORAGE_KEY = 'tsmusicbot.downloadQualityPref';

const VALID_QUALITY_SET = new Set<string>(DOWNLOAD_QUALITY_OPTIONS.map((o) => o.value));

const KUGOU_ALIAS_MAP: Record<string, DownloadQualityValue> = {
  '128': 'standard',
  '320': 'exhigh',
  flac: 'lossless',
  high: 'hires',
};

function getSafeStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

export function isValidDownloadQualityValue(q: unknown): q is DownloadQualityValue {
  return typeof q === 'string' && VALID_QUALITY_SET.has(q);
}

export function normalizeQualityForDownload(raw?: string): DownloadQualityValue {
  if (!raw) return 'exhigh';
  if (isValidDownloadQualityValue(raw)) return raw;
  return KUGOU_ALIAS_MAP[raw] ?? 'exhigh';
}

export function downloadQualityLabel(q: string): string {
  const opt = DOWNLOAD_QUALITY_OPTIONS.find((o) => o.value === q);
  return opt ? `${opt.label} (${opt.desc})` : q;
}

function readStoredQuality(): DownloadQualityValue | null {
  const storage = getSafeStorage();
  if (!storage) return null;
  try {
    const val = storage.getItem(DOWNLOAD_QUALITY_STORAGE_KEY);
    return isValidDownloadQualityValue(val) ? val : null;
  } catch {
    return null;
  }
}

export const rememberedDownloadQuality = ref<DownloadQualityValue | null>(readStoredQuality());

export function loadRememberedDownloadQuality(): DownloadQualityValue | null {
  const val = readStoredQuality();
  rememberedDownloadQuality.value = val;
  return val;
}

export function setRememberedDownloadQuality(q: string): void {
  if (!isValidDownloadQualityValue(q)) return;
  rememberedDownloadQuality.value = q;
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.setItem(DOWNLOAD_QUALITY_STORAGE_KEY, q);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function clearRememberedDownloadQuality(): void {
  rememberedDownloadQuality.value = null;
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.removeItem(DOWNLOAD_QUALITY_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
