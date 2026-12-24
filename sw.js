/**
 * 帧库 Service Worker（Web 端加密 / 大文件虚拟 Range 流）。
 *
 * 设计：
 * - 页面只向 SW 注册分片表（大小、总字节、MIME），不把全部分片读入内存；
 * - 浏览器 `<video>/<audio>` 请求哪段 Range，SW 才通过 MessagePort 向页面要
 *   当前 Range 覆盖到的分片明文（页面按需惰性解析下载地址、解密、校验 SHA-256）；
 * - SW 只保留少量最近分片，按顺序把字节以小流形式转发给播放器，不会等全部分片完成。
 */

const STREAM_PREFIX = '/__zhenku-encrypted/';
const MAX_STREAMS = 8;
const CACHE_SEGMENTS = 3;
const CACHE_BYTES = 48 * 1024 * 1024;

const streams = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function rejectStreamPending(state, error) {
  for (const pending of state.pendingRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  state.pendingRequests.clear();
}

function trimCache(state) {
  while (state.cache.size > CACHE_SEGMENTS || state.cacheBytes > CACHE_BYTES) {
    const first = state.cache.keys().next().value;
    if (first === undefined) break;
    const value = state.cache.get(first);
    state.cache.delete(first);
    state.cacheBytes -= value?.byteLength || 0;
  }
}

function bindPort(state, port) {
  state.port = port;
  if (!port) return;
  port.onmessage = (event) => {
    const data = event.data || {};
    if (data.type !== 'segment') return;
    const pending = state.pendingRequests.get(data.requestId);
    if (!pending) return;
    state.pendingRequests.delete(data.requestId);
    clearTimeout(pending.timer);
    if (!data.ok) {
      pending.reject(new Error(data.error || `分片 ${pending.index} 读取失败`));
      return;
    }
    const buffer = data.body;
    if (!buffer) {
      pending.reject(new Error(`分片 ${pending.index} 内容为空`));
      return;
    }
    const plain = new Uint8Array(buffer);
    if (state.cache.has(pending.index)) {
      state.cacheBytes -= state.cache.get(pending.index)?.byteLength || 0;
      state.cache.delete(pending.index);
    }
    state.cache.set(pending.index, plain);
    state.cacheBytes += plain.byteLength;
    trimCache(state);
    pending.resolve(plain);
  };
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'claim-clients') {
    event.waitUntil(
      self.clients
        .claim()
        .then(() => event.ports?.[0]?.postMessage({ ok: true }))
        .catch((error) => event.ports?.[0]?.postMessage({ ok: false, error: error?.message || String(error) }))
    );
    return;
  }
  if (data.type === 'register-encrypted-stream') {
    const state = {
      id: String(data.id),
      mediaId: String(data.mediaId),
      size: Number(data.size) || 0,
      contentType: data.contentType || 'application/octet-stream',
      offsets: Array.isArray(data.offsets) ? data.offsets.map(Number) : [],
      sizes: Array.isArray(data.sizes) ? data.sizes.map(Number) : [],
      cache: new Map(),
      cacheBytes: 0,
      pendingRequests: new Map(),
      nextRequestId: 0,
      port: null
    };
    state.size = state.size || state.offsets.reduce((sum, value, index) => sum + (state.sizes[index] || 0), 0);
    bindPort(state, event.ports?.[1] || null);
    streams.set(state.id, state);
    while (streams.size > MAX_STREAMS) {
      const firstId = streams.keys().next().value;
      const first = streams.get(firstId);
      if (first) {
        rejectStreamPending(first, new Error('加密流已被新的播放会话替换'));
        try {
          first.port?.close();
        } catch {
          /* ignore */
        }
      }
      streams.delete(firstId);
    }
    event.ports?.[0]?.postMessage({ ok: true, id: state.id });
    event.ports?.[0]?.close?.();
    return;
  }
  if (data.type === 'unregister-encrypted-stream') {
    const state = streams.get(String(data.id));
    if (state) {
      rejectStreamPending(state, new Error('加密流已关闭'));
      try {
        state.port?.close();
      } catch {
        /* ignore */
      }
      streams.delete(state.id);
    }
    event.ports?.[0]?.postMessage({ ok: true });
    event.ports?.[0]?.close?.();
  }
});

