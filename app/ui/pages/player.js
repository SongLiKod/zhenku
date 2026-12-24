import { on } from '../../bus.js';
import { getMedia } from '../../services/media.js';
import { assembleMedia, exportMedia, segmentIndexForTime, playbackScopes } from '../../services/playback.js';
import { getCloudStreamUrl, clearCloudStreamUrl } from '../../services/cloud.js';
import { getEncryptedStreamUrl, unregisterEncryptedStream } from '../../services/encrypted-stream.js';
import { getNativeEncryptedStreamUrl } from '../../services/native-stream.js';
import { createSegmentLoader } from '../../services/segment-loader.js';
import { detectTsPlayback, createTsMsePlayer } from '../../services/ts-mse-player.js';
import { isDesktop } from '../../desktop.js';
import { getBlob, segmentKey } from '../../db.js';
import { getBackend } from '../../services/backends.js';
import { securityState } from '../../services/security.js';
import { log } from '../../services/logs.js';
import { ensureUnlocked } from '../../ui/key-dialogs.js';
import { icon } from '../../ui/icons.js';
import { navigate, refreshRoute } from '../../ui/router.js';
import {
  escapeHtml,
  formatBytes,
  formatDuration,
  mapLimit
} from '../../utils.js';
import { pageHead, toast } from '../../ui/components.js';
import { enhanceVideoFullscreen, resetVideoFullscreen } from '../../ui/video-fullscreen.js';
import { enhanceImageFullscreen, closeImageLightbox } from '../../ui/image-lightbox.js';

