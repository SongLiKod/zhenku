/**
 * Tauri 桌面端桥接层。
 *
 * 浏览器环境下所有函数都会安全降级，不影响现有 Web 客户端。
 * Tauri 配置启用 withGlobalTauri 后，可通过 window.__TAURI__.core.invoke 调用 Rust 命令。
 */

function tauriCore() {
  if (typeof window === 'undefined') return null;
  return window.__TAURI__?.core || null;
}

export function isDesktop() {
  return Boolean(tauriCore()?.invoke);
}

async function invoke(command, args) {
  const core = tauriCore();
  if (!core?.invoke) throw new Error('当前不在 Tauri 桌面端环境中');
  return core.invoke(command, args);
}

/** 获取桌面端平台、版本与 FFmpeg 检测结果。 */
export async function getDesktopInfo() {
  if (!isDesktop()) return null;
  try {
    return await invoke('desktop_info');
  } catch {
    return null;
  }
}

/**
 * 调用系统保存对话框写入文件。
 * 返回保存路径；用户取消时返回 null。
 */
export async function saveFileNative(fileName, blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // Tauri 默认 IPC 使用 JSON，这里传普通数组；适合当前 Web 端同样受内存限制的导出场景。
  return invoke('save_file', { fileName, bytes: Array.from(bytes) });
}

/** 选择本机 FFmpeg 可执行文件并返回路径（仅保存到本次会话的桌面端设置）。 */
export async function pickFfmpegPath() {
  if (!isDesktop()) return null;
  return invoke('pick_ffmpeg');
}

/**
 * 通过 Rust 侧发起 HTTP 请求，绕过浏览器 CORS。
 * body 与响应体使用 base64，便于 WebDAV / 私有 API 适配器统一处理二进制。
 */
export async function nativeHttpRequest({ method, url, headers = {}, bodyBase64 = null }) {
  if (!isDesktop()) throw new Error('原生 HTTP 仅在桌面端可用');
  return invoke('http_request', {
    input: { method, url, headers, bodyBase64 }
  });
}

/** 在 Rust 侧计算 MD5，避免在 JS 中实现摘要算法。 */
export async function md5HexBase64(bodyBase64) {
  if (!isDesktop()) throw new Error('MD5 原生计算仅在桌面端可用');
  return invoke('md5_hex_base64', { input: bodyBase64 });
}

/**
 * 执行原生 FFmpeg 命令。
 * Android 走 FFmpegKit，桌面端走本机 ffmpeg 可执行文件。
 */
export async function ffmpegExecute(command) {
  if (!isDesktop()) throw new Error('原生 FFmpeg 仅在桌面端或移动 App 内可用');
  return invoke('ffmpeg_execute', { command });
}

/** 注册一个本地 Range 流，返回可直接交给 video/audio/img 的 URL。 */
export async function registerStreamUrl(spec) {
  if (!isDesktop()) throw new Error('本地 Range 流仅在桌面端或移动 App 内可用');
  return invoke('register_stream', { spec });
}

/** 注册按需解密流：只传分片大小表，播放器请求哪片再由页面提供明文。 */
export async function registerLazyStream(spec) {
  if (!isDesktop()) throw new Error('按需解密流仅在桌面端或移动 App 内可用');
  return invoke('register_lazy_stream', { spec });
}

/** 长轮询等待原生流需要的下一个分片序号；超时返回 null。 */
export async function waitLazyStreamRequest(streamId, timeoutMs = 5000) {
  if (!isDesktop()) return null;
  return invoke('stream_wait_request', { streamId, timeoutMs });
}

/** 页面按需解密分片后回填给原生流（base64 传输）。 */
export async function supplyLazyStreamSegment(streamId, requestId, dataBase64) {
  if (!isDesktop()) throw new Error('按需解密流仅在桌面端或移动 App 内可用');
  return invoke('stream_supply_segment', { streamId, requestId, dataBase64 });
}

/** 通知原生流某个分片读取 / 解密失败，让播放器立即收到错误信息。 */
export async function failLazyStreamSegment(streamId, requestId, error) {
  if (!isDesktop()) return;
  return invoke('stream_fail_segment', { streamId, requestId, error: String(error || '分片读取失败') });
}

/** 释放原生按需解密流及其中缓存的分片明文。 */
export async function unregisterLazyStream(streamId) {
  if (!isDesktop()) return;
  return invoke('unregister_lazy_stream', { streamId });
}
