import {
  dbAll,
  dbAllKeys,
  dbDelete,
  dbGet,
  dbPut,
  getBlob,
  getBlobRecord,
  manifestKey,
  mediaPrefix,
  posterKey,
  segmentKey,
  deleteBlobsByPrefix
} from '../db.js';
import { emit } from '../bus.js';
import { createAdapter } from '../adapters/index.js';
import { getBackend, backendIdsOf } from './backends.js';
import { cancelUpload } from './upload.js';
import {
  checkManifestFingerprint,
  isUnlocked,
  requireMasterKey
} from './security.js';
import { log } from './logs.js';
import { xchachaDecrypt } from '../crypto/xchacha.js';
import { fromBase64, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';
import { validateManifest } from '../core/manifest.js';
import { safeFileName } from '../utils.js';
import { clearMediaCache } from './cache.js';
import { attachDisplayName, mediaDisplayName } from './media-privacy.js';
import { getFallbackPosterUrl, clearFallbackPosters } from './fallback-poster.js';

const posterUrls = new Map();

export async function listMedia(filters = {}) {
  const all = await Promise.all((await dbAll('media')).map(attachDisplayName));
  const keyword = String(filters.search || '').trim().toLowerCase();
  return all
    .filter((media) => (filters.kind && filters.kind !== 'all' ? media.kind === filters.kind : true))
    .filter((media) => (filters.encrypted === 'yes' ? media.encrypted : filters.encrypted === 'no' ? !media.encrypted : true))
    .filter((media) => {
      if (!filters.status || filters.status === 'all') return true;
      if (filters.status === 'pending') return ['ready', 'partial', 'failed', 'uploading'].includes(media.status);
      if (filters.status === 'uploaded') return media.status === 'uploaded';
      return true;
    })
    .filter((media) => (keyword
      ? String(media.displayName || media.fileName || '').toLowerCase().includes(keyword)
      : true))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export async function getMedia(id) {
  const media = await dbGet('media', id);
  return media ? attachDisplayName(media) : media;
}

export async function updateMedia(id, patch) {
  const media = await dbGet('media', id);
  if (!media) throw new Error('媒体不存在');
  const next = { ...media, ...patch, updatedAt: new Date().toISOString() };
  await dbPut('media', next);
  emit('media:changed', next);
  return next;
}

export function mediaStats(mediaList) {
  const stats = {
    count: mediaList.length,
    sizeBytes: 0,
    segments: 0,
    encrypted: 0,
    uploaded: 0,
    pending: 0,
    image: 0,
    video: 0,
    audio: 0
  };
  for (const media of mediaList) {
    stats.sizeBytes += media.sizeBytes || 0;
    stats.segments += media.segmentCount || 0;
    if (media.encrypted) stats.encrypted++;
    if (media.status === 'uploaded') stats.uploaded++;
    else stats.pending++;
    if (media.kind === 'image') stats.image++;
    else if (media.kind === 'video') stats.video++;
    else if (media.kind === 'audio') stats.audio++;
  }
  return stats;
}

export async function normalizeInterruptedUploads() {
  const all = await dbAll('media');
  const interrupted = all.filter((media) => media.status === 'uploading');
  for (const media of interrupted) {
    await dbPut('media', {
      ...media,
      status: media.uploadedSegments > 0 ? 'partial' : 'ready',
      error: '上次上传被中断，可继续重试',
      updatedAt: new Date().toISOString()
    });
  }
  return interrupted.length;
}

async function cleanupLocalMedia(media) {
  const backendIds = backendIdsOf(media);
  await deleteBlobsByPrefix(mediaPrefix('staging', media.id));
  for (const backendId of backendIds) {
    await clearMediaCache(backendId, media.id);
  }
  await dbDelete('media', media.id);
  revokePosterUrl(media.id);
  await log('info', 'media', `已删除媒体：${mediaDisplayName(media)}`, { mediaId: media.id });
  emit('media:deleted', media.id);
  emit('media:changed', null);
}

/** 仅移除本机媒体记录与缓存，不访问云端；供云端删除成功后同步清理使用。 */
export async function removeMediaRecord(id) {
  const media = await dbGet('media', id);
  if (!media) return false;
  cancelUpload(id);
  await cleanupLocalMedia(media);
  return true;
}

export async function deleteMedia(id) {
  const media = await dbGet('media', id);
  if (!media) return false;
  // 先取消排队/进行中的上传，避免删除后任务把媒体记录重新写回。
  cancelUpload(id);
  const backendIds = backendIdsOf(media);
  for (const backendId of backendIds) {
    try {
      const backend = getBackend(backendId);
      if (!backend) continue;
      const adapter = createAdapter(backend);
      await adapter.removePrefix(mediaPrefix(backendId, id), media).catch(() => 0);
    } catch {
      /* 单个后端删除失败不影响其它后端和本地清理 */
    }
  }
  await cleanupLocalMedia(media);
  return true;
}

export function revokePosterUrl(mediaId) {
  const url = posterUrls.get(mediaId);
  if (url) {
    URL.revokeObjectURL(url);
    posterUrls.delete(mediaId);
  }
}

export function revokeAllPosterUrls() {
  for (const [mediaId] of posterUrls) revokePosterUrl(mediaId);
  clearFallbackPosters();
}

export async function getPosterUrl(media) {
  if (!media?.manifest?.poster) {
    // 兼容旧上传的加密 TS 素材：manifest 没有封面时按需生成临时封面（不修改索引）。
    if (media?.encrypted && media?.kind === 'video' && isUnlocked()) {
      return getFallbackPosterUrl(media).catch(() => null);
    }
    return null;
  }
  const cached = posterUrls.get(media.id);
  if (cached) return cached;

  const poster = media.manifest.poster;
  const backendIds = backendIdsOf(media);
  const scopes = media.status === 'uploaded'
    ? [...backendIds, 'staging']
    : ['staging', ...backendIds];
  let blob = null;
  for (const scope of scopes) {
    blob = await getBlob(posterKey(scope, media.id));
    if (blob) break;
    if (scope !== 'staging') {
      try {
        const backend = getBackend(scope);
        if (!backend) continue;
        const adapter = createAdapter(backend);
        // 云端索引已经带回封面 fsid；直接按 fsid 下载，避免后端 ID 变化后找不到文件。
        const posterFsid = media.manifest?.poster?.remote?.fsid || media.manifest?.poster?.fsid;
        if (media.cloud && posterFsid && typeof adapter.downloadByFsid === 'function') {
          blob = await adapter.downloadByFsid(posterFsid);
        } else {
          blob = await adapter.download(posterKey(scope, media.id), {
            fileName: media.fileName,
            directoryName: media.directoryName || '',
            remoteDirectory: media.manifest?.storageDirectory || media.directoryName || '',
            mediaId: media.id,
            manifestFsid: media.manifest?._manifestFsid || null,
            remoteAlbumId: media.manifest?.remoteAlbum?.id || null,
            remoteAlbumTitle: media.manifest?.remoteAlbum?.title || null,
            expectedSize: Number(poster.sizeBytes) || null,
            remote: poster.remote || null,
            fsid: poster.remote?.fsid || poster.fsid || null
          });
        }
      } catch {
        blob = null;
      }
    }
    if (blob) break;
  }
  if (!blob) return null;

  let output = blob;
  if (poster.encrypted) {
    if (!isUnlocked()) return null;
    if (!checkManifestFingerprint(media.manifest)) return null;
    const key = requireMasterKey();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const plain = xchachaDecrypt(
      key,
      fromBase64(poster.nonce),
      bytes,
      fromBase64(poster.tag),
      { aad: utf8(`${media.id}:poster`) }
    );
    if (poster.sha256) {
      const digest = toBase64(await sha256Bytes(plain));
      if (digest !== poster.sha256) throw new Error('缩略图完整性校验失败');
    }
    output = new Blob([plain], { type: poster.mime || 'image/jpeg' });
  }

  const url = URL.createObjectURL(output);
  posterUrls.set(media.id, url);
  return url;
}

export async function exportLibraryDocument() {
  const mediaList = await listMedia();
  return {
    app: 'zhenku',
    kind: 'library-index',
    schemaVersion: '1.0',
    exportedAt: new Date().toISOString(),
    media: mediaList.map((media) => ({
      id: media.id,
      fileName: media.fileName,
      kind: media.kind,
      status: media.status,
      backendId: media.backendId,
      backendType: media.backendType,
      backendRef: media.backendRef || media.backendId,
      directoryName: media.directoryName || '',
      uploadedSegments: media.uploadedSegments || 0,
      uploadedAt: media.uploadedAt || null,
      createdAt: media.createdAt,
      manifest: media.manifest
    }))
  };
}

export async function rebuildIndexFromCloud() {
  // 只读取 manifest 记录，避免把全部分片 Blob 一次性载入内存。
  const manifestKeys = (await dbAllKeys('blobs')).filter((key) => String(key).endsWith('::manifest'));
  const existing = new Set((await dbAll('media')).map((media) => media.id));
  let created = 0;
  let skipped = 0;
  let scanned = 0;

  for (const key of manifestKeys) {
    const scope = String(key).split('::')[0];
    if (scope === 'staging') continue;
    scanned++;
    try {
      const record = await dbGet('blobs', key);
      if (!record?.blob) continue;
      const text = await record.blob.text();
      const manifest = JSON.parse(text);
      validateManifest(manifest);
      if (existing.has(manifest.mediaId)) {
        skipped++;
        continue;
      }
      const backend = getBackend(scope) || { id: scope, type: 'unknown', name: scope };
      const source = manifest.source || {};
      const media = {
        id: manifest.mediaId,
        fileName: source.fileName || '未命名媒体',
        kind: source.kind || 'file',
        mime: source.mime || 'application/octet-stream',
        container: source.container || '',
        sizeBytes: source.sizeBytes || 0,
        durationSec: source.durationSec || 0,
        width: source.width || 0,
        height: source.height || 0,
        bitRate: source.bitRate || 0,
        frameRate: source.frameRate || null,
        hlsCompatible: source.hlsCompatible,
        mode: manifest.mode,
        encrypted: Boolean(manifest.encrypted),
        directoryName: manifest.storageDirectory || '',
        backendId: scope,
        backendType: backend.type,
        backendRef: manifest.backend?.backendRef || scope,
        status: 'uploaded',
        segmentCount: manifest.segments.length,
        uploadedSegments: manifest.segments.length,
        createdAt: manifest.createdAt || record.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        manifest,
        error: null,
        source: 'cloud-rebuild'
      };
      await dbPut('media', media);
      existing.add(media.id);
      created++;
    } catch (error) {
      await log('warn', 'media', `索引重建跳过一项：${error.message}`);
    }
  }

  await log('info', 'media', `索引重建完成：新增 ${created}，已存在 ${skipped}`);
  emit('media:changed', null);
  return { created, skipped, scanned };
}

export async function hasUploadedCopy(media) {
  if (!media) return false;
  const key = segmentKey(media.backendId, media.id, 0);
  return Boolean(await getBlobRecord(key));
}

export function exportFileName(media) {
  const name = safeFileName(media.fileName || `zhenku_${media.id}`);
  return name;
}

export { getBlob, getBlobRecord, segmentKey, posterKey, manifestKey };
