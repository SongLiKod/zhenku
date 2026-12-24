import {
  dbGet,
  dbPutIfExists,
  deleteBlobsByPrefix,
  getBlob,
  manifestKey,
  mediaPrefix,
  posterKey,
  segmentKey
} from '../db.js';
import { emit } from '../bus.js';
import { createAdapter } from '../adapters/index.js';
import { getBackend, backendIdsOf } from './backends.js';
import { getSettings } from './settings.js';
import { log } from './logs.js';
import { mediaDisplayName } from './media-privacy.js';
import { sleep } from '../utils.js';
import { createRemoteFolderName } from '../core/remote-folder-name.js';

const items = new Map();
const pending = [];
const queuedIds = new Set();
const cancelledIds = new Set();
const pauseWaiters = new Set();
let active = 0;
let paused = false;

function itemOf(mediaId) {
  return items.get(mediaId) || null;
}

function touch(item) {
  item.updatedAt = new Date().toISOString();
  items.set(item.mediaId, item);
  emit('upload:update', uploadSnapshot());
}

export function uploadSnapshot() {
  return {
    active,
    pending: pending.length,
    paused,
    items: [...items.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  };
}

export function isUploadsPaused() {
  return paused;
}

export function pauseUploads() {
  if (paused) return false;
  paused = true;
  emit('upload:update', uploadSnapshot());
  return true;
}

export function resumeUploads() {
  if (!paused) return false;
  paused = false;
  for (const resolve of [...pauseWaiters]) resolve();
  pauseWaiters.clear();
  emit('upload:update', uploadSnapshot());
  pump();
  return true;
}

/** 取消某个媒体的排队或进行中上传（删除媒体时调用）。 */
export function cancelUpload(mediaId) {
  if (!mediaId) return false;
  cancelledIds.add(mediaId);
  queuedIds.delete(mediaId);
  const index = pending.indexOf(mediaId);
  if (index >= 0) pending.splice(index, 1);
  // 唤醒暂停中的任务，让它重新检查取消标记；若仍处于暂停状态会继续等待。
  for (const resolve of [...pauseWaiters]) resolve();
  pauseWaiters.clear();
  const item = itemOf(mediaId);
  if (item && !['done'].includes(item.status)) {
    item.status = 'cancelled';
    item.error = '上传已取消';
    item.percent = 0;
    touch(item);
  }
  return true;
}

async function waitIfPaused() {
  while (paused) {
    await new Promise((resolve) => {
      let timer = 0;
      const done = () => {
        clearTimeout(timer);
        pauseWaiters.delete(done);
        resolve();
      };
      timer = setTimeout(done, 500);
      pauseWaiters.add(done);
    });
  }
}

function mediaGoneError() {
  const error = new Error('媒体记录已删除，上传已取消');
  error.code = 'MEDIA_GONE';
  return error;
}

/** 删除媒体时上传任务可能正在运行，写回前必须确认记录仍然存在。 */
async function saveMediaIfExists(media) {
  return dbPutIfExists('media', media.id, media);
}

async function withUploadRetry(task, { attempts = 3, baseDelayMs = 300 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await task(attempt);
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) await sleep(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastError;
}

export function enqueueUpload(mediaId) {
  if (!mediaId || queuedIds.has(mediaId)) return false;
  const existing = itemOf(mediaId);
  if (existing && existing.status === 'uploading') return false;
  cancelledIds.delete(mediaId);
  queuedIds.add(mediaId);
  pending.push(mediaId);
  items.set(mediaId, {
    mediaId,
    name: existing?.name || mediaId,
    status: 'queued',
    done: 0,
    total: existing?.total || 0,
    percent: 0,
    error: null,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  emit('upload:update', uploadSnapshot());
  pump();
  return true;
}

export function retryUpload(mediaId) {
  const existing = itemOf(mediaId);
  if (existing) {
    existing.status = 'queued';
    existing.error = null;
    existing.done = 0;
    existing.percent = 0;
  }
  queuedIds.delete(mediaId);
  return enqueueUpload(mediaId);
}

/**
 * 计算本次上传使用的远端文件夹/相册名：
 * - 用户填写自定义目录名：所有后端统一使用自定义名；
 * - 新上传的加密素材未填写自定义名：使用「前4字拼音首字母_16位随机hex」；
 * - 旧的分片已部分上传的媒体：沿用旧目录规则，避免续传时找不到已上传分片；
 * - 未加密且无自定义名：保持各后端原有目录规则。
 */
function resolveRemoteDirectoryName(media) {
  const custom = String(media.directoryName || '').trim();
  if (custom) return custom;
  const existing = String(media.manifest?.storageDirectory || '').trim();
  if (existing) return existing;
  if (!media.encrypted) return '';
  if ((media.uploadedSegments || 0) > 0 || media.status === 'partial') return '';
  return createRemoteFolderName(media.fileName || 'media');
}

async function loadMediaItem(item) {
  const media = await dbGet('media', item.mediaId);
  if (!media) throw new Error('媒体记录已不存在');
  item.name = mediaDisplayName(media);
  const backends = backendIdsOf(media).map((id) => getBackend(id)).filter(Boolean);
  if (!backends.length) throw new Error('媒体没有可用的存储后端');
  item.backendName = backends.map((backend) => backend.name).join(' + ');
  item.backendCount = backends.length;
  item.total = (media.manifest?.segments?.length || 0) * backends.length;
  return { media, backends };
}

async function processItem(mediaId) {
  const item = itemOf(mediaId);
  if (!item) return;
  let media = null;
  try {
    const settings = getSettings();
    if (settings.wifiOnly) {
      const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      const type = connection?.type;
      if (type && !['wifi', 'ethernet', 'unknown'].includes(type)) {
        throw new Error('已开启「仅 Wi-Fi 上传」，当前网络不是 Wi-Fi，已暂停上传');
      }
    }

    const loaded = await loadMediaItem(item);
    media = loaded.media;
    const backendList = loaded.backends;
    const adapters = backendList.map((backend) => ({ backend, adapter: createAdapter(backend) }));
    const remoteDirectory = resolveRemoteDirectoryName(media);
    if (remoteDirectory && media.manifest) {
      const currentDirectory = String(media.manifest.storageDirectory || '').trim();
      if (currentDirectory !== remoteDirectory) {
        media.manifest = { ...media.manifest, storageDirectory: remoteDirectory };
        media.updatedAt = new Date().toISOString();
      }
    }

    item.status = 'uploading';
    item.percent = 0;
    item.error = null;
    touch(item);

    for (const { adapter } of adapters) {
      await withUploadRetry(() => adapter.auth(), { attempts: 2, baseDelayMs: 200 });
    }
    media.status = 'uploading';
    media.error = null;
    media.updatedAt = new Date().toISOString();
    if (!(await saveMediaIfExists(media))) throw mediaGoneError();
    emit('media:changed', media);

    const segments = [...(media.manifest?.segments || [])].sort((a, b) => a.index - b.index);
    if (!segments.length) throw new Error('索引中没有分片');
    const totalUnits = segments.length * adapters.length;
    item.total = totalUnits;
    item.done = 0;

    let done = 0;
    for (const segment of segments) {
      await waitIfPaused();
      if (cancelledIds.has(mediaId)) throw mediaGoneError();
      const stagingBlob = await getBlob(segmentKey('staging', media.id, segment.index));
      let fallbackBlob = null;
      if (!stagingBlob) {
        for (const { backend } of adapters) {
          fallbackBlob = await getBlob(segmentKey(backend.id, media.id, segment.index));
          if (fallbackBlob) break;
        }
      }
      const segmentBlob = stagingBlob || fallbackBlob;

      for (const { backend, adapter } of adapters) {
        await waitIfPaused();
        if (cancelledIds.has(mediaId)) throw mediaGoneError();
        const remoteKey = segmentKey(backend.id, media.id, segment.index);
        const segmentMeta = {
          fileName: media.fileName,
          directoryName: remoteDirectory,
          mediaId: media.id,
          role: 'segment',
          index: segment.index,
          mode: media.mode,
          remoteName: segment.remoteName || null,
          expectedSize: Number(segment.sizeBytes) || null,
          sha256: segment.sha256 || null,
          encrypted: Boolean(media.encrypted)
        };
        try {
          let existing = await withUploadRetry(() => adapter.stat(remoteKey, segmentMeta));
          // 远端可能存在旧版本/被截断的分片；大小不一致时必须重传，不能当作“已上传”。
          if (existing && segmentMeta.expectedSize && existing.size
            && Number(existing.size) !== Number(segmentMeta.expectedSize)) {
            existing = null;
          }
          if (!existing) {
            if (!segmentBlob) throw new Error(`分片 ${segment.index} 缺失，无法上传`);
            await withUploadRetry(() => adapter.upload(remoteKey, segmentBlob, segmentMeta));
          }
        } catch (error) {
          throw new Error(`${backend.name}：${error.message}`);
        }
        done++;
        item.done = done;
        item.percent = Math.round((done / totalUnits) * 100);
        media.uploadedSegments = segment.index + 1;
        media.updatedAt = new Date().toISOString();
        if (!(await saveMediaIfExists(media))) throw mediaGoneError();
        touch(item);
      }
    }

    await waitIfPaused();
    if (cancelledIds.has(mediaId)) throw mediaGoneError();
    if (media.manifest?.poster) {
      const stagingPoster = await getBlob(posterKey('staging', media.id));
      for (const { backend, adapter } of adapters) {
        const remotePosterKey = posterKey(backend.id, media.id);
        const poster = stagingPoster || (await getBlob(remotePosterKey));
        const posterMeta = {
          fileName: media.fileName,
          directoryName: remoteDirectory,
          mediaId: media.id,
          role: 'poster',
          expectedSize: poster?.size || null
        };
        try {
          let existing = await withUploadRetry(() => adapter.stat(remotePosterKey, posterMeta));
          if (existing && posterMeta.expectedSize && existing.size
            && Number(existing.size) !== Number(posterMeta.expectedSize)) {
            existing = null;
          }
          if (!existing && poster) {
            await withUploadRetry(() => adapter.upload(remotePosterKey, poster, posterMeta));
          }
        } catch (error) {
          throw new Error(`${backend.name}：${error.message}`);
        }
      }
    }

    await waitIfPaused();
    if (cancelledIds.has(mediaId)) throw mediaGoneError();
    const manifestBlob = new Blob([JSON.stringify(media.manifest, null, 2)], { type: 'application/json' });
    for (const { backend, adapter } of adapters) {
      try {
        await withUploadRetry(() => adapter.upload(manifestKey(backend.id, media.id), manifestBlob, {
          fileName: media.fileName,
          directoryName: remoteDirectory,
          mediaId: media.id,
          role: 'manifest'
        }));
      } catch (error) {
        throw new Error(`${backend.name}：${error.message}`);
      }
    }

    media.status = 'uploaded';
    media.uploadedSegments = segments.length;
    media.uploadedAt = new Date().toISOString();
    media.error = null;
    media.updatedAt = new Date().toISOString();
    media.backendIds = backendList.map((backend) => backend.id);
    media.backendId = backendList[0].id;
    media.backendType = backendList[0].type;
    media.backendRef = media.backendRef || backendList[0].id;
    if (!(await saveMediaIfExists(media))) throw mediaGoneError();

    // 云端（或本机后端目录）已有完整副本，清理暂存区。
    await deleteBlobsByPrefix(mediaPrefix('staging', media.id));

    item.status = 'done';
    item.percent = 100;
    item.done = totalUnits;
    item.error = null;
    touch(item);
    emit('media:changed', media);
    emit('upload:done', media);
    await log('info', 'upload', `上传完成：${mediaDisplayName(media)}`, {
      mediaId: media.id,
      backend: backendList.map((backend) => backend.name).join(' + '),
      segments: segments.length
    });
  } catch (error) {
    const cancelled = cancelledIds.has(mediaId) || error?.code === 'MEDIA_GONE';
    item.status = cancelled ? 'cancelled' : 'error';
    item.error = cancelled ? '上传已取消' : error.message;
    touch(item);
    if (media && !cancelled) {
      media.status = item.done > 0 ? 'partial' : 'failed';
      media.error = error.message;
      media.updatedAt = new Date().toISOString();
      if (await saveMediaIfExists(media)) emit('media:changed', media);
    }
    if (cancelled) {
      await log('info', 'upload', `上传已取消：${item.name}`, { mediaId });
    } else {
      await log('error', 'upload', `上传失败：${item.name} · ${error.message}`, { mediaId });
      emit('upload:error', { mediaId, error: error.message });
    }
  } finally {
    queuedIds.delete(mediaId);
    cancelledIds.delete(mediaId);
  }
}

async function pump() {
  if (paused) return;
  const concurrency = Math.max(1, Math.min(32, Number(getSettings().concurrency) || 1));
  while (active < concurrency && pending.length) {
    const mediaId = pending.shift();
    if (!mediaId) break;
    active++;
    processItem(mediaId)
      .catch((error) => console.error('上传任务异常', error))
      .finally(() => {
        active--;
        pump();
      });
  }
}

export async function resumePendingUploads() {
  const settings = getSettings();
  if (!settings.autoUpload) return 0;
  const { dbAll } = await import('../db.js');
  const all = await dbAll('media');
  const targets = all.filter((media) => ['ready', 'partial'].includes(media.status));
  for (const media of targets) enqueueUpload(media.id);
  return targets.length;
}

export async function retryAllFailed() {
  const failed = [...items.values()].filter((item) => item.status === 'error');
  failed.forEach((item) => retryUpload(item.mediaId));
  return failed.length;
}