function requestSegment(state, index) {
  if (state.cache.has(index)) {
    const value = state.cache.get(index);
    state.cache.delete(index);
    state.cache.set(index, value);
    return Promise.resolve(value);
  }
  const port = state.port;
  if (!port) return Promise.reject(new Error('加密流通道已断开，请重新打开播放器'));
  const requestId = ++state.nextRequestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pendingRequests.delete(requestId);
      reject(new Error(`等待页面解密分片 ${index} 超时`));
    }, 180000);
    state.pendingRequests.set(requestId, { resolve, reject, index, timer });
    port.postMessage({ type: 'get-segment', requestId, index });
  });
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  const left = match[1];
  const right = match[2];
  let start;
  let end;
  if (!left) {
    const suffix = Number(right);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(left);
    end = right ? Number(right) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1), partial: true };
}

function segmentIndexAt(state, offset) {
  let low = 0;
  let high = state.offsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = state.offsets[mid];
    const next = mid + 1 < state.offsets.length ? state.offsets[mid + 1] : state.size;
    if (offset < start) high = mid - 1;
    else if (offset >= next) low = mid + 1;
    else return mid;
  }
  return Math.max(0, Math.min(state.offsets.length - 1, low));
}

function headersFor(state, range) {
  const headers = {
    'Content-Type': state.contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  };
  if (range.partial) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${state.size}`;
    headers['Content-Length'] = String(range.end - range.start + 1);
  } else {
    headers['Content-Length'] = String(state.size);
  }
  return headers;
}

async function handleStream(request, id) {
  const state = streams.get(id);
  if (!state) {
    return new Response('encrypted stream not registered', { status: 404 });
  }
  if (!state.size || !state.offsets.length) {
    return new Response('encrypted stream empty', { status: 416 });
  }
  const range = parseRange(request.headers.get('range'), state.size);
  if (!range) {
    return new Response('range not satisfiable', {
      status: 416,
      headers: { 'Content-Range': `bytes */${state.size}` }
    });
  }
  const headers = headersFor(state, range);
  if (request.method === 'HEAD') {
    return new Response(null, { status: range.partial ? 206 : 200, headers });
  }

  let current = segmentIndexAt(state, range.start);
  let segmentOffset = range.start - state.offsets[current];
  let remaining = range.end - range.start + 1;
  let cancelled = false;
  const body = new ReadableStream({
    async pull(controller) {
      if (cancelled) return;
      try {
        if (remaining <= 0) {
          controller.close();
          return;
        }
        if (current >= state.sizes.length) {
          controller.close();
          return;
        }
        const plain = await requestSegment(state, current);
        if (cancelled) return;
        if (segmentOffset >= plain.length) {
          current += 1;
          segmentOffset = 0;
          return;
        }
        const length = Math.min(remaining, plain.length - segmentOffset);
        controller.enqueue(plain.subarray(segmentOffset, segmentOffset + length));
        segmentOffset += length;
        remaining -= length;
        if (segmentOffset >= plain.length) {
          current += 1;
          segmentOffset = 0;
        }
        if (remaining <= 0) controller.close();
      } catch (error) {
        if (!cancelled) controller.error(error);
      }
    },
    cancel() {
      cancelled = true;
    }
  });
  return new Response(body, { status: range.partial ? 206 : 200, headers });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(STREAM_PREFIX)) return;
  const id = decodeURIComponent(url.pathname.slice(STREAM_PREFIX.length));
  event.respondWith(handleStream(event.request, id));
});
