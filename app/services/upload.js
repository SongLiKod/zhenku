import {
  dbGet,
  dbPut,
  deleteBlobsByPrefix,
  getBlob,
  manifestKey,
  mediaPrefix,
  posterKey,
  segmentKey
} from '../db.js';
import { emit } from '../bus.js';
import { createAdapter } from '../adapters/index.js';
import { getBackend } from './backends.js';
import { getSettings } from './settings.js';
import { log } from './logs.js';

const items = new Map();
const pending = [];
const queuedIds = new Set();
let active = 0;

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
    items: [...items.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  };
}

export function enqueueUpload(mediaId) {
  if (!mediaId || queuedIds.has(mediaId)) return false;
  const existing = itemOf(mediaId);
  if (existing && existing.status === 'uploading') return false;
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

async function loadMediaItem(item) {
  const media = await dbGet('media', item.mediaId);
  if (!media) throw new Error('媒体记录已不存在');
  item.name = media.fileName;
  item.total = media.manifest?.segments?.length || 0;
  const backend = getBackend(media.backendId);
  item.backendName = backend.name;
  return { media, backend };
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
    const backend = loaded.backend;
    const adapter = createAdapter(backend);

    item.status = 'uploading';
    item.percent = 0;
    item.error = null;
    touch(item);

    await adapter.auth();
    media.status = 'uploading';
    media.error = null;
    media.updatedAt = new Date().toISOString();
    await dbPut('media', media);
    emit('media:changed', media);

    const segments = [...(media.manifest?.segments || [])].sort((a, b) => a.index - b.index);
    if (!segments.length) throw new Error('索引中没有分片');
    item.total = segments.length;

    let done = 0;
    for (const segment of segments) {
      const remoteKey = segmentKey(backend.id, media.id, segment.index);
      const existing = await adapter.stat(remoteKey);
      if (!existing) {
        const blob = (await getBlob(segmentKey('staging', media.id, segment.index)))
          || (await getBlob(remoteKey));
        if (!blob) throw new Error(`分片 ${segment.index} 缺失，无法上传`);
        await adapter.upload(remoteKey, blob);
      }
      done++;
      item.done = done;
      item.percent = Math.round((done / segments.length) * 100);
      media.uploadedSegments = done;
      media.updatedAt = new Date().toISOString();
      await dbPut('media', media);
      touch(item);
    }

    if (media.manifest?.poster) {
      const remotePosterKey = posterKey(backend.id, media.id);
      if (!(await adapter.stat(remotePosterKey))) {
        const poster = (await getBlob(posterKey('staging', media.id)))
          || (await getBlob(remotePosterKey));
        if (poster) await adapter.upload(remotePosterKey, poster);
      }
    }

    const manifestBlob = new Blob([JSON.stringify(media.manifest, null, 2)], { type: 'application/json' });
    await adapter.upload(manifestKey(backend.id, media.id), manifestBlob);

    media.status = 'uploaded';
    media.uploadedSegments = segments.length;
    media.uploadedAt = new Date().toISOString();
    media.error = null;
    media.updatedAt = new Date().toISOString();
    media.backendType = backend.type;
    await dbPut('media', media);

    // 云端（或本机后端目录）已有完整副本，清理暂存区。
    await deleteBlobsByPrefix(mediaPrefix('staging', media.id));

    item.status = 'done';
    item.percent = 100;
    item.done = segments.length;
    item.error = null;
    touch(item);
    emit('media:changed', media);
    emit('upload:done', media);
    await log('info', 'upload', `上传完成：${media.fileName}`, {
      mediaId: media.id,
      backend: backend.name,
      segments: segments.length
    });
  } catch (error) {
    item.status = 'error';
    item.error = error.message;
    touch(item);
    if (media) {
      media.status = item.done > 0 ? 'partial' : 'failed';
      media.error = error.message;
      media.updatedAt = new Date().toISOString();
      await dbPut('media', media);
      emit('media:changed', media);
    }
    await log('error', 'upload', `上传失败：${item.name} · ${error.message}`, { mediaId });
    emit('upload:error', { mediaId, error: error.message });
  } finally {
    queuedIds.delete(mediaId);
  }
}

async function pump() {
  const concurrency = Math.max(1, Math.min(4, Number(getSettings().concurrency) || 1));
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
