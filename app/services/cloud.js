import { createAdapter } from '../adapters/index.js';
import { getBackend, backendIdsOf } from './backends.js';
import { dbGet } from '../db.js';
import { assembleMedia } from './playback.js';
import { downloadBlob } from '../utils.js';
import { isDesktop, registerStreamUrl } from '../desktop.js';
import { attachDisplayName } from './media-privacy.js';
import { removeMediaRecord } from './media.js';

const streamUrls = new Map();
const STREAM_URL_TTL_MS = 10 * 60 * 1000;

function streamCacheKey(backendId, item) {
  return `${backendId}:${item.id}:${item.raw ? 'raw' : 'media'}`;
}

/** 清理某个媒体的虚拟流缓存（删除/播放失败/切换后端时调用）。 */
export function clearCloudStreamUrl(item) {
  if (!item) return;
  for (const backendId of new Set([item.backendId, ...(item.backendIds || [])].filter(Boolean))) {
    streamUrls.delete(streamCacheKey(backendId, item));
  }
}

async function mergeBackendIds(items) {
  return Promise.all(items.map(async (item) => {
    if (item.raw || !item.id) return item;
    try {
      const local = await dbGet('media', item.id);
      if (!local) return item;
      const ids = [...new Set([item.backendId, ...backendIdsOf(local)])].filter(Boolean);
      return ids.length > 1 ? { ...item, backendIds: ids, localBackendId: local.backendId || null } : item;
    } catch {
      return item;
    }
  }));
}

/**
 * 读取云端媒体的“虚拟索引”。
 * 只读取 manifest / 文件列表，不写入 IndexedDB，也不下载分片。
 * options.appOnly = true 时只返回软件上传的媒体，不扫描云端普通文件。
 */
export async function loadCloudMedia(backendId, options = {}) {
  const backend = getBackend(backendId);
  if (!backend) throw new Error('存储后端不存在或已被删除，请重新选择云端后端');
  const adapter = createAdapter(backend);
  const items = await adapter.listRemoteMedia(options);
  const warning = adapter.lastListWarning || null;
  // 云端索引只记录当前后端的副本；如果本机有同 mediaId 的多后端记录，
  // 合并 backendIds，让播放/预览能在某个后端副本损坏时回退到其它后端。
  const merged = await Promise.all((await mergeBackendIds(items)).map(attachDisplayName));
  const result = merged.sort((a, b) => {
    const left = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const right = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return right - left;
  });
  if (warning) {
    Object.defineProperty(result, 'warning', { value: warning, enumerable: false });
  }
  return result;
}

/** 只读取软件上传的云端媒体（默认列表模式），不扫描云端普通文件。 */
export async function loadCloudAppMedia(backendId) {
  return loadCloudMedia(backendId, { appOnly: true });
}

/** 分页读取云端普通媒体文件（“全部文件”模式），每页默认 10 项。 */
export async function loadCloudRawPage(backendId, cursor = '', limit = 10) {
  const backend = getBackend(backendId);
  if (!backend) throw new Error('存储后端不存在或已被删除，请重新选择云端后端');
  const adapter = createAdapter(backend);
  if (typeof adapter.listRawMediaPage !== 'function') {
    throw new Error('该存储后端不支持分页读取云端普通文件');
  }
  const page = await adapter.listRawMediaPage(cursor, limit);
  const items = page.items || [];
  const warning = page.warning || adapter.lastListWarning || null;
  if (warning) {
    Object.defineProperty(items, 'warning', { value: warning, enumerable: false });
  }
  return {
    items,
    cursor: page.cursor || null,
    hasMore: Boolean(page.hasMore),
    warning
  };
}

/**
 * 为加密云端媒体构造“密文分片地址”规范。
 * 真正的解密在 Service Worker 内按 Range 进行；这里只解析地址，不下载分片。
 */
export async function getEncryptedStreamSpec(media) {
  if (!media?.encrypted) return null;
  const backendIds = [...new Set([media.backendId, ...(media.backendIds || [])])].filter(Boolean);
  for (const backendId of backendIds) {
    const backend = getBackend(backendId);
    if (!backend) continue;
    try {
      const adapter = createAdapter(backend);
      const spec = await adapter.buildStreamSpec(media, { allowEncrypted: true });
      if (spec?.segments?.length) return spec;
    } catch {
      /* 当前后端不可用时尝试下一个 */
    }
  }
  return null;
}

