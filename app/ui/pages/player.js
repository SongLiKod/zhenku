import { on } from '../../bus.js';
import { getMedia } from '../../services/media.js';
import { assembleMedia, exportMedia, segmentIndexForTime } from '../../services/playback.js';
import { getBackend } from '../../services/backends.js';
import { securityState } from '../../services/security.js';
import { ensureUnlocked } from '../../ui/key-dialogs.js';
import { icon } from '../../ui/icons.js';
import { navigate, refreshRoute } from '../../ui/router.js';
import {
  escapeHtml,
  formatBytes,
  formatDuration
} from '../../utils.js';
import { toast } from '../../ui/components.js';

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

  const backend = getBackend(media.backendId);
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
          <h1 class="page-title" style="font-size:clamp(19px,2.6vw,25px)">${escapeHtml(media.fileName)}</h1>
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
            <div class="player-title">${escapeHtml(media.fileName)}</div>
            <div class="player-sub" id="playerSegmentInfo">${media.encrypted ? '解密后仅在内存中重组，不落明文缓存' : '按索引顺序读取分片并流式重组'}</div>
          </div>
          <div class="player-actions">
            <button class="btn sm" id="exportFromPlayer">${icon('download', 13)}导出原文件</button>
            <button class="btn sm ghost" id="detailFromPlayer">${icon('info', 13)}媒体详情</button>
          </div>
        </div>
        ${timeline}
        <div class="info-box player-note">${icon('info', 16)}<div>
          Web 演示端会在内存中按索引拉取全部分片${media.encrypted ? '并逐片解密校验' : ''}后交给浏览器播放/预览。
          ${media.mode === 'hls' ? '模式 B 当前使用 HLS 风格索引与客户端重组；真实 m3u8 流式播放需桌面/移动端 FFmpeg 与播放内核。' : '播放与 seek 由重组后的原始字节流提供。'}
          ${media.sizeBytes > 256 * 1024 * 1024 ? ' 该文件较大，建议在桌面端处理以避免浏览器内存压力。' : ''}
        </div></div>
      `}
    </div>
  `;

  root.querySelector('#detailFromPlayer')?.addEventListener('click', () => navigate(`/media/${media.id}`));

  if (locked) {
    root.querySelector('#playerUnlock')?.addEventListener('click', async () => {
      const unlocked = await ensureUnlocked('播放加密素材需要先解锁主密钥');
      if (unlocked) refreshRoute();
    });
    return;
  }

  const controller = new AbortController();
  let blobUrl = null;
  let playerEl = null;
  let disposed = false;
  let pips = [];
  let lastTime = 0;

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

  function mountPlayer(blob) {
    if (disposed) return;
    blobUrl = URL.createObjectURL(blob);
    const stage = root.querySelector('#playerStage');
    if (!stage) return;
    stage.innerHTML = '';

    if (isImage) {
      const image = document.createElement('img');
      image.src = blobUrl;
      image.alt = media.fileName;
      image.style.cssText = 'max-height:72vh;width:auto;margin:0 auto;display:block';
      stage.appendChild(image);
      stage.style.minHeight = '0';
      const info = root.querySelector('#playerSegmentInfo');
      if (info) info.textContent = `图片原图 · ${formatBytes(blob.size)}${media.encrypted ? ' · 已解密' : ''}`;
      setProgress(100);
      return;
    }

    playerEl = document.createElement(isAudio ? 'audio' : 'video');
    playerEl.controls = true;
    playerEl.playsInline = true;
    playerEl.preload = 'auto';
    playerEl.src = blobUrl;
    if (!isAudio) playerEl.style.background = '#000';
    stage.appendChild(playerEl);

    pips = [...root.querySelectorAll('[data-seg]')];
    pips.forEach((pip, index) => {
      pip.addEventListener('click', () => {
        if (!playerEl) return;
        const segment = segments[index];
        let target = Number(segment.startSec) || 0;
        if (!target && Number.isFinite(playerEl.duration) && playerEl.duration > 0) {
          target = (index / Math.max(1, segments.length)) * playerEl.duration;
        }
        try {
          playerEl.currentTime = target;
          if (playerEl.paused) playerEl.play().catch(() => {});
        } catch {
          /* ignore */
        }
      });
    });

    playerEl.addEventListener('timeupdate', () => {
      lastTime = playerEl.currentTime || 0;
      updateTimeline(lastTime);
    });
    playerEl.addEventListener('loadedmetadata', () => {
      updateTimeline(playerEl.currentTime || 0);
    });
    playerEl.addEventListener('ended', () => {
      updateTimeline(playerEl.duration || media.durationSec || 0);
    });

    const info = root.querySelector('#playerSegmentInfo');
    if (info) {
      info.textContent = `${media.encrypted ? '已逐片解密并校验' : '已按索引重组'} · ${segments.length} 片 · ${formatBytes(blob.size)}`;
    }
    playerEl.play().catch(() => {
      /* 浏览器可能阻止自动播放，用户点击原生控件即可 */
    });
    updateTimeline(0);
  }

  async function load() {
    try {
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
    } catch (error) {
      if (disposed || controller.signal.aborted) return;
      const stage = root.querySelector('#playerStage');
      if (!stage) return;
      stage.innerHTML = `
        <div class="player-loading" style="position:relative;min-height:300px;background:var(--surface)">
          <div class="player-loading-inner">
            <div class="empty-icon" style="margin-bottom:0">${icon('alert', 26)}</div>
            <div class="player-loading-title">无法播放该素材</div>
            <div class="player-loading-sub">${escapeHtml(error.message)}</div>
            <div class="btn-row" style="justify-content:center">
              <button class="btn" id="playerRetry">${icon('refresh')}重试</button>
              <button class="btn ghost" id="playerDetail">${icon('info')}查看详情</button>
            </div>
          </div>
        </div>
      `;
      stage.querySelector('#playerRetry')?.addEventListener('click', () => refreshRoute());
      stage.querySelector('#playerDetail')?.addEventListener('click', () => navigate(`/media/${media.id}`));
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
    document.removeEventListener('keydown', onKey);
    offSecurity();
    if (playerEl) {
      playerEl.pause();
      playerEl.removeAttribute('src');
      playerEl.load();
    }
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  };
}
