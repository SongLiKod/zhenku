import {
  getBlob,
  segmentKey
} from '../db.js';
import { createAdapter } from '../adapters/index.js';
import { getBackend, backendIdsOf } from './backends.js';
import {
  checkManifestFingerprint,
  fingerprint,
  isUnlocked,
  requireMasterKey
} from './security.js';
import { deleteCachedSegment, getCachedSegment, putCachedSegment } from './cache.js';
import { xchachaDecrypt } from '../crypto/xchacha.js';
import { fromBase64, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';
import { downloadBlob, safeFileName, sleep } from '../utils.js';
import { log } from './logs.js';

function lockedError() {
  const error = new Error('该素材已加密，请先解锁主密钥');
  error.code = 'LOCKED';
  return error;
}

export function playbackScopes(media) {
  if (!media) return [];
  const ids = backendIdsOf(media);
  return media.status === 'uploaded'
    ? [...ids, 'staging']
    : ['staging', ...ids];
}

async function withRetry(task, { attempts = 3, baseDelayMs = 120 } = {}) {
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

async function readSegmentBlob(media, segment, scope) {
  const index = segment.index;
  if (scope === 'staging') return getBlob(segmentKey('staging', media.id, index));

  if (media.encrypted) {
    const cached = await getCachedSegment(scope, media.id, index);
    if (cached) return cached;
  }

  const backend = getBackend(scope);
  if (!backend) throw new Error(`存储后端 ${scope} 已删除`);
  const adapter = createAdapter(backend);
  const key = segmentKey(scope, media.id, index);
  const meta = {
    fileName: media.fileName,
    directoryName: media.directoryName || '',
    remoteDirectory: media.manifest?.storageDirectory || media.directoryName || '',
    mediaId: media.id,
    remoteName: segment.remoteName || null,
    manifestFsid: media.manifest?._manifestFsid || null,
    remoteAlbumId: media.manifest?.remoteAlbum?.id || null,
    remoteAlbumTitle: media.manifest?.remoteAlbum?.title || null,
    expectedSize: Number(segment.sizeBytes) || null,
    sha256: segment.sha256 || null,
    encrypted: Boolean(media.encrypted),
    remote: segment.remote || null,
    fsid: segment.fsid || null,
    skipList: Boolean(media.manifest?.remoteAlbum?.id)
  };
  // 分片拉取失败时自动重试；后端地址失效时退回本机 IndexedDB 副本。
  const blob = await withRetry(async () => {
    try {
      return await adapter.download(key, meta);
    } catch (downloadError) {
      const local = await getBlob(key);
      if (local) return local;
      throw downloadError;
    }
  });
  if (blob && media.encrypted) {
    await putCachedSegment(scope, media.id, index, blob).catch(() => {});
  }
  return blob;
}

export async function assembleMedia(media, options = {}) {
  const { onProgress = () => {}, signal = null } = options;
  if (!media) throw new Error('媒体不存在');
  if (!media.manifest || !Array.isArray(media.manifest.segments)) throw new Error('索引缺失，无法播放');
  if (media.encrypted) {
    if (!isUnlocked()) throw lockedError();
    if (!checkManifestFingerprint(media.manifest)) {
      const expected = media.manifest?.cipher?.keyFingerprint || '—';
      const actual = fingerprint() || '未解锁';
      throw new Error(
        `当前密钥指纹与该素材不匹配（素材 ${expected}，本机 ${actual}）。` +
          '相同口令不会在不同设备上生成相同主密钥；请在加密该素材的设备上进入“设置 → 安全 → 导出密钥”，' +
          '然后在本机“设置 → 安全 → 导入备份密钥”，导入后再解锁。'
      );
    }
  }

  const key = media.encrypted ? requireMasterKey() : null;
  const scopes = playbackScopes(media);
  const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
  const parts = [];
  let totalBytes = 0;
  let done = 0;

  for (const segment of segments) {
    if (signal?.aborted) throw new Error('已取消');
    onProgress({
      phase: 'fetching',
      done,
      total: segments.length,
      percent: Math.round((done / segments.length) * 100),
      bytes: totalBytes,
      segmentIndex: segment.index
    });
    let plain = null;
    let lastError = null;
    const tried = [];
    for (const scope of scopes) {
      tried.push(scope === 'staging' ? '暂存' : (getBackend(scope)?.name || scope));
      let blob = null;
      try {
        blob = await readSegmentBlob(media, segment, scope);
      } catch (error) {
        lastError = error;
        continue;
      }
      if (!blob) continue;

      let cipherBytes;
      try {
        cipherBytes = new Uint8Array(await blob.arrayBuffer());
      } catch (error) {
        lastError = error;
        continue;
      }
      if (segment.sizeBytes && cipherBytes.length !== Number(segment.sizeBytes)) {
        lastError = new Error(
          `分片 ${segment.index} 大小不一致：预期 ${segment.sizeBytes}，实际 ${cipherBytes.length}`
        );
        await deleteCachedSegment(scope, media.id, segment.index);
        continue;
      }

      let candidate = cipherBytes;
      if (media.encrypted) {
        try {
          candidate = xchachaDecrypt(
            key,
            fromBase64(segment.nonce),
            cipherBytes,
            fromBase64(segment.tag),
            { aad: utf8(`${media.id}:${segment.index}`) }
          );
        } catch (error) {
          lastError = new Error(`分片 ${segment.index} 解密失败：${error.message}`);
          // 多后端时某个后端可能是旧版写错的副本；删除缓存后继续尝试下一个后端。
          await deleteCachedSegment(scope, media.id, segment.index);
          continue;
        }
      }
      const digest = toBase64(await sha256Bytes(candidate));
      if (segment.sha256 && digest !== segment.sha256) {
        lastError = new Error(`分片 ${segment.index} 完整性校验失败，文件可能被篡改`);
        await deleteCachedSegment(scope, media.id, segment.index);
        continue;
      }
      plain = candidate;
      break;
    }
    if (!plain) {
      const suffix = tried.length ? `（已尝试：${tried.join('、')}）` : '';
      throw new Error(`${lastError?.message || `分片 ${segment.index} 缺失，无法还原`}${suffix}`);
    }

    parts.push(plain);
    totalBytes += plain.length;
    done++;
    onProgress({
      done,
      total: segments.length,
      percent: Math.round((done / segments.length) * 100),
      bytes: totalBytes,
      segmentIndex: segment.index
    });
  }

  const blob = new Blob(parts, { type: media.mime || 'application/octet-stream' });
  if (media.sizeBytes && blob.size !== media.sizeBytes) {
    throw new Error(`还原大小不一致：预期 ${media.sizeBytes}，实际 ${blob.size}`);
  }
  return { blob, segments: segments.length, sizeBytes: blob.size };
}

export async function exportMedia(media, options = {}) {
  const { onProgress = () => {} } = options;
  const result = await assembleMedia(media, { onProgress });
  const filename = safeFileName(media.fileName || `zhenku_${media.id}`);
  downloadBlob(result.blob, filename);
  await log('info', 'export', `已导出原始文件：${filename}`, {
    mediaId: media.id,
    sizeBytes: result.sizeBytes,
    encrypted: media.encrypted
  });
  onProgress({ done: result.segments, total: result.segments, percent: 100, exporting: true });
  return result;
}

export function segmentIndexForTime(manifest, time) {
  const segments = manifest?.segments || [];
  if (!segments.length) return 0;
  if (!Number(segments[segments.length - 1].endSec)) return 0;
  const value = Number(time) || 0;
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const segment = segments[mid];
    if (value < segment.startSec) high = mid - 1;
    else if (value >= segment.endSec && mid < segments.length - 1) low = mid + 1;
    else return mid;
  }
  return Math.max(0, Math.min(segments.length - 1, low));
}
