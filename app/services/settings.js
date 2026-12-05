import { kvGet, kvSet } from '../db.js';
import { emit } from '../bus.js';

export const ACCENTS = {
  violet: { name: '星紫', accent: '#7c6cff', accent2: '#21d4fd' },
  ocean: { name: '海蓝', accent: '#2f80ff', accent2: '#2fd9c5' },
  sunset: { name: '日落', accent: '#ff6a88', accent2: '#ffb020' },
  forest: { name: '森林', accent: '#2fbf71', accent2: '#9ee84b' }
};

export const DEFAULT_SETTINGS = {
  theme: 'dark',
  accent: 'violet',
  defaultMode: 'custom',
  defaultEncrypted: false,
  segmentSizeMB: 8,
  segmentSizeMinMB: 5,
  segmentSizeMaxMB: 8,
  hlsDuration: 6,
  hlsDurationMin: 4,
  hlsDurationMax: 8,
  concurrency: 2,
  autoUpload: true,
  wifiOnly: false,
  simulateLatency: true,
  cacheLimitMB: 200,
  rememberSession: false,
  autoLockMinutes: 0,
  defaultBackendId: 'local',
  defaultBackendIds: ['local'],
  showHints: true
};

let cached = null;
let mediaQuery = null;
const LOCAL_SETTINGS_KEY = 'zhenku.settings.v1';

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/** 把设置限制在当前允许的范围内，避免旧版本或手动修改留下越界值。 */
export function normalizeSettings(value = {}) {
  const result = { ...DEFAULT_SETTINGS, ...(value || {}) };
  result.segmentSizeMB = clampNumber(result.segmentSizeMB, 1, 200, DEFAULT_SETTINGS.segmentSizeMB);
  result.segmentSizeMinMB = clampNumber(result.segmentSizeMinMB, 1, 200, DEFAULT_SETTINGS.segmentSizeMinMB);
  result.segmentSizeMaxMB = clampNumber(result.segmentSizeMaxMB, 1, 200, DEFAULT_SETTINGS.segmentSizeMaxMB);
  if (result.segmentSizeMaxMB < result.segmentSizeMinMB) {
    result.segmentSizeMaxMB = result.segmentSizeMinMB;
  }
  result.hlsDuration = clampNumber(result.hlsDuration, 1, 1800, DEFAULT_SETTINGS.hlsDuration);
  result.hlsDurationMin = clampNumber(result.hlsDurationMin, 1, 1800, DEFAULT_SETTINGS.hlsDurationMin);
  result.hlsDurationMax = clampNumber(result.hlsDurationMax, 1, 1800, DEFAULT_SETTINGS.hlsDurationMax);
  if (result.hlsDurationMax < result.hlsDurationMin) {
    result.hlsDurationMax = result.hlsDurationMin;
  }
  result.concurrency = clampNumber(result.concurrency, 1, 32, DEFAULT_SETTINGS.concurrency);
  result.cacheLimitMB = clampNumber(result.cacheLimitMB, 0, 10240, DEFAULT_SETTINGS.cacheLimitMB);
  return result;
}

function readLocalSettings() {
  try {
    const raw = localStorage.getItem(LOCAL_SETTINGS_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeLocalSettings(value) {
  try {
    localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(value));
  } catch {
    /* localStorage 不可用时仍尝试 IndexedDB */
  }
}

export function getSettings() {
  return cached || { ...DEFAULT_SETTINGS };
}

export async function loadSettings() {
  let stored = null;
  try {
    stored = await kvGet('settings', null);
  } catch {
    stored = null;
  }
  const local = readLocalSettings();
  // 优先使用更新时间更晚的一份（IndexedDB 写入失败时 localStorage 可能更新）。
  const storedTime = Number(stored?._updatedAt) || 0;
  const localTime = Number(local?._updatedAt) || 0;
  const source = local && localTime > storedTime ? local : (stored || local);
  cached = normalizeSettings(source || {});
  writeLocalSettings(cached);
  try {
    await kvSet('settings', cached);
  } catch {
    /* 具体错误不影响本次启动 */
  }
  applyAppearance(cached);
  return cached;
}

export async function saveSettings(patch) {
  cached = normalizeSettings({ ...(cached || DEFAULT_SETTINGS), ...patch, _updatedAt: Date.now() });
  // 先同步写 localStorage，确保立即刷新也不会丢。
  writeLocalSettings(cached);
  try {
    await kvSet('settings', cached);
  } catch (error) {
    console.warn('[zhenku] 设置写入 IndexedDB 失败，已保留 localStorage 副本', error);
  }
  applyAppearance(cached);
  emit('settings', cached);
  return cached;
}

export async function resetSettings() {
  cached = normalizeSettings({ ...DEFAULT_SETTINGS, _updatedAt: Date.now() });
  writeLocalSettings(cached);
  try {
    await kvSet('settings', cached);
  } catch {
    /* ignore */
  }
  applyAppearance(cached);
  emit('settings', cached);
  return cached;
}

function hexToRgba(hex, alpha) {
  const clean = hex.replace('#', '');
  const value = parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

export function applyAppearance(settings = getSettings()) {
  const root = document.documentElement;
  let theme = settings.theme;
  if (theme === 'auto') {
    theme = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  root.dataset.theme = theme;
  root.dataset.hints = settings.showHints === false ? 'off' : 'on';
  const accent = ACCENTS[settings.accent] || ACCENTS.violet;
  root.style.setProperty('--accent', accent.accent);
  root.style.setProperty('--accent-2', accent.accent2);
  root.style.setProperty('--accent-soft', hexToRgba(accent.accent, 0.14));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f4f5fa' : '#080a0f');

  if (!mediaQuery && window.matchMedia) {
    mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
    mediaQuery.addEventListener?.('change', () => {
      if (getSettings().theme === 'auto') applyAppearance(getSettings());
    });
  }
}

export function settingsForManifest() {
  const settings = getSettings();
  return {
    segmentSizeMB: settings.segmentSizeMB,
    segmentSizeMinMB: settings.segmentSizeMinMB,
    segmentSizeMaxMB: settings.segmentSizeMaxMB,
    hlsDuration: settings.hlsDuration,
    hlsDurationMin: settings.hlsDurationMin,
    hlsDurationMax: settings.hlsDurationMax,
    concurrency: settings.concurrency
  };
}
