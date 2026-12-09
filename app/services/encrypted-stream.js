import { remoteRequest } from '../adapters/remote-http.js';
import { requireMasterKey, securityState } from './security.js';

let swPromise = null;
let listenerBound = false;

function bindServiceWorkerMessages() {
  if (listenerBound || typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  listenerBound = true;
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const data = event.data || {};
    if (data.type !== 'zhenku-fetch-segment') return;
    const port = event.ports?.[0];
    if (!port) return;
    try {
      const response = await remoteRequest({
        method: 'GET',
        url: data.url,
        headers: data.headers || {}
      });
      if (response.status !== 200 && response.status !== 206) {
        throw new Error(`加密分片请求失败：HTTP ${response.status}`);
      }
      const body = response.body;
      const buffer = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      port.postMessage({ ok: true, body: buffer }, [buffer]);
    } catch (error) {
      port.postMessage({ ok: false, error: error.message || String(error) });
    }
  });
}

async function ensureServiceWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('当前环境不支持 Service Worker，无法按需解密播放');
  }
  if (swPromise) return swPromise;
  bindServiceWorkerMessages();
  swPromise = (async () => {
    await navigator.serviceWorker.register('/sw.js', { type: 'module', scope: '/' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
    const controller = navigator.serviceWorker.controller;
    if (!controller) throw new Error('Service Worker 尚未接管页面');
    return controller;
  })().catch((error) => {
    swPromise = null;
    throw error;
  });
  return swPromise;
}

function registerWithAck(controller, message, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('加密流注册超时')), timeoutMs);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      if (event.data?.ok) resolve(event.data);
      else reject(new Error(event.data?.error || '加密流注册失败'));
    };
    controller.postMessage(message, [channel.port2]);
  });
}

/**
 * 把加密素材注册成 Service Worker 虚拟流。
 * 视频只请求当前 Range；SW 按需读取相邻分片、解密、校验后转发。
 */
export async function getEncryptedStreamUrl(media, options = {}) {
  if (!media?.encrypted || !securityState().unlocked) return null;
  const key = requireMasterKey();
  if (!key) return null;

  const controller = await ensureServiceWorker();
  const segments = [...(media.manifest?.segments || [])]
    .sort((a, b) => a.index - b.index)
    .map((segment) => ({
      index: segment.index,
      sizeBytes: Number(segment.sizeBytes) || 0,
      nonce: segment.nonce,
      tag: segment.tag,
      sha256: segment.sha256 || null
    }));
  if (!segments.length) return null;

  const remoteSegments = Array.isArray(options.spec?.segments)
    ? options.spec.segments.map((segment) => ({
      url: segment.url,
      headers: segment.headers || {}
    }))
    : [];
  const localScopes = Array.isArray(options.localScopes) ? options.localScopes : [];
  const id = `enc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  await registerWithAck(controller, {
    type: 'register-encrypted-stream',
    id,
    mediaId: media.id,
    size: Number(media.sizeBytes) || 0,
    contentType: media.mime || 'application/octet-stream',
    key: key.slice(),
    segments,
    localScopes,
    remoteSegments
  });

  return `/__zhenku-encrypted/${encodeURIComponent(id)}`;
}

export async function unregisterEncryptedStream(url) {
  const match = /^\/__zhenku-encrypted\/(.+)$/.exec(String(url || ''));
  if (!match) return;
  try {
    const controller = await ensureServiceWorker();
    await registerWithAck(controller, {
      type: 'unregister-encrypted-stream',
      id: decodeURIComponent(match[1])
    }, 1200);
  } catch {
    /* 清理失败不影响播放 */
  }
}
