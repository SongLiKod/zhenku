import { xchachaDecrypt } from './app/crypto/xchacha.js';
import { fromBase64, sha256Bytes, toBase64, utf8 } from './app/crypto/util.js';

const STREAM_PREFIX = '/__zhenku-encrypted/';
const MAX_STREAMS = 8;
const CACHE_SEGMENTS = 6;
const CACHE_BYTES = 128 * 1024 * 1024;

const streams = new Map();
let dbPromise = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'register-encrypted-stream') {
    const state = {
      id: String(data.id),
      mediaId: String(data.mediaId),
      size: Number(data.size) || 0,
      contentType: data.contentType || 'application/octet-stream',
      key: data.key instanceof Uint8Array ? data.key : new Uint8Array(data.key || []),
      segments: Array.isArray(data.segments) ? data.segments : [],
      localScopes: Array.isArray(data.localScopes) ? data.localScopes : [],
      remoteSegments: Array.isArray(data.remoteSegments) ? data.remoteSegments : [],
      offsets: [],
      cache: new Map(),
      cacheBytes: 0,
      pending: new Map()
    };
    let offset = 0;
    for (const segment of state.segments) {
      state.offsets.push(offset);
      offset += Number(segment.sizeBytes) || 0;
    }
    state.size = state.size || offset;
    streams.set(state.id, state);
    while (streams.size > MAX_STREAMS) {
      const first = streams.keys().next().value;
      streams.delete(first);
    }
    event.ports?.[0]?.postMessage({ ok: true, id: state.id });
    return;
  }
  if (data.type === 'unregister-encrypted-stream') {
    streams.delete(String(data.id));
    event.ports?.[0]?.postMessage({ ok: true });
  }
});

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open('zhenku', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地数据库'));
    request.onupgradeneeded = () => {
      // 数据库由页面创建；这里只处理首次安装时的空库。
      const db = request.result;
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'key' });
    };
  });
  return dbPromise;
}

function readBlobRecord(db, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('blobs', 'readonly');
    const request = tx.objectStore('blobs').get(key);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function readLocalCiphertext(state, index) {
  if (!state.localScopes.length) return null;
  const db = await openDatabase();
  for (const scope of state.localScopes) {
    const key = `${scope}::${state.mediaId}::seg::${index}`;
    const record = await readBlobRecord(db, key).catch(() => null);
    if (record?.blob) return new Uint8Array(await record.blob.arrayBuffer());
  }
  return null;
}

async function fetchRemoteCiphertext(state, index) {
  const remote = state.remoteSegments[index];
  if (!remote?.url) throw new Error(`加密分片 ${index} 没有可用的远程地址`);
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const client = clients.find((entry) => entry.focused) || clients[0];
  if (!client) throw new Error('没有可用页面代理解密分片');
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      reject(new Error(`获取加密分片 ${index} 超时`));
    }, 120000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      const data = event.data || {};
      if (data.ok && data.body) resolve(new Uint8Array(data.body));
      else reject(new Error(data.error || `获取加密分片 ${index} 失败`));
    };
    client.postMessage({
      type: 'zhenku-fetch-segment',
      url: remote.url,
      headers: remote.headers || {}
    }, [channel.port2]);
  });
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

async function decryptSegment(state, index) {
  if (state.cache.has(index)) {
    const value = state.cache.get(index);
    state.cache.delete(index);
    state.cache.set(index, value);
    return value;
  }
  if (state.pending.has(index)) return state.pending.get(index);
  const task = (async () => {
    const segment = state.segments[index];
    if (!segment) throw new Error(`加密分片 ${index} 不存在`);
    let ciphertext = await readLocalCiphertext(state, index);
    if (!ciphertext) ciphertext = await fetchRemoteCiphertext(state, index);
    if (!ciphertext) throw new Error(`无法读取加密分片 ${index}`);
    const plain = xchachaDecrypt(
      state.key,
      fromBase64(segment.nonce),
      ciphertext,
      fromBase64(segment.tag),
      { aad: utf8(`${state.mediaId}:${index}`) }
    );
    if (segment.sizeBytes && plain.length !== Number(segment.sizeBytes)) {
      throw new Error(`分片 ${index} 解密后大小不符`);
    }
    if (segment.sha256) {
      const digest = toBase64(await sha256Bytes(plain));
      if (digest !== segment.sha256) throw new Error(`分片 ${index} 完整性校验失败`);
    }
    state.cache.set(index, plain);
    state.cacheBytes += plain.byteLength;
    trimCache(state);
    return plain;
  })();
  state.pending.set(index, task);
  try {
    return await task;
  } finally {
    state.pending.delete(index);
  }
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
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (remaining <= 0) {
          controller.close();
          return;
        }
        const plain = await decryptSegment(state, current);
        if (segmentOffset >= plain.length) {
          current += 1;
          segmentOffset = 0;
          if (current >= state.segments.length) {
            controller.close();
            return;
          }
          return;
        }
        const length = Math.min(remaining, plain.length - segmentOffset);
        controller.enqueue(plain.slice(segmentOffset, segmentOffset + length));
        segmentOffset += length;
        remaining -= length;
        if (segmentOffset >= plain.length) {
          current += 1;
          segmentOffset = 0;
        }
      } catch (error) {
        controller.error(error);
      }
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
