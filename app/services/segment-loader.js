import { getBlob, segmentKey } from '../db.js';
import { createAdapter } from '../adapters/index.js';
import { getBackend } from './backends.js';
import { playbackScopes } from './playback.js';
import {
  checkManifestFingerprint,
  fingerprint,
  isUnlocked,
  requireMasterKey
} from './security.js';
import { xchachaDecrypt } from '../crypto/xchacha.js';
import { fromBase64, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';
import { remoteRequest } from '../adapters/remote-http.js';
import { sleep } from '../utils.js';

function lockedError() {
  const error = new Error('该素材已加密，请先解锁主密钥');
  error.code = 'LOCKED';
  return error;
}

/** 按 index 排序后的分片表与字节偏移，供 Range 流、原生流和按需解密共用。 */
export function buildSegmentTable(manifest, sizeBytes = 0) {
  const segments = [...(manifest?.segments || [])].sort((a, b) => a.index - b.index);
  const offsets = [];
  const sizes = [];
  let offset = 0;
  for (const segment of segments) {
    offsets.push(offset);
    const size = Number(segment.sizeBytes) || 0;
    sizes.push(size);
    offset += size;
  }
  return {
    segments,
    offsets,
    sizes,
    size: Number(sizeBytes) || offset
  };
}

/** 二进制搜索：给定文件字节偏移，返回所在分片下标。 */
export function segmentIndexAtOffset(table, offset) {
  const offsets = table?.offsets || [];
  if (!offsets.length) return 0;
  const target = Math.max(0, Number(offset) || 0);
  let low = 0;
  let high = offsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = offsets[mid];
    const next = mid + 1 < offsets.length ? offsets[mid + 1] : table.size;
    if (target < start) high = mid - 1;
    else if (target >= next) low = mid + 1;
    else return mid;
  }
  return Math.max(0, Math.min(offsets.length - 1, low));
}

