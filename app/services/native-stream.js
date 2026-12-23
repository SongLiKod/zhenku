import {
  isDesktop,
  registerLazyStream,
  waitLazyStreamRequest,
  supplyLazyStreamSegment,
  failLazyStreamSegment,
  unregisterLazyStream
} from '../desktop.js';
import { toBase64 } from '../crypto/util.js';
import { sleep } from '../utils.js';

/**
 * Tauri 桌面端 / 移动端按需解密流。
 *
 * 原生侧启动 127.0.0.1 Range HTTP 服务；播放器请求哪段字节，原生侧再通过长轮询
 * 向页面要对应分片的明文。页面使用统一 SegmentLoader 惰性解析下载地址、解密并校验，
 * 因此不依赖 WebView 是否支持 Service Worker，也兼容旧版 manifest / 旧分片命名。
 */
export async function getNativeEncryptedStreamUrl(loader, media, options = {}) {
  if (!isDesktop()) return null;
  const table = loader?.table;
  if (!table?.segments?.length || !table.offsets?.length) return null;

  const registration = await registerLazyStream({
    size: Number(table.size) || Number(media.sizeBytes) || 0,
    contentType: media.mime || 'application/octet-stream',
    sizes: table.sizes
  });
  const streamId = registration.streamId;
  const url = registration.url;
  let stopped = false;

  const loop = (async () => {
    while (!stopped) {
      let request = null;
      try {
        request = await waitLazyStreamRequest(streamId, 4000);
      } catch (error) {
        if (stopped) break;
        await sleep(250);
        continue;
      }
      if (stopped) break;
      if (!request) continue;
      const index = Number(request.index);
      const requestId = request.requestId;
      try {
        const plain = await loader.loadPlain(index);
        if (stopped) break;
        const encoded = toBase64(plain);
        try {
          await supplyLazyStreamSegment(streamId, requestId, encoded);
        } catch (error) {
          await failLazyStreamSegment(streamId, requestId, error?.message || String(error)).catch(() => {});
        }
        loader.prefetch(index + 1);
      } catch (error) {
        if (stopped) break;
        await failLazyStreamSegment(
          streamId,
          requestId,
          error?.message || String(error)
        ).catch(() => {});
      }
    }
  })();

  return {
    url,
    streamId,
    async close() {
      stopped = true;
      try {
        await unregisterLazyStream(streamId);
      } catch {
        /* 清理失败不影响页面切换 */
      }
    }
  };
}
