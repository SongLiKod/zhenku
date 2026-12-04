import {
  getBlob,
  segmentKey
} from '../db.js';
import { createAdapter } from '../adapters/index.js';
import { getBackend } from './backends.js';
import {
  checkManifestFingerprint,
  isUnlocked,
  requireMasterKey
} from './security.js';
import { getCachedSegment, putCachedSegment } from './cache.js';
import { xchachaDecrypt } from '../crypto/xchacha.js';
import { fromBase64, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';
import { downloadBlob, safeFileName } from '../utils.js';
import { log } from './logs.js';

function lockedError() {
  const error = new Error('该素材已加密，请先解锁主密钥');
  error.code = 'LOCKED';
  return error;
}

export function playbackScopes(media) {
  if (!media) return [];
  if (media.status === 'uploaded') return [media.backendId, 'staging'];
  return ['staging', media.backendId];
}

async function readSegmentBlob(media, index, scope) {
  if (scope === 'staging') return getBlob(segmentKey('staging', media.id, index));

  if (media.encrypted) {
    const cached = await getCachedSegment(scope, media.id, index);
    if (cached) return cached;
  }

  const adapter = createAdapter(getBackend(scope));
  let blob = null;
  try {
    blob = await adapter.download(segmentKey(scope, media.id, index));
  } catch {
    blob = await getBlob(segmentKey(scope, media.id, index));
  }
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
      throw new Error('当前密钥指纹与该素材不匹配，无法解密');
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
    let blob = null;
    for (const scope of scopes) {
      blob = await readSegmentBlob(media, segment.index, scope);
      if (blob) break;
    }
    if (!blob) throw new Error(`分片 ${segment.index} 缺失，无法还原`);

    const cipherBytes = new Uint8Array(await blob.arrayBuffer());
    let plain = cipherBytes;
    if (media.encrypted) {
      try {
        plain = xchachaDecrypt(
          key,
          fromBase64(segment.nonce),
          cipherBytes,
          fromBase64(segment.tag),
          { aad: utf8(`${media.id}:${segment.index}`) }
        );
      } catch (error) {
        throw new Error(`分片 ${segment.index} 解密失败：${error.message}`);
      }
    }
    const digest = toBase64(await sha256Bytes(plain));
    if (segment.sha256 && digest !== segment.sha256) {
      throw new Error(`分片 ${segment.index} 完整性校验失败，文件可能被篡改`);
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