/**
 * 为未加密云端媒体创建虚拟 Range 流地址。
 * 播放器只请求需要的字节，服务端再按需拉取对应分片，因此可以快速起播。
 * 加密素材无法在服务端按字节范围解密，返回 null，走内存重组。
 */
export async function getCloudStreamUrl(item) {
  if (!item || item.encrypted) return null;
  const backendIds = [...new Set([item.backendId, ...(item.backendIds || [])])].filter(Boolean);
  for (const backendId of backendIds) {
    const cacheKey = streamCacheKey(backendId, item);
    const cached = streamUrls.get(cacheKey);
    if (cached && Date.now() - cached.time < STREAM_URL_TTL_MS) return cached.url;
    if (cached) streamUrls.delete(cacheKey);
    try {
      const backend = getBackend(backendId);
      if (!backend) continue;
      const adapter = createAdapter(backend);
      const spec = item.raw
        ? await adapter.buildRawStreamSpec(item)
        : await adapter.buildStreamSpec(item);
      if (!spec || !spec.segments?.length) continue;

      let url = null;
      if (isDesktop()) {
        url = await registerStreamUrl(spec);
      } else {
        try {
          const response = await fetch('/api/stream/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ spec })
          });
          if (response.ok) {
            const data = await response.json();
            url = data.url || null;
          }
        } catch {
          url = null;
        }
      }
      if (url) {
        streamUrls.set(cacheKey, { url, time: Date.now() });
        return url;
      }
    } catch {
      /* 当前后端不可用时继续尝试下一个后端 */
    }
  }
  return null;
}

/** 在线预览 / 播放：分片只在内存中重组，不落 IndexedDB。 */
export async function previewCloudMedia(item, options = {}) {
  if (item?.manifest) {
    const { blob } = await assembleMedia(item, options);
    return blob;
  }
  const backend = getBackend(item.backendId);
  if (!backend) throw new Error('该云端媒体所属的存储后端已删除');
  const adapter = createAdapter(backend);
  return adapter.downloadRaw(item);
}

/** 点击“下载到本地”时才把完整文件交给系统保存；不创建本地媒体记录。 */
export async function downloadCloudMedia(item, options = {}) {
  const blob = await previewCloudMedia(item, options);
  downloadBlob(blob, item.fileName || `zhenku_${item.id}`);
  return blob.size;
}

function isCloudDeleteNotFound(error) {
  const status = Number(error?.status ?? error?.statusCode ?? 0);
  if (status === 404 || status === 410) return true;
  const message = String(error?.message || error || '');
  return /(?:不存在|未找到|找不到|已删除|not\s*found|does\s*not\s*exist|missing|gone|HTTP\s*(?:404|410)\b|errno\s*=\s*(?:-9|-6|99)\b)/i.test(message);
}

/** 删除云端媒体（本应用分片目录 / 相册，或普通原始文件）。 */
export async function deleteCloudItem(item) {
  if (!item?.backendId) throw new Error('缺少云端媒体信息');
  const backend = getBackend(item.backendId);
  if (!backend) throw new Error('该云端媒体所属的存储后端已删除');
  const adapter = createAdapter(backend);
  if (typeof adapter.deleteCloudItem !== 'function') {
    throw new Error('该存储后端不支持云端删除');
  }
  let result = null;
  let notFound = false;
  try {
    result = await adapter.deleteCloudItem(item);
  } catch (error) {
    if (!isCloudDeleteNotFound(error)) throw error;
    notFound = true;
    result = { deleted: 0 };
  }
  clearCloudStreamUrl(item);
  // 云端已不存在或已成功删除，都同步移除本机残留记录，避免云端库继续显示已删素材。
  const localRemoved = await removeMediaRecord(item.id).catch(() => false);
  return {
    ...(result || {}),
    notFound,
    localRemoved
  };
}

/** 修改云端媒体的显示名（一刻相册会同时重命名相册）。 */
export async function renameCloudItem(item, newName) {
  if (!item?.backendId) throw new Error('缺少云端媒体信息');
  if (item.encrypted) {
    throw new Error('加密素材暂不支持云端重命名；请先解锁后在媒体库中管理');
  }
  const backend = getBackend(item.backendId);
  if (!backend) throw new Error('该云端媒体所属的存储后端已删除');
  const adapter = createAdapter(backend);
  if (typeof adapter.renameCloudItem !== 'function') {
    throw new Error('该存储后端不支持云端重命名');
  }
  const result = await adapter.renameCloudItem(item, newName);
  clearCloudStreamUrl(item);
  return result;
}