async function withRetry(task, { attempts = 3, baseDelayMs = 150 } = {}) {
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

function scopeLabel(scope) {
  if (scope === 'staging') return '暂存';
  return getBackend(scope)?.name || scope;
}

function segmentMeta(media, segment) {
  return {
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
}

/**
 * 加密 / 未加密素材的统一按需分片加载器。
 *
 * 关键点：
 * - 只处理当前播放或 seek 覆盖到的分片，不会在起播前遍历全部分片；
 * - 远端下载地址按需解析（每个后端一个惰性 resolver），不会预解析几百个签名地址；
 * - 先查本机 IndexedDB 副本，再按 playbackScopes 依次尝试远端后端；
 * - 解密后做 SHA-256 校验，并只在内存保留少量最近分片（默认 3 片 / 64MB）。
 */
export function createSegmentLoader(media, options = {}) {
  if (!media) throw new Error('媒体不存在');
  if (!media.manifest || !Array.isArray(media.manifest.segments)) {
    throw new Error('索引缺失，无法播放');
  }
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
  const table = buildSegmentTable(media.manifest, media.sizeBytes);
  if (!table.segments.length) throw new Error('索引缺少分片清单');
  const scopes = playbackScopes(media);
  const segmentByIndex = new Map(table.segments.map((segment) => [segment.index, segment]));

  const maxCacheSegments = Math.max(0, Number(options.maxCacheSegments ?? 3));
  const maxCacheBytes = Math.max(0, Number(options.maxCacheBytes ?? 64 * 1024 * 1024));
  const cache = new Map();
  let cacheBytes = 0;
  const inflight = new Map();
  const resolvers = new Map();
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  let disposed = false;

  function emit(event) {
    if (disposed) return;
    try {
      onEvent(event);
    } catch {
      /* 进度回调失败不影响播放 */
    }
  }

  function cacheGet(index) {
    if (!cache.has(index)) return null;
    const value = cache.get(index);
    cache.delete(index);
    cache.set(index, value);
    return value;
  }

  function cachePut(index, plain) {
    if (!maxCacheSegments || !maxCacheBytes) return;
    if (!plain || plain.byteLength > maxCacheBytes) return;
    if (cache.has(index)) {
      const previous = cache.get(index);
      cache.delete(index);
      cacheBytes -= previous?.byteLength || 0;
    }
    cache.set(index, plain);
    cacheBytes += plain.byteLength;
    while (cache.size > maxCacheSegments || cacheBytes > maxCacheBytes) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      const value = cache.get(first);
      cache.delete(first);
      cacheBytes -= value?.byteLength || 0;
    }
  }

  async function discardResolver(scope) {
    const entry = resolvers.get(scope);
    resolvers.delete(scope);
    if (!entry) return;
    try {
      const resolver = await entry;
      if (typeof resolver?.dispose === 'function') resolver.dispose();
    } catch {
      /* ignore */
    }
  }

  function resolverFor(scope, adapter) {
    if (typeof adapter.createStreamResolver !== 'function') return null;
    if (!resolvers.has(scope)) {
      const promise = Promise.resolve()
        .then(() => adapter.createStreamResolver(media))
        .then((resolver) => resolver || null)
        .catch((error) => {
          if (resolvers.get(scope) === promise) resolvers.delete(scope);
          throw error;
        });
      resolvers.set(scope, promise);
    }
    return resolvers.get(scope);
  }

  async function remoteCiphertext(scope, adapter, segment, attempt) {
    const keyName = segmentKey(scope, media.id, segment.index);
    const meta = segmentMeta(media, segment);
    if (attempt > 0) await discardResolver(scope);

    let source = null;
    const lazy = resolverFor(scope, adapter);
    if (lazy) {
      const resolver = await lazy;
      if (resolver?.resolveSegment) {
        source = await resolver.resolveSegment(segment.index, { media, segment });
      }
    }

    if (source?.url) {
      const headers = source.headers || {};
      const response = await remoteRequest({
        method: 'GET',
        url: source.url,
        headers,
        proxyUrl: source.proxyUrl || '/api/webdav-proxy'
      });
      if (response.status !== 200 && response.status !== 206) {
        const error = new Error(`分片 ${segment.index} 下载失败：HTTP ${response.status}`);
        error.status = response.status;
        if (response.status === 401 || response.status === 403) await discardResolver(scope);
        throw error;
      }
      return response.body;
    }

    // 适配器没有惰性解析器时回退到原有 download(key, meta)，兼容旧后端实现。
    const blob = await adapter.download(keyName, meta);
    if (!blob) throw new Error(`分片 ${segment.index} 缺失`);
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function verifyAndDecrypt(segment, cipherBytes) {
    if (segment.sizeBytes && cipherBytes.byteLength !== Number(segment.sizeBytes)) {
      throw new Error(
        `分片 ${segment.index} 大小不一致：预期 ${segment.sizeBytes}，实际 ${cipherBytes.byteLength}`
      );
    }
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
    if (segment.sha256) {
      const digest = toBase64(await sha256Bytes(plain));
      if (digest !== segment.sha256) {
        throw new Error(`分片 ${segment.index} 完整性校验失败，文件可能被篡改`);
      }
    }
    return plain;
  }

  async function loadFromScope(scope, segment) {
    // 1) 本机 IndexedDB 副本：staging 与所有 scope 都可能有分片句柄。
    try {
      const local = await getBlob(segmentKey(scope, media.id, segment.index));
      if (local) {
        const bytes = new Uint8Array(await local.arrayBuffer());
        if (segment.sizeBytes && bytes.byteLength !== Number(segment.sizeBytes)) {
          throw new Error(
            `分片 ${segment.index} 大小不一致：预期 ${segment.sizeBytes}，实际 ${bytes.byteLength}`
          );
        }
        return { bytes, source: 'local' };
      }
    } catch (error) {
      if (/大小不一致/.test(error.message)) throw error;
    }

    if (scope === 'staging') {
      throw new Error(`暂存分片 ${segment.index} 不存在`);
    }

    const backend = getBackend(scope);
    if (!backend) throw new Error(`存储后端 ${scope} 已删除`);
    if (backend.type === 'local') {
      throw new Error(`本机分片 ${segment.index} 不存在`);
    }
    const adapter = createAdapter(backend);
    const bytes = await withRetry(
      (attempt) => remoteCiphertext(scope, adapter, segment, attempt),
      { attempts: 3, baseDelayMs: 120 }
    );
    if (!bytes || !bytes.byteLength) throw new Error(`分片 ${segment.index} 为空`);
    return { bytes, source: 'remote' };
  }

  async function loadPlainUncached(index) {
    const segment = segmentByIndex.get(index);
    if (!segment) throw new Error(`分片 ${index} 不存在`);
    const total = table.segments.length;
    emit({ phase: 'loading', index, total });
    const tried = [];
    let lastError = null;
    for (const scope of scopes) {
      if (disposed) throw new Error('已取消');
      tried.push(scopeLabel(scope));
      try {
        const { bytes, source } = await loadFromScope(scope, segment);
        const plain = await verifyAndDecrypt(segment, bytes);
        cachePut(index, plain);
        emit({ phase: 'loaded', index, total, source });
        return plain;
      } catch (error) {
        lastError = error;
        // 大小不符 / 校验失败：多后端场景下继续尝试下一个副本。
      }
    }
    const suffix = tried.length ? `（已尝试：${tried.join('、')}）` : '';
    throw new Error(`${lastError?.message || `分片 ${index} 缺失，无法还原`}${suffix}`);
  }

  function loadPlain(index) {
    const numeric = Number(index);
    if (!Number.isInteger(numeric) || numeric < 0) return Promise.reject(new Error('分片序号非法'));
    if (disposed) return Promise.reject(new Error('已取消'));
    const cached = cacheGet(numeric);
    if (cached) return Promise.resolve(cached);
    if (inflight.has(numeric)) return inflight.get(numeric);
    const task = loadPlainUncached(numeric).finally(() => {
      if (inflight.get(numeric) === task) inflight.delete(numeric);
    });
    inflight.set(numeric, task);
    return task;
  }

  function prefetch(index) {
    const numeric = Number(index);
    if (disposed || !Number.isInteger(numeric) || numeric < 0 || numeric >= table.segments.length) return;
    if (cache.has(numeric) || inflight.has(numeric)) return;
    const timer = setTimeout(() => {
      if (disposed) return;
      loadPlain(numeric).catch(() => {});
    }, 0);
    if (typeof timer?.unref === 'function') timer.unref();
  }

  function dispose() {
    disposed = true;
    cache.clear();
    cacheBytes = 0;
    for (const scope of [...resolvers.keys()]) {
      discardResolver(scope);
    }
  }

  return {
    mediaId: media.id,
    encrypted: Boolean(media.encrypted),
    table,
    segments: table.segments,
    size: table.size,
    loadPlain,
    prefetch,
    dispose,
    get cachedBytes() {
      return cacheBytes;
    },
    get cachedSegments() {
      return [...cache.keys()];
    }
  };
}
