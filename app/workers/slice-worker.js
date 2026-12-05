import { createSegments } from '../core/segmenter.js';

/**
 * 切片 Worker：把 SHA-256 / XChaCha20-Poly1305 从主线程移走，
 * 避免大分片加密时界面卡死。主线程只负责写入 IndexedDB 与进度渲染。
 */
self.onmessage = async (event) => {
  const payload = event.data || {};
  if (payload.type !== 'start') return;
  const { file, mediaId, chunkSizeBytes, chunkSizeMinBytes, chunkSizeMaxBytes, durationRangeSec, encrypted, keyRaw, durationSec } = payload;

  const postPhase = (info) => {
    self.postMessage({ type: 'progress', ...info });
  };

  try {
    const iterator = createSegments(file, {
      mediaId,
      chunkSizeBytes,
      chunkSizeMinBytes,
      chunkSizeMaxBytes,
      durationRangeSec: durationRangeSec || null,
      encrypted,
      key: encrypted ? new Uint8Array(keyRaw) : null,
      durationSec,
      onPhase: postPhase
    });

    for await (const segment of iterator) {
      const message = {
        type: 'segment',
        index: segment.index,
        total: segment.total,
        sizeBytes: segment.sizeBytes,
        startSec: segment.startSec,
        endSec: segment.endSec,
        sha256: segment.sha256,
        encrypted: segment.encrypted
      };
      if (segment.encrypted) {
        message.nonce = segment.nonce;
        message.tag = segment.tag;
        message.ciphertext = segment.data.buffer;
        self.postMessage(message, [message.ciphertext]);
      } else {
        message.plain = segment.data.buffer;
        self.postMessage(message, [message.plain]);
      }
    }
    self.postMessage({ type: 'done' });
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
