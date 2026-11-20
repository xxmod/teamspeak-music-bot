import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DOWNLOAD_QUALITY_OPTIONS,
  DOWNLOAD_QUALITY_STORAGE_KEY,
  clearRememberedDownloadQuality,
  downloadQualityLabel,
  isValidDownloadQualityValue,
  loadRememberedDownloadQuality,
  normalizeQualityForDownload,
  rememberedDownloadQuality,
  setRememberedDownloadQuality,
} from './useDownloadPreference.js';

function makeMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('useDownloadPreference', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeMockStorage());
    clearRememberedDownloadQuality();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes the 6 download quality tiers', () => {
    expect(DOWNLOAD_QUALITY_OPTIONS.map((o) => o.value)).toEqual([
      'standard',
      'higher',
      'exhigh',
      'lossless',
      'hires',
      'jymaster',
    ]);
  });

  it('normalizes standard and kugou quality aliases', () => {
    expect(normalizeQualityForDownload('lossless')).toBe('lossless');
    expect(normalizeQualityForDownload('128')).toBe('standard');
    expect(normalizeQualityForDownload('320')).toBe('exhigh');
    expect(normalizeQualityForDownload('flac')).toBe('lossless');
    expect(normalizeQualityForDownload('high')).toBe('hires');
    expect(normalizeQualityForDownload('unknown')).toBe('exhigh');
    expect(normalizeQualityForDownload(undefined)).toBe('exhigh');
  });

  it('validates and formats download quality labels', () => {
    expect(isValidDownloadQualityValue('jymaster')).toBe(true);
    expect(isValidDownloadQualityValue('128')).toBe(false);
    expect(downloadQualityLabel('lossless')).toBe('无损 (FLAC)');
    expect(downloadQualityLabel('custom')).toBe('custom');
  });

  it('persists, loads, ignores invalid stored values, and clears preference', () => {
    expect(rememberedDownloadQuality.value).toBeNull();

    setRememberedDownloadQuality('lossless');
    expect(rememberedDownloadQuality.value).toBe('lossless');
    expect(globalThis.localStorage.getItem(DOWNLOAD_QUALITY_STORAGE_KEY)).toBe('lossless');

    // Invalid writes are ignored
    setRememberedDownloadQuality('bogus');
    expect(rememberedDownloadQuality.value).toBe('lossless');

    // Reloading reads stored value
    rememberedDownloadQuality.value = null;
    expect(loadRememberedDownloadQuality()).toBe('lossless');
    expect(rememberedDownloadQuality.value).toBe('lossless');

    // Corrupted storage value returns null
    globalThis.localStorage.setItem(DOWNLOAD_QUALITY_STORAGE_KEY, 'invalid-tier');
    expect(loadRememberedDownloadQuality()).toBeNull();

    // Clear removes from storage and reactive ref
    setRememberedDownloadQuality('hires');
    clearRememberedDownloadQuality();
    expect(rememberedDownloadQuality.value).toBeNull();
    expect(globalThis.localStorage.getItem(DOWNLOAD_QUALITY_STORAGE_KEY)).toBeNull();
  });
});
