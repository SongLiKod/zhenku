import {
  deleteBlobsByPrefix,
  dbGet,
  mediaPrefix,
  manifestKey,
  posterKey,
  putBlob,
  segmentKey
} from '../db.js';
import { emit } from '../bus.js';
import { generatePoster, probeFile } from './metadata.js';
import { buildManifest, randomMediaName, randomSegmentName, validateManifest } from './manifest.js';
import { createSegments } from './segmenter.js';
import { sealPrivateMetadata } from './private-meta.js';
import {
  manifestCipherInfo,
  requireMasterKey,
  securityState
} from '../services/security.js';
import { log } from '../services/logs.js';
import { randomBytes, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';
import { xchachaEncrypt } from '../crypto/xchacha.js';
import { kindFromMime } from '../utils.js';

let activeJob = null;

export function cancelSlicing() {
  if (!activeJob) return;
  const job = activeJob;
  activeJob = null;
  job.cancelled = true;
  try {
    job.worker?.terminate();
  } catch {
    /* ignore */
  }
  job.reject(new Error('已取消当前切片任务'));
}

function newMediaId() {
  const date = new Date();
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  return `m_${stamp}_${Math.random().toString(36).slice(2, 8)}`;
}

async function uniqueMediaId() {
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = newMediaId();
    if (!(await dbGet('media', id))) return id;
  }
  return `m_${Date.now().toString(36)}`;
}

function runWorker(file, params, handlers) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL('../workers/slice-worker.js', import.meta.url), { type: 'module' });
    } catch (error) {
      reject(error);
      return;
    }

    const job = {
      worker,
      rejected: false,
      cancelled: false,
      reject(error) {
        if (job.rejected) return;
        job.rejected = true;
        reject(error);
      }
    };
    activeJob = job;

    const finish = (error) => {
      if (activeJob === job) activeJob = null;
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
      if (error) job.reject(error);
      else resolve();
    };

    // 串行处理 Worker 消息：保证分片写入 IndexedDB 的顺序与完成顺序。
    let chain = Promise.resolve();
    worker.onmessage = (event) => {
      const message = event.data || {};
      chain = chain.then(async () => {
        if (message.type === 'progress') handlers.onPhase?.(message);
        else if (message.type === 'segment') await handlers.onSegment(message);
        else if (message.type === 'done') finish();
        else if (message.type === 'error') finish(new Error(message.message || '切片失败'));
      }).catch((error) => finish(error));
    };
    worker.onerror = (event) => finish(new Error(event.message || '切片 Worker 异常'));
    worker.postMessage({
      type: 'start',
      file,
      mediaId: params.mediaId,
      chunkSizeBytes: params.chunkSizeBytes,
      chunkSizeMinBytes: params.chunkSizeMinBytes,
      chunkSizeMaxBytes: params.chunkSizeMaxBytes,
      durationRangeSec: params.durationRangeSec || null,
      encrypted: params.encrypted,
      keyRaw: params.keyRaw ? params.keyRaw.slice() : null,
      durationSec: params.durationSec
    });
  });
}

async function runInline(file, params, handlers) {
  for await (const segment of createSegments(file, {
    mediaId: params.mediaId,
    chunkSizeBytes: params.chunkSizeBytes,
    chunkSizeMinBytes: params.chunkSizeMinBytes,
    chunkSizeMaxBytes: params.chunkSizeMaxBytes,
    durationRangeSec: params.durationRangeSec || null,
    encrypted: params.encrypted,
    key: params.keyRaw,
    durationSec: params.durationSec,
    onPhase: handlers.onPhase
  })) {
    await handlers.onSegment({
      index: segment.index,
      total: segment.total,
      sizeBytes: segment.sizeBytes,
      startSec: segment.startSec,
      endSec: segment.endSec,
      sha256: segment.sha256,
      encrypted: segment.encrypted,
      nonce: segment.nonce,
      tag: segment.tag,
      ciphertext: segment.encrypted ? segment.data.buffer : null,
      plain: segment.encrypted ? null : segment.data.buffer
    });
  }
}

