import { isDesktop, saveFileNative } from './desktop.js';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatBytes(bytes, decimals = 1) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let unit = -1;
  let size = value;
  do {
    size /= 1024;
    unit++;
  } while (size >= 1024 && unit < units.length - 1);
  return `${size.toFixed(size >= 100 ? 0 : decimals)} ${units[unit]}`;
}

export function formatBitRate(bitsPerSecond) {
  const value = Number(bitsPerSecond) || 0;
  if (value <= 0) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)} Mbps`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(0)} Kbps`;
  return `${value} bps`;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function relativeTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  const diff = Date.now() - date.getTime();
  if (!Number.isFinite(diff)) return '—';
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatDate(iso).slice(0, 10);
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 并发受限的 map；保持结果顺序，适合批量解析流地址 / 读取分片。 */
export async function mapLimit(list, limit, fn) {
  const items = Array.isArray(list) ? list : [];
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(Number(limit) || 1, items.length || 1)) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index], index);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

export function debounce(fn, wait = 220) {
  let timer = 0;
  return function debounced(...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), wait);
  };
}

export function fileExtension(name) {
  const index = String(name || '').lastIndexOf('.');
  return index >= 0 ? String(name).slice(index + 1).toLowerCase() : '';
}

export function kindFromMime(mime, name = '') {
  const type = String(mime || '').toLowerCase();
  const ext = fileExtension(name);
  if (type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'avif', 'bmp'].includes(ext)) return 'image';
  if (type.startsWith('video/') || ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'ts', 'm2ts', '3gp'].includes(ext)) return 'video';
  if (type.startsWith('audio/') || ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus'].includes(ext)) return 'audio';
  return 'file';
}

export function safeFileName(name) {
  return String(name || 'media').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
}

/** 云端重命名：清理非法字符，并在用户没写扩展名时沿用原扩展名。 */
export function ensureFileExtension(name, originalName) {
  let clean = String(name || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  if (!clean) throw new Error('名称不能为空');
  const match = /\.[a-z0-9]{1,8}$/i.exec(String(originalName || ''));
  const extension = match ? match[0] : '';
  if (extension && !/\.[a-z0-9]{1,8}$/i.test(clean)) clean += extension;
  return clean.slice(0, 160);
}

export function downloadBlob(blob, filename) {
  if (isDesktop()) {
    saveFileNative(filename, blob).catch((error) => {
      console.error('桌面端保存失败，回退到浏览器下载', error);
      browserDownload(blob, filename);
    });
    return;
  }
  browserDownload(blob, filename);
}

function browserDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function visibleZero(value) {
  return value ? String(value) : '0';
}
