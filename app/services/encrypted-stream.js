let swPromise = null;
const activeStreams = new Map();

function closeStream(id) {
  const entry = activeStreams.get(id);
  if (!entry) return;
  activeStreams.delete(id);
  try {
    entry.port.close();
  } catch {
    /* ignore */
  }
}

async function ensureServiceWorker() {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    throw new Error('当前页面不是安全上下文（需 localhost 或 HTTPS），无法使用 Service Worker 流式播放');
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('当前环境不支持 Service Worker，无法按需解密流式播放');
  }
  if (swPromise) return swPromise;
  swPromise = (async () => {
    const registration = await navigator.serviceWorker.register('/sw.js', { type: 'module', scope: '/' });
    try {
      await registration.update();
    } catch {
      /* 离线或更新检查失败时继续使用已安装的 SW */
    }
    await navigator.serviceWorker.ready;
    let controller = navigator.serviceWorker.controller;
    // 首次加载或升级 SW 时等待 clients.claim()/controllerchange，避免直接回退到整片重组。
    // 硬刷新后 active SW 已存在但页面暂时不受控，此时无需空等 4 秒，直接请求 SW claim。
    if (controller && (registration.installing || registration.waiting)) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          navigator.serviceWorker.removeEventListener('controllerchange', finish);
          resolve();
        };
        const timer = setTimeout(finish, 4000);
        navigator.serviceWorker.addEventListener('controllerchange', finish);
      });
      controller = navigator.serviceWorker.controller;
    }
    if (!controller) {
      // 硬刷新 / 首次打开时页面可能暂时不受 active SW 控制；请求 SW 主动 clients.claim()。
      try {
        const registration = await navigator.serviceWorker.ready;
        const worker = registration.active || registration.waiting;
        if (worker) {
          const claimed = new Promise((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              navigator.serviceWorker.removeEventListener('controllerchange', finish);
              resolve();
            };
            const timer = setTimeout(finish, 2000);
            navigator.serviceWorker.addEventListener('controllerchange', finish);
          });
          worker.postMessage({ type: 'claim-clients' });
          await claimed;
        }
      } catch {
        /* ignore */
      }
      controller = navigator.serviceWorker.controller;
    }
    if (!controller) throw new Error('Service Worker 尚未接管页面，无法流式播放');
    return controller;
  })().catch((error) => {
    swPromise = null;
    throw error;
  });
  return swPromise;
}

function postWithAck(controller, message, transfer = [], timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('加密流通道响应超时')), timeoutMs);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      if (event.data?.ok) resolve(event.data);
      else reject(new Error(event.data?.error || '加密流通道操作失败'));
    };
    controller.postMessage(message, [channel.port2, ...transfer]);
  });
}

function bindSegmentChannel(port, loader, id) {
  port.onmessage = async (event) => {
    const data = event.data || {};
    if (data.type !== 'get-segment') return;
    const requestId = data.requestId;
    const index = Number(data.index);
    try {
      const plain = await loader.loadPlain(index);
      if (!activeStreams.has(id)) {
        port.postMessage({ type: 'segment', requestId, ok: false, error: '加密流已关闭' });
        return;
      }
      // SW 缓存可能持有这块 buffer，不能把 loader 缓存本身 transfer 过去，复制一份再转移。
      const copy = plain.slice();
      port.postMessage(
        { type: 'segment', requestId, ok: true, body: copy.buffer },
        [copy.buffer]
      );
      loader.prefetch(index + 1);
    } catch (error) {
      port.postMessage({
        type: 'segment',
        requestId,
        ok: false,
        error: error?.message || String(error)
      });
    }
  };
}

/**
 * 把加密素材注册成 Service Worker 虚拟 Range 流。
 * 页面只传分片表；播放器请求哪段 Range，SW 再通过 MessagePort 向页面取该分片明文。
 */
export async function getEncryptedStreamUrl(media, options = {}) {
  if (!media?.encrypted) return null;
  const loader = options.loader;
  if (!loader?.loadPlain || !loader?.table) {
    throw new Error('缺少按需分片加载器，无法建立加密流');
  }
  const table = loader.table;
  if (!table.segments.length || !table.offsets.length) return null;

  const controller = await ensureServiceWorker();
  const id = `enc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const segmentChannel = new MessageChannel();
  activeStreams.set(id, { port: segmentChannel.port1, loader });
  bindSegmentChannel(segmentChannel.port1, loader, id);

  try {
    await postWithAck(
      controller,
      {
        type: 'register-encrypted-stream',
        id,
        mediaId: media.id,
        size: Number(table.size) || Number(media.sizeBytes) || 0,
        contentType: media.mime || 'application/octet-stream',
        offsets: table.offsets,
        sizes: table.sizes
      },
      [segmentChannel.port2],
      5000
    );
  } catch (error) {
    closeStream(id);
    throw error;
  }

  return `/__zhenku-encrypted/${encodeURIComponent(id)}`;
}

export async function unregisterEncryptedStream(url) {
  const match = /^\/__zhenku-encrypted\/(.+)$/.exec(String(url || ''));
  if (!match) return;
  const id = decodeURIComponent(match[1]);
  closeStream(id);
  try {
    const controller = await ensureServiceWorker();
    await postWithAck(
      controller,
      { type: 'unregister-encrypted-stream', id },
      [],
      1500
    );
  } catch {
    /* 清理失败不影响播放 */
  }
}