export async function sliceAndStore(file, options = {}) {
  const {
    mode = 'custom',
    encrypted = false,
    segmentSizeMB = 8,
    segmentSizeMinMB = null,
    segmentSizeMaxMB = null,
    hlsDuration = 6,
    hlsDurationMin = null,
    hlsDurationMax = null,
    directoryName = '',
    backend = { id: 'local', type: 'local' },
    backends = null,
    onProgress = () => {}
  } = options;

  if (!file || !file.size) throw new Error('文件为空或不可读取');
  const selectedBackends = Array.isArray(backends) && backends.length ? backends : [backend];
  const primaryBackend = selectedBackends[0] || backend;

  if (encrypted) {
    const state = securityState();
    if (!state.configured) throw new Error('尚未设置加密口令，请先在设置中创建密钥');
    requireMasterKey();
  }

  const progress = (phase, percent, label, extra = {}) => {
    onProgress({ phase, percent: Math.max(0, Math.min(100, percent)), label, ...extra });
  };

  progress('probe', 2, '读取媒体元信息');
  const meta = await probeFile(file);
  if (!meta.kind || meta.kind === 'file') {
    meta.kind = kindFromMime(file.type, file.name);
  }

  progress('poster', 6, '生成缩略图');
  const posterBlob = await generatePoster(file, meta);

  const key = encrypted ? requireMasterKey() : null;
  const mediaId = await uniqueMediaId();
  const MB = 1024 * 1024;
  const maxSizeMB = Math.min(200, Math.max(1, Number(segmentSizeMaxMB || segmentSizeMB) || 8));
  const minSizeMB = Math.min(
    maxSizeMB,
    Math.max(1, Number(segmentSizeMinMB || segmentSizeMB) || maxSizeMB)
  );
  const configuredMinBytes = minSizeMB * MB;
  const configuredMaxBytes = Math.max(configuredMinBytes, maxSizeMB * MB);
  const maxHlsDuration = Math.min(1800, Math.max(1, Number(hlsDurationMax || hlsDuration) || 6));
  const minHlsDuration = Math.min(
    maxHlsDuration,
    Math.max(1, Number(hlsDurationMin || hlsDuration) || maxHlsDuration)
  );
  const durationRangeSec = mode === 'hls'
    ? { min: minHlsDuration, max: maxHlsDuration }
    : null;
  const randomized = configuredMinBytes !== configuredMaxBytes
    || (mode === 'hls' && minHlsDuration !== maxHlsDuration);
  const segments = [];

  const cipher = encrypted ? manifestCipherInfo(key) : null;

  const onPhase = (info) => {
    if (info.phase === 'encrypting') {
      progress('slice', 10 + ((info.index + 0.5) / info.total) * 76, `加密分片 ${info.index + 1}/${info.total}`, info);
    } else {
      progress('slice', 10 + (info.index / info.total) * 76, `读取分片 ${info.index + 1}/${info.total}`, info);
    }
  };

  const onSegment = async (message) => {
    const fileName = randomSegmentName(mode);
    const blob = message.encrypted
      ? new Blob([message.ciphertext], { type: 'application/octet-stream' })
      : new Blob([message.plain], { type: file.type || 'application/octet-stream' });
    await putBlob(segmentKey('staging', mediaId, message.index), blob, {
      backendId: 'staging',
      mediaId
    });
    segments.push({
      index: message.index,
      fileName,
      remoteName: fileName,
      startSec: message.startSec,
      endSec: message.endSec,
      sizeBytes: message.sizeBytes,
      sha256: message.sha256,
      ...(message.encrypted ? { nonce: toBase64(message.nonce), tag: toBase64(message.tag) } : {})
    });
    const percent = 10 + ((message.index + 1) / message.total) * 76;
    progress('slice', percent, `分片 ${message.index + 1}/${message.total} 已写入`, {
      done: message.index + 1,
      total: message.total
    });
  };

  try {
    const params = {
      mediaId,
      chunkSizeBytes: configuredMaxBytes,
      chunkSizeMinBytes: configuredMinBytes,
      chunkSizeMaxBytes: configuredMaxBytes,
      durationRangeSec,
      encrypted,
      keyRaw: key,
      durationSec: meta.durationSec
    };
    try {
      if (typeof Worker === 'undefined') throw new Error('Worker 不可用');
      await runWorker(file, params, { onSegment, onPhase });
    } catch (error) {
      if (error?.message === '已取消当前切片任务') throw error;
      if (segments.length === 0) {
        // Worker 不可用（旧浏览器 / 模块加载失败）时退化为主线程实现。
        await cleanupStaging(mediaId);
        await runInline(file, params, { onSegment, onPhase });
      } else {
        throw error;
      }
    }

    const totalBytes = segments.reduce((sum, segment) => sum + segment.sizeBytes, 0);
    if (totalBytes !== file.size) {
      throw new Error(`分片字节总数异常：预期 ${file.size}，实际 ${totalBytes}`);
    }
    segments.sort((a, b) => a.index - b.index);

    progress('finalize', 90, '写入索引与缩略图');

    let poster = null;
    if (posterBlob) {
      const bytes = new Uint8Array(await posterBlob.arrayBuffer());
      const posterSha = toBase64(await sha256Bytes(bytes));
      if (encrypted) {
        const nonce = randomBytes(24);
        const { ciphertext, tag } = xchachaEncrypt(key, bytes, { nonce, aad: utf8(`${mediaId}:poster`) });
        const encryptedPoster = new Blob([ciphertext], { type: 'application/octet-stream' });
        await putBlob(posterKey('staging', mediaId), encryptedPoster, { backendId: 'staging', mediaId });
        poster = {
          fileName: 'poster.jpg',
          mime: 'image/jpeg',
          encrypted: true,
          nonce: toBase64(nonce),
          tag: toBase64(tag),
          sha256: posterSha
        };
      } else {
        await putBlob(posterKey('staging', mediaId), posterBlob, { backendId: 'staging', mediaId });
        poster = {
          fileName: 'poster.jpg',
          mime: 'image/jpeg',
          encrypted: false,
          sha256: posterSha
        };
      }
    }

    const originalFileName = meta.fileName;
    const publicFileName = encrypted ? randomMediaName() : originalFileName;
    const privateMeta = encrypted
      ? sealPrivateMetadata(key, mediaId, { fileName: originalFileName })
      : null;
    const actualSizes = segments.map((segment) => segment.sizeBytes);
    const actualDurations = segments.map((segment) => Number((segment.endSec - segment.startSec).toFixed(3)));
    const manifest = buildManifest({
      mediaId,
      mode,
      encrypted,
      cipher,
      privateMeta,
      source: {
        fileName: publicFileName,
        mime: meta.mime,
        kind: meta.kind,
        container: meta.container,
        videoCodec: null,
        audioCodec: null,
        durationSec: meta.durationSec,
        width: meta.width,
        height: meta.height,
        frameRate: meta.frameRate,
        bitRate: meta.bitRate || 0,
        hlsCompatible: meta.hlsCompatible,
        hlsReason: meta.hlsReason,
        sizeBytes: meta.sizeBytes,
        probeNote: meta.probeNote || null
      },
      segments,
      poster,
      storageDirectory: directoryName || null,
      slice: {
        segmentSizeBytes: Math.max(1, Math.round(file.size / segments.length)),
        configuredSegmentSizeBytes: configuredMaxBytes,
        segmentSizeRangeBytes: { minBytes: configuredMinBytes, maxBytes: configuredMaxBytes },
        actualSegmentSizeRangeBytes: {
          minBytes: Math.min(...actualSizes),
          maxBytes: Math.max(...actualSizes)
        },
        hlsDurationSec: mode === 'hls' ? maxHlsDuration : null,
        hlsDurationRangeSec: mode === 'hls' ? durationRangeSec : null,
        actualHlsDurationRangeSec: mode === 'hls'
          ? { min: Math.min(...actualDurations), max: Math.max(...actualDurations) }
          : null,
        randomized
      },
      backend: {
        backendType: primaryBackend.type,
        backendRef: primaryBackend.id
      }
    });
    validateManifest(manifest);

    const manifestBlob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
    await putBlob(manifestKey('staging', mediaId), manifestBlob, { backendId: 'staging', mediaId });

    const now = new Date().toISOString();
    const media = {
      id: mediaId,
      fileName: meta.fileName,
      kind: meta.kind,
      mime: meta.mime,
      container: meta.container,
      sizeBytes: meta.sizeBytes,
      durationSec: meta.durationSec,
      width: meta.width,
      height: meta.height,
      bitRate: meta.bitRate || 0,
      frameRate: meta.frameRate || null,
      hlsCompatible: meta.hlsCompatible,
      subjectToHlsWarning: mode === 'hls' && meta.hlsCompatible === false,
      mode,
      encrypted,
      directoryName: directoryName || '',
      backendId: primaryBackend.id,
      backendIds: selectedBackends.map((entry) => entry.id),
      backendType: primaryBackend.type,
      backendRef: primaryBackend.id,
      status: 'ready',
      segmentCount: segments.length,
      uploadedSegments: 0,
      createdAt: now,
      updatedAt: now,
      manifest,
      error: null,
      source: 'import'
    };

    const { dbPut } = await import('../db.js');
    await dbPut('media', media);

    progress('finalize', 94, '切片完成，准备上传');
    await log('info', 'slice', `切片完成：${meta.fileName}`, {
      mediaId,
      mode,
      encrypted,
      segments: segments.length,
      sizeBytes: meta.sizeBytes
    });
    emit('media:added', media);
    return media;
  } catch (error) {
    await cleanupStaging(mediaId);
    await log('error', 'slice', `切片失败：${file.name} · ${error.message}`, { mediaId });
    throw error;
  }
}

export async function cleanupStaging(mediaId) {
  try {
    await deleteBlobsByPrefix(mediaPrefix('staging', mediaId));
  } catch {
    /* ignore */
  }
}
