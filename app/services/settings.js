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
  hlsDuration: 6,
  concurrency: 2,
  autoUpload: true,
  wifiOnly: false,
  simulateLatency: true,
  cacheLimitMB: 200,
  rememberSession: false,
  autoLockMinutes: 0,
  defaultBackendId: 'local',
  showHints: true
};

let cached = null;
let mediaQuery = null;

export function getSettings() {
  return cached || { ...DEFAULT_SETTINGS };
}

export async function loadSettings() {
  const stored = (await kvGet('settings', {})) || {};
  cached = { ...DEFAULT_SETTINGS, ...stored };
  applyAppearance(cached);
  return cached;
}

export async function saveSettings(patch) {
  cached = { ...(cached || DEFAULT_SETTINGS), ...patch };
  await kvSet('settings', cached);
  applyAppearance(cached);
  emit('settings', cached);
  return cached;
}

export async function resetSettings() {
  cached = { ...DEFAULT_SETTINGS };
  await kvSet('settings', cached);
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
    hlsDuration: settings.hlsDuration,
    concurrency: settings.concurrency
  };
}