function lockedView(media) {
  return `
    <div class="card" style="margin-top:16px">
      <div class="card-body">
        <div class="preview-lock">
          <div class="lock-big">${icon('lock', 25)}</div>
          <h3>加密素材已锁定</h3>
          <p>需要解锁主密钥才能拉取并解密分片。密钥不会离开本机。</p>
          <button class="btn primary" id="playerUnlock" style="margin-top:14px">${icon('unlock')}解锁并播放</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * 未加密素材的本地流式播放：只读取分片 Blob 句柄并按顺序组合成 Blob，
 * 不把所有字节一次性 arrayBuffer 进内存，浏览器可以边读边播。
 */
async function buildLocalStreamBlob(media, onProgress = () => {}) {
  const segments = [...(media.manifest?.segments || [])].sort((a, b) => a.index - b.index);
  if (!segments.length) return null;
  const scopes = playbackScopes(media);
  let done = 0;
  const parts = await mapLimit(segments, 6, async (segment) => {
    for (const scope of scopes) {
      let blob = null;
      try {
        blob = await getBlob(segmentKey(scope, media.id, segment.index));
      } catch {
        blob = null;
      }
      if (!blob) continue;
      if (segment.sizeBytes && blob.size !== Number(segment.sizeBytes)) continue;
      done++;
      onProgress(done, segments.length);
      return blob;
    }
    return null;
  });
  if (parts.some((part) => !part)) return null;
  return new Blob(parts, { type: media.mime || 'application/octet-stream' });
}

export async function render(root, params) {
  const media = await getMedia(params.id);
  if (!media) {
    root.innerHTML = `
      <div class="detail-top"><a class="back-link" href="#/library">${icon('arrowLeft', 15)}返回媒体库</a></div>
      <div class="card"><div class="card-body">
        <div class="empty">
          <div class="empty-icon">${icon('alert', 28)}</div>
          <div class="empty-title">媒体不存在</div>
          <div class="empty-desc">它可能已被删除，请返回媒体库重新选择。</div>
          <div class="btn-row"><button class="btn primary" id="playerBack">${icon('library')}返回媒体库</button></div>
        </div>
      </div></div>
    `;
    root.querySelector('#playerBack')?.addEventListener('click', () => navigate('/library'));
    return;
  }

  const displayName = media.displayName || media.fileName;
  if (!['image', 'video', 'audio'].includes(media.kind)) {
    root.innerHTML = `
      <div class="detail-top">
        <a class="back-link" href="#/media/${media.id}">${icon('arrowLeft', 15)}返回详情</a>
      </div>
      ${pageHead({
        eyebrow: 'FILE BACKUP',
        title: displayName,
        sub: '该文件类型不支持浏览器内预览，但仍可完整导出原始字节。'
      })}
      <div class="card"><div class="card-body">
        <div class="empty">
          <div class="empty-icon">${icon('file', 28)}</div>
          <div class="empty-title">无法在线预览</div>
          <div class="empty-desc">帧库已按索引保存该文件的全部分片。浏览器无法渲染此类型，请使用「导出原文件」还原。</div>
          <div class="btn-row">
            <button class="btn primary" id="fileExport">${icon('download')}导出原文件</button>
            <button class="btn" id="fileDetail">${icon('info')}媒体详情</button>
          </div>
        </div>
      </div></div>
    `;
    root.querySelector('#fileDetail')?.addEventListener('click', () => navigate(`/media/${media.id}`));
    root.querySelector('#fileExport')?.addEventListener('click', async (event) => {
      if (media.encrypted && !securityState().unlocked) {
        const unlocked = await ensureUnlocked('导出加密原文件需要先解锁密钥', media.manifest);
        if (!unlocked) return;
      }
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await exportMedia(media);
        toast('原始文件已导出', { type: 'ok', title: '导出完成' });
      } catch (error) {
        toast(error.message, { type: 'err', title: '导出失败' });
      } finally {
        button.disabled = false;
      }
    });
    return;
  }

  const backend = getBackend(media.backendId) || { name: '未知后端' };
  const locked = media.encrypted && !securityState().unlocked;
  const segments = media.manifest?.segments || [];
  const isImage = media.kind === 'image';
  const isAudio = media.kind === 'audio';
  const timeline = isImage ? '' : `
    <div class="seg-timeline" id="segTimeline">
      ${segments.map((segment, index) => `
        <button class="seg-pip" data-seg="${index}" title="分片 ${index + 1} · ${Number(segment.startSec).toFixed(1)}s" aria-label="跳转到分片 ${index + 1}"><i></i></button>
      `).join('')}
    </div>
    <div class="player-meta-bar" style="border-top:none;padding-top:0">
      <div class="small muted" id="playerTimelineText">分片 1 / ${segments.length}</div>
      <div class="small muted" id="playerTimeText">0:00 / ${formatDuration(media.durationSec)}</div>
    </div>
  `;

  root.innerHTML = `
    <div class="player-page">
      <div class="detail-top">
        <a class="back-link" href="#/media/${media.id}">${icon('arrowLeft', 15)}返回详情</a>
        <span class="badge ${media.mode === 'hls' ? 'accent' : 'outline'}">${media.mode === 'hls' ? '模式 B · HLS' : '模式 A · 自定义分片'}</span>
        ${media.encrypted ? `<span class="badge warn">${icon('lock', 11)}端到端加密</span>` : '<span class="badge ok">未加密</span>'}
      </div>
      <div class="page-head" style="margin-bottom:14px">
        <div>
          <div class="page-eyebrow">${icon('playCircle', 13)}STREAM PLAYER</div>
          <h1 class="page-title" style="font-size:clamp(19px,2.6vw,25px)">${escapeHtml(displayName)}</h1>
          <p class="page-sub">${formatBytes(media.sizeBytes)} · ${segments.length} 片${media.width ? ` · ${media.width}×${media.height}` : ''} · ${escapeHtml(backend.name)}</p>
        </div>
      </div>

      ${locked ? lockedView(media) : `
        <div class="player-shell" id="playerShell">
          <div id="playerStage">
            <div class="player-loading" id="playerLoading">
              <div class="player-loading-inner">
                <div class="spinner lg"></div>
                <div class="player-loading-title">正在拉取并解密分片…</div>
                <div class="player-loading-sub" id="playerLoadText">准备连接存储后端</div>
                <div class="progress"><i id="playerLoadBar" style="width:2%"></i></div>
              </div>
            </div>
          </div>
        </div>
        <div class="player-meta-bar">
          <div>
            <div class="player-title">${escapeHtml(displayName)}</div>
            <div class="player-sub" id="playerSegmentInfo">${media.encrypted ? '加密流按需解密，不落明文缓存' : '按索引顺序读取分片并流式重组'}</div>
          </div>
          <div class="player-actions">
            <button class="btn sm" id="exportFromPlayer">${icon('download', 13)}导出原文件</button>
            <button class="btn sm ghost" id="detailFromPlayer">${icon('info', 13)}媒体详情</button>
          </div>
        </div>
        ${timeline}
        <div class="info-box player-note">${icon('info', 16)}<div>
          未加密视频 / 音频会优先使用虚拟 Range 流或本地 Blob 流，边加载边播放。加密素材在支持 Service Worker 的客户端中会按 Range 按需解密，只读取当前播放 / seek 覆盖的分片，不需要等 200 片全部完成。
          ${media.mode === 'hls' ? '模式 B 的 index.m3u8 是 HLS 风格索引；播放仍通过应用内 Range 流完成。' : '播放与 seek 由流式读取或按需解密的原始字节流提供。'}
          ${media.sizeBytes > 256 * 1024 * 1024 ? ' 该文件较大，建议在桌面端处理以避免浏览器内存压力。' : ''}
          ${media.encrypted ? ' 如果当前客户端不支持 Service Worker，播放器会自动回退到逐片解密重组；此时 3GB 级加密视频仍会较慢。' : ''}
        </div></div>
      `}
    </div>
  `;

  root.querySelector('#detailFromPlayer')?.addEventListener('click', () => navigate(`/media/${media.id}`));

  if (locked) {
    root.querySelector('#playerUnlock')?.addEventListener('click', async () => {
      const unlocked = await ensureUnlocked('播放加密素材需要先解锁主密钥', media.manifest);
      if (unlocked) refreshRoute();
    });
    return;
  }

  const controller = new AbortController();
  let blobUrl = null;
  let encryptedStreamUrl = null;
  let encryptedSegmentLoader = null;
  let nativeStreamHandle = null;
  let tsPlayerHandle = null;
  let playerEl = null;
  let disposed = false;
  let pips = [];
  let lastTime = 0;

  async function releaseEncryptedStream() {
    if (encryptedStreamUrl) {
      const url = encryptedStreamUrl;
      encryptedStreamUrl = null;
      await unregisterEncryptedStream(url).catch(() => {});
    }
    if (nativeStreamHandle) {
      const handle = nativeStreamHandle;
      nativeStreamHandle = null;
      await handle.close().catch(() => {});
    }
    if (tsPlayerHandle) {
      const handle = tsPlayerHandle;
      tsPlayerHandle = null;
      handle.destroy();
    }
  }

  const setProgress = (percent, text) => {
    if (disposed) return;
    const bar = root.querySelector('#playerLoadBar');
    const label = root.querySelector('#playerLoadText');
    if (bar) bar.style.width = `${Math.max(2, Math.min(100, percent))}%`;
    if (label && text) label.textContent = text;
  };

  function updateTimeline(time) {
    if (!pips.length || disposed) return;
    const index = segmentIndexForTime(media.manifest, time);
    pips.forEach((pip, position) => {
      const fill = pip.querySelector('i');
      pip.classList.toggle('active', position === index);
      pip.classList.toggle('done', position < index);
      if (!fill) return;
      if (position < index) {
        fill.style.width = '100%';
      } else if (position === index) {
        const segment = segments[position];
        const span = Math.max(0.001, Number(segment.endSec) - Number(segment.startSec));
        const ratio = span > 0.01 ? ((time - segment.startSec) / span) * 100 : 0;
        fill.style.width = `${Math.max(0, Math.min(100, ratio))}%`;
      } else {
        fill.style.width = '0';
      }
    });
    const timelineText = root.querySelector('#playerTimelineText');
    const timeText = root.querySelector('#playerTimeText');
    if (timelineText) timelineText.textContent = `分片 ${index + 1} / ${segments.length}`;
    if (timeText) timeText.textContent = `${formatDuration(time)} / ${formatDuration(playerEl?.duration && Number.isFinite(playerEl.duration) ? playerEl.duration : media.durationSec)}`;
  }

  function mountMedia(src, { streaming = false, size = 0, onError = null } = {}) {
    if (disposed) return;
    const stage = root.querySelector('#playerStage');
    if (!stage) return;
    stage.innerHTML = '';

    if (isImage) {
      const image = document.createElement('img');
      image.src = src;
      image.alt = displayName;
      image.style.cssText = 'max-height:72vh;width:auto;margin:0 auto;display:block';
      image.addEventListener('error', () => {
        stage.innerHTML = `<div class="player-loading" style="position:relative;min-height:260px;background:var(--surface)"><div class="player-loading-inner"><div class="empty-icon" style="margin-bottom:0">${icon('alert', 26)}</div><div class="player-loading-title">浏览器无法预览该图片</div><div class="player-loading-sub">文件已还原，但当前浏览器不支持该图片编码（如 HEIC/AVIF）。可尝试导出后用系统看图工具打开。</div></div></div>`;
      });
      stage.appendChild(image);
      enhanceImageFullscreen(image, { title: displayName });
      stage.style.minHeight = '0';
      const info = root.querySelector('#playerSegmentInfo');
      if (info) info.textContent = `图片原图 · ${formatBytes(size)}${media.encrypted ? ' · 已解密' : ''}`;
      setProgress(100);
      return;
    }

    playerEl = document.createElement(isAudio ? 'audio' : 'video');
    playerEl.controls = true;
    playerEl.playsInline = true;
    playerEl.preload = 'auto';
    playerEl.src = src;
    if (!isAudio) playerEl.style.background = '#000';
    let errorHandled = false;
    playerEl.addEventListener('error', () => {
      if (errorHandled) return;
      errorHandled = true;
      const mediaError = playerEl.error;
      if (onError) {
        onError(mediaError);
        return;
      }
      const code = mediaError?.code || '未知';
      toast(`浏览器无法解码该媒体（错误 ${code}）。可能是 H.265/HEVC、AVI/MKV 等当前播放器不支持的编码或容器，请导出后用系统播放器打开。`, {
        type: 'err',
        title: '无法播放'
      });
    });
    stage.appendChild(playerEl);
    if (!isAudio) enhanceVideoFullscreen(playerEl);
    bindTimelineEvents(playerEl);

    const info = root.querySelector('#playerSegmentInfo');
    if (info) {
      info.textContent = streaming
        ? `边加载边播放 · ${segments.length} 片${media.encrypted ? ' · 加密流（按需解密）' : ' · 未加密流'}`
        : `${media.encrypted ? '已逐片解密并校验' : '已按索引重组'} · ${segments.length} 片 · ${formatBytes(size)}`;
    }
    playerEl.play().catch(() => {
      /* 浏览器可能阻止自动播放，用户点击原生控件即可 */
    });
    updateTimeline(0);
  }

  function mountPlayer(blob, options = {}) {
    blobUrl = URL.createObjectURL(blob);
    mountMedia(blobUrl, { ...options, size: blob.size });
  }

  function mountStream(url, options = {}) {
    if (media.encrypted && String(url).startsWith('/__zhenku-encrypted/')) encryptedStreamUrl = url;
    mountMedia(url, { ...options, streaming: true });
  }

  function bindTimelineEvents(element) {
    pips = [...root.querySelectorAll('[data-seg]')];
    pips.forEach((pip, index) => {
      pip.addEventListener('click', () => {
        if (!element) return;
        const segment = segments[index];
        let target = Number(segment.startSec) || 0;
        if (!target && Number.isFinite(element.duration) && element.duration > 0) {
          target = (index / Math.max(1, segments.length)) * element.duration;
        }
        try {
          element.currentTime = target;
          if (element.paused) element.play().catch(() => {});
        } catch {
          /* ignore */
        }
      });
    });

    element.addEventListener('timeupdate', () => {
      lastTime = element.currentTime || 0;
      updateTimeline(lastTime);
    });
    element.addEventListener('loadedmetadata', () => {
      updateTimeline(element.currentTime || 0);
    });
    element.addEventListener('ended', () => {
      updateTimeline(element.duration || media.durationSec || 0);
    });
  }

  async function mountTsMse(tsInfo) {
    if (disposed) return;
    const stage = root.querySelector('#playerStage');
    if (!stage) return;
    stage.innerHTML = '';
    playerEl = document.createElement('video');
    playerEl.controls = true;
    playerEl.playsInline = true;
    playerEl.preload = 'auto';
    playerEl.style.background = '#000';
    stage.appendChild(playerEl);
    enhanceVideoFullscreen(playerEl);
    bindTimelineEvents(playerEl);
    playerEl.addEventListener('error', () => {
      if (disposed || tsPlayerHandle?.destroyed) return;
      const code = playerEl.error?.code || '未知';
      showStageError(`MPEG-TS 播放失败（错误 ${code}）`, '当前浏览器可能不支持该视频编码，或分片数据损坏。');
    });
    const info = root.querySelector('#playerSegmentInfo');
    if (info) {
      info.textContent = `MPEG-TS 转封装流式播放 · ${segments.length} 片${media.encrypted ? ' · 按需解密' : ''}`;
    }
    tsPlayerHandle = createTsMsePlayer({
      video: playerEl,
      loader: encryptedSegmentLoader,
      media,
      probe: tsInfo.probe,
      firstSegment: tsInfo.firstSegment,
      onProgress: (event) => {
        if (disposed) return;
        const infoEl = root.querySelector('#playerSegmentInfo');
        if (!infoEl) return;
        if (event.phase === 'loading') {
          infoEl.textContent = `按需解密并转封装分片 ${event.index + 1}/${event.total}…`;
        } else {
          infoEl.textContent = `已转封装分片 ${event.index + 1}/${event.total} · 边播边取`;
        }
      },
      onError: (error) => {
        if (disposed) return;
        const message = error?.message || 'MPEG-TS 转封装播放失败';
        showStageError(message);
        toast(message, { type: 'err', title: '播放失败' });
      }
    });
    await tsPlayerHandle.start();
  }

  function showStageError(message, detail = '') {
    const stage = root.querySelector('#playerStage');
    if (!stage) return;
    stage.innerHTML = `
      <div class="player-loading" style="position:relative;min-height:300px;background:var(--surface)">
        <div class="player-loading-inner">
          <div class="empty-icon" style="margin-bottom:0">${icon('alert', 26)}</div>
          <div class="player-loading-title">无法播放该素材</div>
          <div class="player-loading-sub">${escapeHtml(message)}</div>
          ${detail ? `<div class="player-loading-sub" style="margin-top:6px">${escapeHtml(detail)}</div>` : ''}
          <div class="btn-row" style="justify-content:center">
            <button class="btn" id="playerRetry">${icon('refresh')}重试</button>
            <button class="btn ghost" id="playerDetail">${icon('info')}查看详情</button>
          </div>
        </div>
      </div>
    `;
    stage.querySelector('#playerRetry')?.addEventListener('click', () => refreshRoute());
    stage.querySelector('#playerDetail')?.addEventListener('click', () => navigate(`/media/${media.id}`));
  }

  async function load(forceAssemble = false) {
    const startedAt = performance.now();
    try {
      // 加密视频 / 音频：全程按需流式播放，只拉取并解密当前播放 / seek 覆盖到的分片。
      // 桌面端 / 移动 App 优先使用原生本地 Range 流（不依赖 WebView Service Worker）；
      // Web 端使用 Service Worker 虚拟 Range 流。两条路径都走统一的 SegmentLoader，
      // 远端下载地址按需惰性解析，不再在起播前遍历几百个分片。
      if (!forceAssemble && media.encrypted && !isImage) {
        setProgress(4, '正在建立加密流式播放…');
        let streamUrl = null;
        let streamingKind = '';
        try {
          if (!encryptedSegmentLoader) {
            encryptedSegmentLoader = createSegmentLoader(media, {
              onEvent: (event) => {
                if (disposed) return;
                const info = root.querySelector('#playerSegmentInfo');
                if (!info) return;
                if (event.phase === 'loading') {
                  info.textContent = `按需解密分片 ${event.index + 1}/${event.total}…`;
                } else if (event.phase === 'loaded') {
                  info.textContent = `已按需解密分片 ${event.index + 1}/${event.total} · 边播边取`;
                }
              }
            });
          }
          const tsInfo = await detectTsPlayback(encryptedSegmentLoader, media).catch(() => ({ isTs: false }));
          if (tsInfo.isTs) {
            if (disposed) {
              await releaseEncryptedStream();
              return;
            }
            setProgress(100, '已连接 MPEG-TS 流式转封装');
            await mountTsMse(tsInfo);
            await log('info', 'playback', `开始 TS 转封装流式播放：${displayName}`, {
              mediaId: media.id,
              mode: media.mode,
              encrypted: true,
              segments: segments.length,
              sizeBytes: media.sizeBytes,
              loadMs: Math.round(performance.now() - startedAt),
              streaming: 'ts-mse'
            });
            return;
          }
          if (isDesktop()) {
            const handle = await getNativeEncryptedStreamUrl(encryptedSegmentLoader, media).catch(() => null);
            if (handle?.url) {
              nativeStreamHandle = handle;
              streamUrl = handle.url;
              streamingKind = 'encrypted-native';
            }
          }
          if (!streamUrl) {
            const swUrl = await getEncryptedStreamUrl(media, { loader: encryptedSegmentLoader }).catch(() => null);
            if (swUrl) {
              streamUrl = swUrl;
              streamingKind = 'encrypted-sw';
            }
          }
        } catch {
          streamUrl = null;
        }
        if (disposed) {
          await releaseEncryptedStream();
          return;
        }
        if (streamUrl) {
          setProgress(100, '已连接加密流式播放');
          mountStream(streamUrl, {
            onError: (mediaError) => {
              const code = mediaError?.code || '未知';
              releaseEncryptedStream();
              const message = code === 4
                ? '浏览器不支持该视频编码或容器（例如 H.265/HEVC、AVI/MKV），可导出后用系统播放器打开。'
                : code === 3
                  ? '视频解码失败，可能编码不受支持或流数据损坏。'
                  : '加密流式播放中断，请检查存储后端连接后重试。';
              showStageError(`无法播放该素材（错误 ${code}）`, message);
              toast(message, { type: 'err', title: '播放失败' });
              log('warn', 'playback', `加密流式播放失败：${displayName} · code=${code}`, { mediaId: media.id });
            }
          });
          await log('info', 'playback', `开始加密流式播放：${displayName}`, {
            mediaId: media.id,
            mode: media.mode,
            encrypted: true,
            segments: segments.length,
            sizeBytes: media.sizeBytes,
            loadMs: Math.round(performance.now() - startedAt),
            streaming: streamingKind
          });
          return;
        }
        // 无法建立 Range 流（极旧浏览器 / 非安全上下文）才回退到逐片完整重组，
        // 并在进度文案中明确提示当前处于整片重组模式。
        await log('warn', 'playback', `无法建立加密 Range 流，回退逐片重组：${displayName}`, { mediaId: media.id });
        if (encryptedSegmentLoader) {
          encryptedSegmentLoader.dispose();
          encryptedSegmentLoader = null;
        }
      }

      if (!forceAssemble && !media.encrypted && !isImage) {
        // 已上传素材优先建立云端 Range 流：只登记分片地址，不下载任何分片。
        setProgress(4, '正在建立云端流式播放…');
        const streamUrl = await getCloudStreamUrl(media).catch(() => null);
        if (disposed) return;
        if (streamUrl) {
          setProgress(100, '已连接流式播放');
          mountStream(streamUrl, {
            onError: () => {
              clearCloudStreamUrl(media);
              load(true);
            }
          });
          await log('info', 'playback', `开始流式播放：${displayName}`, {
            mediaId: media.id,
            mode: media.mode,
            encrypted: false,
            segments: segments.length,
            sizeBytes: media.sizeBytes,
            loadMs: Math.round(performance.now() - startedAt),
            streaming: 'range'
          });
          return;
        }

        // 本地素材：只读取分片 Blob 句柄并按需组合，不把全部字节读进内存。
        setProgress(8, '正在准备本地流式播放…');
        const localBlob = await buildLocalStreamBlob(media, (done, total) => {
          setProgress(8 + (done / Math.max(1, total)) * 82, `准备本地流 ${done}/${total}`);
        });
        if (disposed) return;
        if (localBlob) {
          setProgress(100, '本地分片按需读取');
          mountPlayer(localBlob, {
            streaming: true,
            onError: () => load(true)
          });
          await log('info', 'playback', `开始本地流式播放：${displayName}`, {
            mediaId: media.id,
            mode: media.mode,
            encrypted: false,
            segments: segments.length,
            sizeBytes: localBlob.size,
            loadMs: Math.round(performance.now() - startedAt),
            streaming: 'local-blob'
          });
          return;
        }
      }

      setProgress(3, '正在读取索引与分片清单');
      const { blob } = await assembleMedia(media, {
        signal: controller.signal,
        onProgress: (progress) => {
          setProgress(progress.percent, `拉取并校验分片 ${progress.done}/${progress.total}${media.encrypted ? ' · 解密中' : ''}`);
        }
      });
      if (disposed) return;
      setProgress(100, '重组完成，正在启动播放器');
      mountPlayer(blob);
      await log('info', 'playback', `开始播放：${displayName}`, {
        mediaId: media.id,
        mode: media.mode,
        encrypted: media.encrypted,
        segments: segments.length,
        sizeBytes: blob.size,
        loadMs: Math.round(performance.now() - startedAt)
      });
    } catch (error) {
      if (disposed || controller.signal.aborted) return;
      await log('warn', 'playback', `播放失败：${displayName} · ${error.message}`, { mediaId: media.id });
      await releaseEncryptedStream();
      showStageError(error.message);
      toast(error.message, { type: 'err', title: '播放失败' });
    }
  }

  root.querySelector('#exportFromPlayer')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const previous = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" style="width:14px;height:14px"></span>导出中…`;
    try {
      await exportMedia(media);
      toast('原始文件已导出', { type: 'ok', title: '导出完成' });
    } catch (error) {
      toast(error.message, { type: 'err', title: '导出失败' });
    } finally {
      button.disabled = false;
      button.innerHTML = previous;
    }
  });

  const onKey = (event) => {
    if (!playerEl || event.target.matches('input, textarea, select')) return;
    if (event.code === 'Space') {
      event.preventDefault();
      if (playerEl.paused) playerEl.play().catch(() => {});
      else playerEl.pause();
    } else if (event.key === 'ArrowLeft') {
      playerEl.currentTime = Math.max(0, playerEl.currentTime - 5);
    } else if (event.key === 'ArrowRight') {
      playerEl.currentTime = Math.min(playerEl.duration || Infinity, playerEl.currentTime + 5);
    }
  };
  document.addEventListener('keydown', onKey);

  const offSecurity = on('security', () => refreshRoute());
  load();

  return () => {
    disposed = true;
    controller.abort();
    releaseEncryptedStream();
    if (encryptedSegmentLoader) {
      encryptedSegmentLoader.dispose();
      encryptedSegmentLoader = null;
    }
    document.removeEventListener('keydown', onKey);
    offSecurity();
    resetVideoFullscreen();
    closeImageLightbox();
    if (playerEl) {
      playerEl.pause();
      playerEl.removeAttribute('src');
      playerEl.load();
    }
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  };
}
