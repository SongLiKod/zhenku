import { on } from '../../bus.js';
import {
  deleteMedia,
  getMedia,
  getPosterUrl,
  revokePosterUrl
} from '../../services/media.js';
import { enqueueUpload } from '../../services/upload.js';
import { exportMedia } from '../../services/playback.js';
import { getBackend, backendIdsOf } from '../../services/backends.js';
import { securityState } from '../../services/security.js';
import { redactManifestForDisplay } from '../../services/media-privacy.js';
import { buildHlsPlaylist, manifestFileName, modeShort } from '../../core/manifest.js';
import {
  confirmDialog,
  copyToClipboard,
  infoRow,
  mediaStatusBadge,
  modeBadge,
  openModal,
  pageHead,
  toast
} from '../../ui/components.js';
import { ensureUnlocked } from '../../ui/key-dialogs.js';
import { icon } from '../../ui/icons.js';
import { navigate, refreshRoute } from '../../ui/router.js';
import {
  debounce,
  downloadBlob,
  escapeHtml,
  formatBitRate,
  formatBytes,
  formatDate,
  formatDuration,
  relativeTime
} from '../../utils.js';

function segmentStatus(media, index) {
  const uploaded = media.status === 'uploaded' || index < (media.uploadedSegments || 0);
  return uploaded
    ? '<span class="badge ok">已上传</span>'
    : '<span class="badge outline">待上传</span>';
}

function previewMarkup(media, posterUrl) {
  const locked = media.encrypted && !securityState().unlocked;
  if (locked) {
    return `
      <div class="preview-lock">
        <div class="lock-big">${icon('lock', 25)}</div>
        <h3>加密素材已锁定</h3>
        <p>解锁主密钥后才能解密缩略图、播放与导出原始文件。</p>
        <button class="btn primary" id="unlockFromDetail" style="margin-top:14px">${icon('unlock')}解锁主密钥</button>
      </div>
    `;
  }

  const clickable = ['video', 'audio', 'image'].includes(media.kind);
  const mediaTag = posterUrl
    ? `<img src="${posterUrl}" alt="${escapeHtml(media.displayName || media.fileName)}" />`
    : `<div class="preview-empty">${icon(media.kind === 'video' ? 'video' : media.kind === 'audio' ? 'music' : 'image', 40)}<div>${posterUrl ? '' : '暂无可用缩略图'}</div></div>`;

  return `
    ${mediaTag}
    ${posterUrl ? '<div class="preview-caption">预览图 · 原片在线播放</div>' : ''}
    ${clickable ? `
      <div class="preview-actions">
        <button class="btn sm" id="previewPlay">${icon('play', 13)}${media.kind === 'image' ? '查看原图' : '在线播放'}</button>
      </div>` : ''}
  `;
}

export async function render(root, params) {
  const id = params.id;
  let media = await getMedia(id);
  if (!media) {
    root.innerHTML = `
      ${pageHead({ eyebrow: 'MEDIA DETAIL', title: '素材不存在', sub: '它可能已被删除，或索引尚未从后端重建。' })}
      <div class="card"><div class="card-body">
        <div class="empty">
          <div class="empty-icon">${icon('alert', 28)}</div>
          <div class="empty-title">找不到这条媒体</div>
          <div class="empty-desc">返回媒体库查看现有素材，或在设置中执行索引重建。</div>
          <div class="btn-row"><button class="btn primary" id="backMissing">${icon('library')}返回媒体库</button></div>
        </div>
      </div></div>
    `;
    root.querySelector('#backMissing')?.addEventListener('click', () => navigate('/library'));
    return;
  }

  const backendIds = backendIdsOf(media);
  const backendText = backendIds
    .map((id) => {
      const entry = getBackend(id);
      return entry ? `${entry.name} · ${entry.type}` : `${id}（已删除）`;
    })
    .join(' + ');
  const security = securityState();
  const locked = media.encrypted && !security.unlocked;
  let posterUrl = null;
  if (!locked) {
    try {
      posterUrl = await getPosterUrl(media);
    } catch {
      posterUrl = null;
    }
  }

  const displayName = media.displayName || media.fileName;
  const displayManifest = redactManifestForDisplay(media);
  const segments = media.manifest?.segments || [];
  const fingerprint = media.manifest?.cipher?.keyFingerprint || '—';

  root.innerHTML = `
    <div class="detail-top">
      <a class="back-link" href="#/library">${icon('arrowLeft', 15)}返回媒体库</a>
      <span class="badge outline">${escapeHtml(media.id)}</span>
      ${mediaStatusBadge(media)}
      ${modeBadge(media.mode)}
    </div>
    ${pageHead({
      eyebrow: 'MEDIA DETAIL',
      title: displayName,
      sub: `${formatBytes(media.sizeBytes)}${media.durationSec ? ` · ${formatDuration(media.durationSec)}` : ''}${media.width ? ` · ${media.width}×${media.height}` : ''} · ${relativeTime(media.createdAt)}`,
      actions: `
        <button class="btn primary" id="playButton">${icon('play')}${media.kind === 'image' ? '查看原图' : '在线播放'}</button>
        <button class="btn" id="exportButton">${icon('download')}导出原文件</button>
        ${media.status !== 'uploaded' ? `<button class="btn" id="retryButton">${icon('refresh')}继续上传</button>` : ''}
      `
    })}
    ${media.error ? `<div class="warn-box" style="margin-bottom:14px">${icon('alert', 16)}<div><strong>最近一次任务失败：</strong>${escapeHtml(media.error)}</div></div>` : ''}
    <div class="detail-grid">
      <div class="import-stack">
        <div class="detail-preview" id="detailPreview">${previewMarkup(media, posterUrl)}</div>

        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('package')}分片清单</div>
              <div class="card-sub">${segments.length} 片 · 每片独立校验${media.encrypted ? ' · XChaCha20-Poly1305 加密' : ''}</div>
            </div>
            <button class="btn sm ghost" id="viewManifest">${icon('file')}查看索引</button>
          </div>
          <div class="card-body">
            <div class="seg-table" style="max-height:340px;overflow:auto">
              <div class="seg-row head">
                <span>#</span><span>文件</span><span>大小</span><span class="seg-time">时间范围</span><span>状态</span>
              </div>
              ${segments.map((segment) => `
                <div class="seg-row">
                  <span class="seg-index">${segment.index}</span>
                  <span class="seg-name" title="${escapeHtml(segment.fileName)}">${escapeHtml(segment.fileName)}</span>
                  <span class="seg-meta">${formatBytes(segment.sizeBytes)}</span>
                  <span class="seg-meta seg-time">${Number(segment.startSec).toFixed(1)}–${Number(segment.endSec).toFixed(1)}s</span>
                  <span>${segmentStatus(media, segment.index)}</span>
                </div>
              `).join('')}
            </div>
          </div>
        </section>
      </div>

      <div class="detail-side">
        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('info')}媒体信息</div>
              <div class="card-sub">索引 schema ${escapeHtml(media.manifest?.schemaVersion || '—')}</div>
            </div>
          </div>
          <div class="card-body">
            <div class="info-list">
              ${infoRow('类型 / 容器', `${media.kind} · ${media.container || '—'}`)}
              ${infoRow('原始大小', formatBytes(media.sizeBytes))}
              ${infoRow('时长 / 分辨率', media.durationSec || media.width ? `${formatDuration(media.durationSec)} · ${media.width || '—'}×${media.height || '—'}` : '—')}
              ${infoRow('码率 / 帧率', `${formatBitRate(media.bitRate)} · ${media.frameRate ? `${media.frameRate} fps` : '—'}`)}
              ${infoRow('切片模式', `${modeShort(media.mode)} · ${media.segmentCount} 片`)}
              ${!locked && media.manifest?.slice?.actualSegmentSizeRangeBytes
                ? infoRow('实际分片大小', `${formatBytes(media.manifest.slice.actualSegmentSizeRangeBytes.minBytes)} – ${formatBytes(media.manifest.slice.actualSegmentSizeRangeBytes.maxBytes)}`)
                : ''}
              ${!locked && media.mode === 'hls' && media.manifest?.slice?.actualHlsDurationRangeSec
                ? infoRow('实际分片时长', `${Number(media.manifest.slice.actualHlsDurationRangeSec.min).toFixed(2)} – ${Number(media.manifest.slice.actualHlsDurationRangeSec.max).toFixed(2)} s`)
                : ''}
              ${infoRow('加密', media.encrypted ? '开启' : '关闭', { className: media.encrypted ? 'text-warn' : '' })}
              ${media.encrypted ? infoRow('密钥指纹', `<span class="fingerprint">${escapeHtml(fingerprint)}</span>`, { html: true }) : ''}
              ${infoRow('存储后端', `${backendText}${backendIds.length > 1 ? ' · 多后端镜像' : ''}`)}
              ${infoRow('存储目录 / 相册', locked ? '加密素材（解锁后显示）' : (media.directoryName || '默认（文件名）'))}
              ${infoRow('后端引用', media.backendRef || media.backendId || '—')}
              ${infoRow('上传状态', `${media.uploadedSegments || 0} / ${media.segmentCount} 片`, { className: media.status === 'uploaded' ? 'text-ok' : 'text-warn' })}
              ${infoRow('创建时间', formatDate(media.createdAt))}
              ${media.uploadedAt ? infoRow('完成上传', formatDate(media.uploadedAt)) : ''}
            </div>
            <div class="progress" id="exportProgress" hidden style="margin-top:14px">
              <i id="exportProgressBar" style="width:0"></i>
            </div>
            <div class="field-desc" id="exportProgressText" hidden style="margin-top:5px"></div>
            <div class="btn-row" style="margin-top:14px">
              <button class="btn soft sm" id="copyId">${icon('copy', 13)}复制媒体 ID</button>
              <button class="btn danger sm" id="deleteButton">${icon('trash', 13)}删除</button>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('file')}索引文件</div>
              <div class="card-sub">${escapeHtml(manifestFileName(media.mode))} · 可随分片一起上传</div>
            </div>
          </div>
          <div class="card-body">
            <div class="manifest-box"><pre>${escapeHtml(JSON.stringify(displayManifest, null, 2).slice(0, 1400))}${JSON.stringify(displayManifest, null, 2).length > 1400 ? '\n…' : ''}</pre></div>
            <div class="btn-row" style="margin-top:12px">
              <button class="btn sm" id="openManifest">${icon('eye', 13)}完整索引</button>
              <button class="btn sm" id="copyManifest">${icon('copy', 13)}复制</button>
              <button class="btn sm" id="downloadManifest">${icon('download', 13)}下载</button>
            </div>
          </div>
        </section>
      </div>
    </div>
  `;

  const playButton = root.querySelector('#playButton');
  const previewPlay = root.querySelector('#previewPlay');
  const goPlay = async () => {
    if (media.encrypted && !securityState().unlocked) {
      const unlocked = await ensureUnlocked('播放加密素材需要先解锁密钥', media.manifest);
      if (!unlocked) return;
    }
    navigate(`/play/${media.id}`);
  };
  playButton?.addEventListener('click', goPlay);
  previewPlay?.addEventListener('click', goPlay);
  root.querySelector('#detailPreview')?.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    if (['image', 'video'].includes(media.kind)) goPlay();
  });
  root.querySelector('#unlockFromDetail')?.addEventListener('click', async () => {
    const unlocked = await ensureUnlocked('解锁后查看缩略图与媒体信息', media.manifest);
    if (unlocked) refreshRoute();
  });

  const openManifestModal = () => {
    const json = JSON.stringify(displayManifest, null, 2);
    const modal = openModal({
      title: '完整索引',
      sub: `${media.id} · schema ${media.manifest?.schemaVersion || '—'}`,
      size: 'wide',
      body: `<div class="manifest-box" style="max-height:58vh"><pre>${escapeHtml(json)}</pre></div>`,
      actions: [
        {
          label: '复制 JSON',
          onClick: async () => {
            await copyToClipboard(json);
            toast('索引 JSON 已复制', { type: 'ok' });
          }
        },
        {
          label: '下载索引',
          variant: 'primary',
          onClick: () => {
            downloadManifestFile();
            toast('索引文件已下载', { type: 'ok' });
          }
        },
        { label: '关闭' }
      ]
    });
    return modal;
  };

  const downloadManifestFile = () => {
    const name = manifestFileName(media.mode);
    if (media.mode === 'hls' && !media.encrypted) {
      downloadBlob(new Blob([buildHlsPlaylist(media.manifest)], { type: 'application/vnd.apple.mpegurl' }), name);
    } else {
      downloadBlob(new Blob([JSON.stringify(displayManifest, null, 2)], { type: 'application/json' }), media.mode === 'hls' ? 'manifest.json' : name);
    }
  };

  root.querySelector('#viewManifest')?.addEventListener('click', openManifestModal);
  root.querySelector('#openManifest')?.addEventListener('click', openManifestModal);
  root.querySelector('#copyManifest')?.addEventListener('click', async () => {
    await copyToClipboard(JSON.stringify(displayManifest, null, 2));
    toast('索引 JSON 已复制', { type: 'ok' });
  });
  root.querySelector('#downloadManifest')?.addEventListener('click', () => {
    downloadManifestFile();
    toast('索引文件已下载', { type: 'ok' });
  });

  root.querySelector('#copyId')?.addEventListener('click', async () => {
    await copyToClipboard(media.id);
    toast('媒体 ID 已复制', { type: 'ok' });
  });

  const exportButton = root.querySelector('#exportButton');
  const exportProgress = root.querySelector('#exportProgress');
  const exportProgressBar = root.querySelector('#exportProgressBar');
  const exportProgressText = root.querySelector('#exportProgressText');
  exportButton?.addEventListener('click', async () => {
    if (media.encrypted && !securityState().unlocked) {
      const unlocked = await ensureUnlocked('导出加密原文件需要先解锁密钥', media.manifest);
      if (!unlocked) return;
    }
    const previous = exportButton.innerHTML;
    exportButton.disabled = true;
    exportButton.innerHTML = `<span class="spinner" style="width:15px;height:15px"></span>准备中…`;
    exportProgress.hidden = false;
    exportProgressText.hidden = false;
    try {
      await exportMedia(media, {
        onProgress: (progress) => {
          exportProgressBar.style.width = `${progress.percent}%`;
          exportProgressText.textContent = progress.exporting
            ? '已开始下载，正在写入本地文件…'
            : `拉取并校验分片 ${progress.done}/${progress.total}${media.encrypted ? '（解密中）' : ''}`;
        }
      });
      exportProgressText.textContent = '导出完成：文件已交给浏览器下载。';
      toast('原始文件已导出，可在浏览器下载记录中查看', { type: 'ok', title: '导出完成' });
    } catch (error) {
      exportProgressText.textContent = `导出失败：${error.message}`;
      toast(error.message, { type: 'err', title: '导出失败' });
    } finally {
      exportButton.disabled = false;
      exportButton.innerHTML = previous;
      setTimeout(() => {
        exportProgress.hidden = true;
        exportProgressText.hidden = true;
        exportProgressBar.style.width = '0';
      }, 4000);
    }
  });

  root.querySelector('#retryButton')?.addEventListener('click', () => {
    enqueueUpload(media.id);
    toast('已加入上传队列，将跳过已完成的分片', { type: 'ok' });
  });

  root.querySelector('#deleteButton')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '删除媒体',
      message: `将删除「${displayName}」的索引与全部分片${media.encrypted ? '（密文）' : ''}，且无法恢复。确定继续吗？`,
      confirmText: '删除',
      danger: true
    });
    if (!ok) return;
    try {
      await deleteMedia(media.id);
      revokePosterUrl(media.id);
      toast('媒体已删除', { type: 'ok' });
      navigate('/library');
    } catch (error) {
      toast(error.message, { type: 'err', title: '删除失败' });
    }
  });

  const refresh = debounce(async () => {
    const next = await getMedia(id);
    if (!next) {
      toast('媒体已被删除', { type: 'warn' });
      navigate('/library');
      return;
    }
    refreshRoute();
  }, 420);

  const offMedia = on('media:changed', (changed) => {
    if (!changed || changed.id === id) refresh();
  });
  const offUpload = on('upload:update', () => {
    if (!securityState().unlocked && media.encrypted) return;
    refresh();
  });
  const offSecurity = on('security', () => refreshRoute());

  return () => {
    offMedia();
    offUpload();
    offSecurity();
  };
}
