import { on } from '../../bus.js';
import { listMedia, mediaStats, revokeAllPosterUrls, getPosterUrl } from '../../services/media.js';
import { getBackends } from '../../services/backends.js';
import { securityState } from '../../services/security.js';
import { loadCloudAppMedia, loadCloudRawPage, getCloudStreamUrl, clearCloudStreamUrl, previewCloudMedia, downloadCloudMedia, deleteCloudItem, renameCloudItem } from '../../services/cloud.js';
import { getEncryptedStreamUrl, unregisterEncryptedStream } from '../../services/encrypted-stream.js';
import { getNativeEncryptedStreamUrl } from '../../services/native-stream.js';
import { createSegmentLoader } from '../../services/segment-loader.js';
import { detectTsPlayback, createTsMsePlayer } from '../../services/ts-mse-player.js';
import { clearFallbackPosters } from '../../services/fallback-poster.js';
import { isDesktop } from '../../desktop.js';
import { ensureUnlocked } from '../../ui/key-dialogs.js';
import { attachDisplayName, resolveMediaDisplayName } from '../../services/media-privacy.js';
import {
  debounce,
  escapeHtml,
  formatBytes,
  formatDuration,
  relativeTime
} from '../../utils.js';
import { APP_VERSION } from '../../version.js';
import { enhanceVideoFullscreen, resetVideoFullscreen } from '../../ui/video-fullscreen.js';
import { enhanceImageFullscreen, closeImageLightbox } from '../../ui/image-lightbox.js';
import {
  confirmDialog,
  emptyState,
  kindIcon,
  mediaStatusBadge,
  modeBadge,
  openModal,
  pageHead,
  statCard,
  toast
} from '../../ui/components.js';
import { icon } from '../../ui/icons.js';
import { navigate } from '../../ui/router.js';

function displayNameOf(item) {
  return item?.displayName || item?.fileName || '未命名媒体';
}

let drawSequence = 0;

const state = {
  search: '',
  kind: 'all',
  status: 'all',
  encrypted: 'all',
  source: 'local',
  localVisible: 30,
  cloudBackendId: '',
  cloudItems: null,
  cloudLoadedBackend: '',
  cloudLoadedMode: '',
  cloudMode: localStorage.getItem('zhenku_cloud_mode') || 'app',
  cloudVisible: 10,
  cloudCursor: null,
  cloudHasMoreRaw: false,
  cloudLoadingMore: false,
  cloudMoreError: null,
  cloudWarning: null,
  cloudLoading: false,
  cloudError: null,
  view: localStorage.getItem('zhenku_library_view') || 'grid'
};

export async function render(root) {
  const backends = getBackends().filter((backend) => backend.type !== 'local');
  if (!backends.some((backend) => backend.id === state.cloudBackendId)) {
    state.cloudBackendId = backends[0]?.id || '';
  }
  root.innerHTML = `
    ${pageHead({
      eyebrow: 'MEDIA LIBRARY',
      title: '媒体库',
      sub: '原画质分片备份、跨端索引与在线解密回看。所有加密分片只在客户端内存中还原。',
      actions: `
        <button class="btn ghost" id="refreshLibrary">${icon('refresh')}刷新</button>
        <button class="btn primary" id="gotoImport">${icon('upload')}导入素材</button>
      `
    })}
    <div class="stats-row" id="libraryStats"></div>
    <div class="toolbar">
      <div class="filter-chips" id="sourceSwitch">
        <button class="chip ${state.source === 'local' ? 'active' : ''}" data-source="local">本机库</button>
        <button class="chip ${state.source === 'cloud' ? 'active' : ''}" data-source="cloud">云端库</button>
      </div>
      <select class="select" id="cloudBackend" style="width:auto;min-height:38px;${state.source === 'cloud' ? '' : 'display:none'}" aria-label="云端存储后端">
        ${backends.length ? backends.map((backend) => `<option value="${backend.id}" ${backend.id === state.cloudBackendId ? 'selected' : ''}>${escapeHtml(backend.name)} · ${escapeHtml(backend.type)}</option>`).join('') : '<option value="">未配置云端后端</option>'}
      </select>
      <div class="filter-chips" id="cloudModeSwitch" style="${state.source === 'cloud' ? '' : 'display:none'}" title="默认只显示软件上传的媒体；全部文件按 10 项分页加载">
        <button class="chip ${state.cloudMode === 'app' ? 'active' : ''}" data-cloud-mode="app">软件上传</button>
        <button class="chip ${state.cloudMode === 'all' ? 'active' : ''}" data-cloud-mode="all">全部文件</button>
      </div>
      <div class="search-box">
        ${icon('search')}
        <input class="input" id="librarySearch" type="search" placeholder="搜索文件名…" value="${escapeHtml(state.search)}" />
      </div>
      <div class="filter-chips" id="kindChips">
        ${[
          ['all', '全部'],
          ['image', '图片'],
          ['video', '视频'],
          ['audio', '音频']
        ].map(([value, label]) => `<button class="chip ${state.kind === value ? 'active' : ''}" data-kind="${value}">${label}</button>`).join('')}
      </div>
      <select class="select" id="statusFilter" style="width:auto;min-height:38px" aria-label="上传状态">
        <option value="all" ${state.status === 'all' ? 'selected' : ''}>全部状态</option>
        <option value="pending" ${state.status === 'pending' ? 'selected' : ''}>待上传 / 上传中</option>
        <option value="uploaded" ${state.status === 'uploaded' ? 'selected' : ''}>已上传</option>
      </select>
      <select class="select" id="encryptedFilter" style="width:auto;min-height:38px" aria-label="加密状态">
        <option value="all" ${state.encrypted === 'all' ? 'selected' : ''}>全部加密状态</option>
        <option value="yes" ${state.encrypted === 'yes' ? 'selected' : ''}>仅加密</option>
        <option value="no" ${state.encrypted === 'no' ? 'selected' : ''}>仅未加密</option>
      </select>
      <div class="view-toggle" id="viewToggle" title="切换视图">
        <button data-view="grid" class="${state.view === 'grid' ? 'active' : ''}" aria-label="网格视图">${icon('grid', 15)}</button>
        <button data-view="list" class="${state.view === 'list' ? 'active' : ''}" aria-label="列表视图">${icon('list', 15)}</button>
      </div>
    </div>
    <div id="libraryList"></div>
  `;

  const statsEl = root.querySelector('#libraryStats');
  const listEl = root.querySelector('#libraryList');
  const searchInput = root.querySelector('#librarySearch');
  const statusFilter = root.querySelector('#statusFilter');
  const encryptedFilter = root.querySelector('#encryptedFilter');
  const cloudBackendSelect = root.querySelector('#cloudBackend');
  const cloudModeSwitch = root.querySelector('#cloudModeSwitch');
  const sourceSwitch = root.querySelector('#sourceSwitch');
  let cloudObserver = null;
  let localObserver = null;
  let cloudLoadToken = 0;

  function syncSourceUI() {
    sourceSwitch?.querySelectorAll('[data-source]').forEach((button) => {
      button.classList.toggle('active', button.dataset.source === state.source);
    });
    if (cloudBackendSelect) cloudBackendSelect.style.display = state.source === 'cloud' ? '' : 'none';
    if (cloudModeSwitch) {
      cloudModeSwitch.style.display = state.source === 'cloud' ? '' : 'none';
      cloudModeSwitch.querySelectorAll('[data-cloud-mode]').forEach((button) => {
        button.classList.toggle('active', button.dataset.cloudMode === state.cloudMode);
      });
    }
    if (statusFilter) statusFilter.style.display = state.source === 'cloud' ? 'none' : '';
    const refresh = root.querySelector('#refreshLibrary');
    if (refresh) refresh.textContent = state.source === 'cloud' ? '刷新云端' : '刷新';
  }

  function cloudStats(items) {
    return {
      count: items.length,
      sizeBytes: items.reduce((sum, item) => sum + (item.sizeBytes || 0), 0),
      segments: items.reduce((sum, item) => sum + (item.segmentCount || 0), 0),
      encrypted: items.filter((item) => item.encrypted).length,
      raw: items.filter((item) => item.raw).length
    };
  }

  function filteredCloudItems(items) {
    const keyword = state.search.trim().toLowerCase();
    return items.filter((item) => {
      if (state.kind !== 'all' && item.kind !== state.kind) return false;
      if (state.encrypted === 'yes' && !item.encrypted) return false;
      if (state.encrypted === 'no' && item.encrypted) return false;
      if (keyword && !String(displayNameOf(item)).toLowerCase().includes(keyword)) return false;
      return true;
    });
  }

  function cloudCardHtml(item) {
    const name = displayNameOf(item);
    const locked = item.encrypted && !securityState().unlocked;
    return `
      <article class="media-card" data-cloud-id="${escapeHtml(item.id)}" tabindex="0" role="button" aria-label="${escapeHtml(name)}">
        <div class="media-poster" data-cloud-poster="${escapeHtml(item.id)}">
          ${!locked && item.thumbnailUrl ? `<img src="${escapeHtml(item.thumbnailUrl)}" alt="" loading="lazy" />` : `<div class="poster-placeholder">${icon(kindIcon(item.kind), 30)}</div>`}
          <div class="media-badges">
            <span class="badge accent">云端</span>
            ${item.pending ? '<span class="badge warn">索引待读取</span>' : item.raw ? '<span class="badge outline">原始文件</span>' : modeBadge(item.mode)}
          </div>
          ${item.encrypted ? `<div class="media-lock">${icon('lock', 13)}</div>` : ''}
          ${item.durationSec ? `<div class="media-duration">${formatDuration(item.durationSec)}</div>` : ''}
        </div>
        <div class="media-body">
          <div class="media-name-row">
            <div class="media-name truncate">${escapeHtml(name)}</div>
            ${item.pending
              ? `<button type="button" class="btn sm" data-cloud-retry="${escapeHtml(item.id)}">重试</button>`
              : `<button type="button" class="btn sm ghost cloud-more" data-cloud-actions="${escapeHtml(item.id)}" aria-label="云端操作" title="云端操作">${icon('more', 14)}</button>`}
          </div>
          <div class="media-meta">
            <span>${item.pending ? '等待刷新' : formatBytes(item.sizeBytes)}</span>
            <span class="sep"></span>
            <span>${item.pending ? '索引读取失败' : item.raw ? '未分片' : `${item.segmentCount} 片`}</span>
            <span class="sep"></span>
            <span>${item.createdAt ? relativeTime(item.createdAt) : '云端'}</span>
          </div>
        </div>
      </article>
    `;
  }

  function cloudRow(item) {
    const name = displayNameOf(item);
    const locked = item.encrypted && !securityState().unlocked;
    return `
      <div class="media-row" data-cloud-id="${escapeHtml(item.id)}" tabindex="0" role="button" aria-label="${escapeHtml(name)}">
        <div class="media-thumb" data-cloud-poster="${escapeHtml(item.id)}">${!locked && item.thumbnailUrl ? `<img src="${escapeHtml(item.thumbnailUrl)}" alt="" loading="lazy" />` : `<div class="poster-placeholder">${icon(kindIcon(item.kind), 17)}</div>`}</div>
        <div class="media-row-main">
          <div class="media-row-title truncate">${escapeHtml(name)}</div>
          <div class="media-row-meta">
            <span>${item.pending ? '等待刷新' : formatBytes(item.sizeBytes)}</span>
            <span>·</span><span>${item.pending ? '索引读取失败' : item.raw ? '云端原始文件' : `${item.segmentCount} 片`}</span>
            <span>·</span>${item.pending ? '<span>稍后重试</span>' : item.encrypted ? `<span class="text-warn">${icon('lock', 11)}</span>` : '<span>未加密</span>'}
          </div>
        </div>
        <div class="media-row-side">
          <span class="badge ${item.pending ? 'warn' : 'accent'}">${item.pending ? '待读取' : '云端'}</span>
          ${item.pending
            ? `<button type="button" class="btn sm" data-cloud-retry="${escapeHtml(item.id)}">重试</button>`
            : `<button type="button" class="btn sm ghost" data-cloud-actions="${escapeHtml(item.id)}" aria-label="云端操作" title="云端操作">${icon('more', 14)}</button>`}
          <button class="btn sm ghost" data-cloud-open="${escapeHtml(item.id)}">${icon('chevronRight', 13)}</button>
        </div>
      </div>
    `;
  }

  async function hydrateCloudPosters(items) {
    const targets = items.slice(0, 60).filter((item) => !item.raw
      && (item.manifest?.poster || (item.kind === 'video' && item.encrypted))
      && !(item.encrypted && !securityState().unlocked));
    let cursor = 0;
    const workers = Array.from({ length: Math.min(6, targets.length) }, async () => {
      while (cursor < targets.length) {
        const item = targets[cursor++];
        const holder = listEl.querySelector(`[data-cloud-poster="${CSS.escape(item.id)}"]`);
        if (!holder) continue;
        try {
          const url = await getPosterUrl(item);
          if (!url) continue;
          const img = document.createElement('img');
          img.src = url;
          img.alt = displayNameOf(item);
          img.loading = 'lazy';
          holder.querySelector('img')?.remove();
          holder.insertBefore(img, holder.firstChild);
          holder.querySelector('.poster-placeholder')?.remove();
        } catch {
          /* 云端缩略图失败不影响列表 */
        }
      }
    });
    await Promise.all(workers);
  }

  function mergeCloudItems(current, incoming) {
    const map = new Map();
    for (const item of [...(current || []), ...(incoming || [])]) {
      const key = item.raw ? `raw:${item.id}` : `media:${item.id}`;
      if (!map.has(key)) map.set(key, item);
    }
    return [...map.values()];
  }

  async function loadCloud(force = false) {
    const backendId = cloudBackendSelect?.value || state.cloudBackendId;
    if (!backendId) {
      state.cloudBackendId = '';
      state.cloudItems = [];
      state.cloudError = '尚未配置云端存储后端，请先在设置 → 存储后端中添加 WebDAV 或一刻相册。';
      state.cloudLoading = false;
      draw();
      return false;
    }
    if (!force && state.cloudLoadedBackend === backendId && state.cloudLoadedMode === state.cloudMode && state.cloudItems?.length) {
      draw();
      return true;
    }
    const token = ++cloudLoadToken;
    state.cloudBackendId = backendId;
    state.cloudLoading = true;
    state.cloudError = null;
    state.cloudWarning = null;
    state.cloudItems = [];
    state.cloudVisible = 10;
    state.cloudCursor = null;
    state.cloudHasMoreRaw = false;
    state.cloudLoadingMore = false;
    state.cloudMoreError = null;
    state.cloudLoadedMode = state.cloudMode;
    draw();
    try {
      const appItems = await loadCloudAppMedia(backendId);
      if (token !== cloudLoadToken) return false;
      state.cloudItems = appItems;
      const pendingCount = appItems.filter((item) => item.pending).length;
      state.cloudWarning = [
        appItems.warning,
        pendingCount ? `有 ${pendingCount} 个云端媒体索引读取失败（可能被一刻相册限流），请稍后刷新重试` : null
      ].filter(Boolean).join('；') || null;
      state.cloudLoadedBackend = backendId;
      if (state.cloudMode === 'all') {
        try {
          const page = await loadCloudRawPage(backendId, null, 10);
          if (token !== cloudLoadToken) return false;
          state.cloudItems = mergeCloudItems(state.cloudItems, page.items);
          state.cloudCursor = page.cursor;
          state.cloudHasMoreRaw = page.hasMore;
          if (page.warning) {
            state.cloudWarning = [state.cloudWarning, page.warning].filter(Boolean).join('；');
          }
        } catch (error) {
          if (token !== cloudLoadToken) return false;
          // 软件上传的媒体已经加载成功；普通文件分页失败时保留列表并显示重试，不要整页报错。
          state.cloudMoreError = error.message || String(error);
          state.cloudHasMoreRaw = true;
          state.cloudCursor = null;
        }
      }
      return true;
    } catch (error) {
      if (token !== cloudLoadToken) return false;
      state.cloudError = error.message || String(error);
      state.cloudItems = [];
      return false;
    } finally {
      if (token === cloudLoadToken) {
        state.cloudLoading = false;
        draw();
      }
    }
  }

  async function loadMoreCloud() {
    if (state.cloudLoading || state.cloudLoadingMore || state.cloudMoreError) return;
    const token = cloudLoadToken;
    const all = state.cloudItems || [];
    const filtered = filteredCloudItems(all);
    if (state.cloudVisible < filtered.length) {
      state.cloudVisible += 10;
      draw();
      return;
    }
    if (state.cloudMode !== 'all' || !state.cloudHasMoreRaw) return;
    state.cloudLoadingMore = true;
    draw();
    try {
      const page = await loadCloudRawPage(state.cloudBackendId, state.cloudCursor, 10);
      if (token !== cloudLoadToken) return;
      state.cloudItems = mergeCloudItems(state.cloudItems, page.items);
      state.cloudCursor = page.cursor;
      state.cloudHasMoreRaw = page.hasMore;
      if (page.warning) state.cloudWarning = page.warning;
      state.cloudVisible += 10;
    } catch (error) {
      if (token !== cloudLoadToken) return;
      state.cloudMoreError = error.message || String(error);
    } finally {
      if (token === cloudLoadToken) {
        state.cloudLoadingMore = false;
        draw();
      }
    }
  }

  function drawCloud(token = ++drawSequence) {
    if (token !== drawSequence) return;
    if (state.cloudLoading) {
      statsEl.innerHTML = '';
      listEl.innerHTML = `<div class="card"><div class="card-body" style="display:flex;align-items:center;gap:12px"><div class="spinner"></div><div class="field-desc">正在读取云端索引与文件列表…</div></div></div>`;
      return;
    }
    if (state.cloudError) {
      statsEl.innerHTML = '';
      listEl.innerHTML = emptyState({
        iconName: 'alert',
        title: '无法读取云端列表',
        desc: state.cloudError,
        actions: `<button class="btn primary" id="retryCloud">${icon('refresh')}重试</button><button class="btn" id="cloudSettings">${icon('settings')}存储后端设置</button>`
      });
      listEl.querySelector('#retryCloud')?.addEventListener('click', () => loadCloud(true));
      listEl.querySelector('#cloudSettings')?.addEventListener('click', () => navigate('/settings?section=backends'));
      return;
    }
    const all = state.cloudItems || [];
    const stats = cloudStats(all);
    statsEl.innerHTML = [
      statCard({ label: '已加载媒体', value: stats.count, unit: '项', iconName: 'cloudUpload' }),
      statCard({ label: '云端体积', value: formatBytes(stats.sizeBytes), iconName: 'hardDrive' }),
      statCard({ label: '分片总数', value: stats.segments, unit: '片', iconName: 'package' }),
      statCard({ label: '原始文件 / 加密', value: `${stats.raw} / ${stats.encrypted}`, iconName: 'shield' })
    ].join('');

    const filtered = filteredCloudItems(all);
    const visible = filtered.slice(0, state.cloudVisible);
    const more = filtered.length > visible.length || state.cloudHasMoreRaw;
    const warningHtml = state.cloudWarning
      ? `<div class="warn-box" style="margin-bottom:14px">${icon('alert', 16)}<div>${escapeHtml(state.cloudWarning)}。当前显示本地已知索引，远端目录可能未完整列出。</div></div>`
      : '';
    const moreErrorHtml = state.cloudMoreError
      ? `<div class="warn-box" style="margin:14px 0">${icon('alert', 16)}<div>${escapeHtml(state.cloudMoreError)} <button class="btn sm" id="cloudLoadMoreRetry">重试加载更多</button></div></div>`
      : '';
    const loadMoreHtml = more && !state.cloudMoreError
      ? `<div id="cloudLoadMore" style="display:flex;align-items:center;justify-content:center;gap:8px;padding:20px 12px;color:var(--muted);font-size:12px;cursor:pointer">${state.cloudLoadingMore ? `<span class="spinner" style="width:15px;height:15px"></span>正在加载更多云端文件…` : '继续滚动加载更多'}</div>`
      : '';
    const bindLoadMore = () => {
      cloudObserver?.disconnect();
      cloudObserver = null;
      if (state.cloudMoreError) return;
      const sentinel = listEl.querySelector('#cloudLoadMore');
      if (!sentinel) return;
      if ('IntersectionObserver' in window) {
        cloudObserver = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) loadMoreCloud();
        }, { rootMargin: '240px' });
        cloudObserver.observe(sentinel);
      }
    };
    if (!all.length) {
      listEl.innerHTML = `${warningHtml}${moreErrorHtml}${emptyState({
        iconName: 'cloud',
        title: '云端还没有可浏览的媒体',
        desc: '默认只加载软件上传的媒体。切换到“全部文件”可查看云端普通图片和视频；列表会按 10 项分页加载。',
        actions: `<button class="btn primary" id="retryCloud">${icon('refresh')}刷新云端</button>`
      })}${loadMoreHtml}`;
      listEl.querySelector('#retryCloud')?.addEventListener('click', () => loadCloud(true));
      bindLoadMore();
      return;
    }
    if (!filtered.length) {
      listEl.innerHTML = `${warningHtml}${moreErrorHtml}${emptyState({
        iconName: 'search',
        title: '当前已加载项中没有匹配的媒体',
        desc: '试试更换关键词或筛选条件；继续滚动会加载更多云端文件。',
        actions: `<button class="btn" id="clearCloudFilters">${icon('x')}清除筛选</button>`
      })}${loadMoreHtml}`;
      listEl.querySelector('#clearCloudFilters')?.addEventListener('click', () => {
        state.search = '';
        state.kind = 'all';
        state.encrypted = 'all';
        state.cloudVisible = 10;
        state.localVisible = 30;
        searchInput.value = '';
        encryptedFilter.value = 'all';
        root.querySelectorAll('[data-kind]').forEach((chip) => chip.classList.toggle('active', chip.dataset.kind === 'all'));
        draw();
      });
      bindLoadMore();
      return;
    }
    listEl.innerHTML = `${warningHtml}${moreErrorHtml}${state.view === 'list'
      ? `<div class="media-list">${visible.map(cloudRow).join('')}</div>`
      : `<div class="media-grid">${visible.map(cloudCardHtml).join('')}</div>`}${loadMoreHtml}`;
    hydrateCloudPosters(visible);
    bindLoadMore();
  }

  async function openCloudPreview(item) {
    if (item?.pending) {
      toast('该云端媒体的索引尚未读取成功（可能是一刻相册限流）。请稍后点击“刷新云端”重试。', {
        type: 'warn',
        title: '索引待读取'
      });
      return;
    }
    if (item.encrypted && !securityState().unlocked) {
      const unlocked = await ensureUnlocked('预览云端加密素材需要先解锁主密钥', item.manifest);
      if (!unlocked) return;
    }
    const displayName = await resolveMediaDisplayName(item);
    item = { ...item, displayName, fileName: displayName };
    let objectUrl = null;
    let mediaEl = null;
    let closed = false;
    const controller = new AbortController();
    let encryptedStreamUrl = null;
    let encryptedSegmentLoader = null;
    let nativeStreamHandle = null;
    let tsPlayerHandle = null;
    const releaseStreaming = async () => {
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
      if (encryptedSegmentLoader) {
        encryptedSegmentLoader.dispose();
        encryptedSegmentLoader = null;
      }
    };
    const modal = openModal({
      title: displayName,
      sub: `云端 · ${formatBytes(item.sizeBytes)}${item.raw ? ' · 原始文件' : ` · ${item.segmentCount} 片`} · v${APP_VERSION}`,
      size: 'wide',
      body: `<div class="player-loading" style="position:relative;min-height:260px;background:var(--surface)"><div class="player-loading-inner"><div class="spinner lg"></div><div class="player-loading-title">正在准备在线播放…</div><div class="player-loading-sub cloud-preview-status">连接云端并定位分片</div></div></div>`,
      actions: [
        {
          label: '下载到本地',
          variant: 'primary',
          icon: 'download',
          keepOpen: false,
          onClick: async () => {
            try {
              const size = await downloadCloudMedia(item);
              toast(`已下载 ${formatBytes(size)}，不会写入本地媒体库`, { type: 'ok', title: '下载完成' });
            } catch (error) {
              toast(error.message, { type: 'err', title: '下载失败' });
            }
            return false;
          }
        },
        { label: '关闭' }
      ],
      onClose: () => {
        closed = true;
        controller.abort();
        releaseStreaming();
        resetVideoFullscreen();
        closeImageLightbox();
        if (mediaEl) {
          try { mediaEl.pause?.(); } catch {}
          try { mediaEl.removeAttribute('src'); } catch {}
          try { mediaEl.load?.(); } catch {}
        }
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      }
    });
    const body = modal.element.querySelector('.modal-body');

    const showDecodeError = () => {
      body.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert', 28)}</div><div class="empty-title">浏览器无法解码该媒体</div><div class="empty-desc">文件已成功从云端读取，但当前浏览器/设备不支持它的编码或容器（如 H.265/HEVC、AVI/MKV、HEIC）。请点击“下载到本地”后用系统播放器打开。</div></div>`;
    };

    const renderBlob = (blob) => {
      objectUrl = URL.createObjectURL(blob);
      if (item.kind === 'image') {
        body.innerHTML = `<img src="${objectUrl}" alt="${escapeHtml(displayName)}" style="max-height:68vh;width:auto;margin:0 auto;display:block" />`;
      } else if (item.kind === 'video') {
        body.innerHTML = `<video src="${objectUrl}" controls autoplay playsinline style="width:100%;max-height:68vh;background:#000"></video>`;
      } else if (item.kind === 'audio') {
        body.innerHTML = `<audio src="${objectUrl}" controls autoplay style="width:100%"></audio>`;
      } else {
        body.innerHTML = `<div class="empty"><div class="empty-icon">${icon('file', 28)}</div><div class="empty-title">无法在线预览</div><div class="empty-desc">该类型需要下载到本地后打开。</div></div>`;
      }
      const mediaElement = body.querySelector('img, video, audio');
      mediaEl = mediaElement;
      if (mediaElement?.tagName === 'VIDEO') enhanceVideoFullscreen(mediaElement);
      else if (mediaElement?.tagName === 'IMG') enhanceImageFullscreen(mediaElement, { title: displayName });
      mediaElement?.addEventListener('error', showDecodeError, { once: true });
    };

    const updateProgress = (progress) => {
      const statusEl = body.querySelector('.cloud-preview-status');
      if (!statusEl) return;
      if (progress.phase === 'fetching') {
        statusEl.textContent = `正在拉取分片 ${progress.done + 1}/${progress.total}…`;
      } else if (progress.exporting) {
        statusEl.textContent = '准备下载…';
      } else {
        statusEl.textContent = `已完成并校验分片 ${progress.done}/${progress.total}`;
      }
    };

    try {
      // 加密视频 / 音频：优先按需解密流式播放，只拉取当前播放 / seek 覆盖到的分片；
      // 不再把 2GB / 数百片全部解密重组后才开始播放。
      if (item.encrypted && (item.kind === 'video' || item.kind === 'audio')) {
        const statusEl = body.querySelector('.cloud-preview-status');
        if (statusEl) statusEl.textContent = '建立按需解密流式播放…';
        let streamUrl = null;
        try {
          encryptedSegmentLoader = createSegmentLoader(item, {
            onEvent: (event) => {
              const currentStatus = body.querySelector('.cloud-preview-status');
              if (!currentStatus) return;
              if (event.phase === 'loading') {
                currentStatus.textContent = `按需解密分片 ${event.index + 1}/${event.total}…`;
              } else if (event.phase === 'loaded') {
                currentStatus.textContent = `已按需解密分片 ${event.index + 1}/${event.total} · 边播边取`;
              }
            }
          });
          const tsInfo = await detectTsPlayback(encryptedSegmentLoader, item).catch(() => ({ isTs: false }));
          if (tsInfo.isTs) {
            if (closed) {
              await releaseStreaming();
              return;
            }
            body.innerHTML = `<video controls autoplay playsinline style="width:100%;max-height:68vh;background:#000"></video>`;
            const mediaElement = body.querySelector('video');
            mediaEl = mediaElement;
            enhanceVideoFullscreen(mediaElement);
            mediaElement.addEventListener('error', async () => {
              if (closed || tsPlayerHandle?.destroyed) return;
              const code = mediaElement.error?.code || '未知';
              await releaseStreaming();
              body.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert', 28)}</div><div class="empty-title">MPEG-TS 播放失败（错误 ${code}）</div><div class="empty-desc">当前浏览器可能不支持该视频编码（如 H.265/HEVC），或分片数据损坏；可点击“下载到本地”后用系统播放器打开。</div></div>`;
            }, { once: true });
            tsPlayerHandle = createTsMsePlayer({
              video: mediaElement,
              loader: encryptedSegmentLoader,
              media: item,
              probe: tsInfo.probe,
              firstSegment: tsInfo.firstSegment,
              onError: async (error) => {
                if (closed) return;
                const message = error?.message || 'MPEG-TS 转封装播放失败';
                await releaseStreaming();
                body.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert', 28)}</div><div class="empty-title">MPEG-TS 转封装播放失败</div><div class="empty-desc">${escapeHtml(message)}</div></div>`;
              }
            });
            try {
              await tsPlayerHandle.start();
            } catch (error) {
              if (closed) return;
              await releaseStreaming();
              body.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert', 28)}</div><div class="empty-title">MPEG-TS 转封装播放失败</div><div class="empty-desc">${escapeHtml(error?.message || error)}</div></div>`;
            }
            return;
          }
          if (isDesktop()) {
            const handle = await getNativeEncryptedStreamUrl(encryptedSegmentLoader, item).catch(() => null);
            if (handle?.url) {
              nativeStreamHandle = handle;
              streamUrl = handle.url;
            }
          }
          if (!streamUrl) {
            streamUrl = await getEncryptedStreamUrl(item, { loader: encryptedSegmentLoader }).catch(() => null);
            if (streamUrl) encryptedStreamUrl = streamUrl;
          }
        } catch {
          streamUrl = null;
        }
        if (closed) {
          await releaseStreaming();
          return;
        }
        if (streamUrl) {
          if (item.kind === 'video') {
            body.innerHTML = `<video src="${streamUrl}" controls autoplay playsinline style="width:100%;max-height:68vh;background:#000"></video>`;
          } else {
            body.innerHTML = `<audio src="${streamUrl}" controls autoplay style="width:100%"></audio>`;
          }
          const mediaElement = body.querySelector('video, audio');
          mediaEl = mediaElement;
          if (mediaElement?.tagName === 'VIDEO') enhanceVideoFullscreen(mediaElement);
          mediaElement?.addEventListener('error', async () => {
            if (closed) return;
            const code = mediaElement.error?.code;
            await releaseStreaming();
            if (code === 3 || code === 4) {
              showDecodeError();
              return;
            }
            body.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert', 28)}</div><div class="empty-title">加密流式播放中断</div><div class="empty-desc">请检查存储后端连接后重试；也可以点击“下载到本地”后用系统播放器打开。</div></div>`;
          }, { once: true });
          return;
        }
        await releaseStreaming();
      }

      if (!item.encrypted && item.kind !== 'file') {
        const streamUrl = await getCloudStreamUrl(item).catch(() => null);
        if (streamUrl && !closed) {
          if (item.kind === 'image') {
            body.innerHTML = `<img src="${streamUrl}" alt="${escapeHtml(displayName)}" style="max-height:68vh;width:auto;margin:0 auto;display:block" />`;
          } else if (item.kind === 'video') {
            body.innerHTML = `<video src="${streamUrl}" controls autoplay playsinline style="width:100%;max-height:68vh;background:#000"></video>`;
          } else {
            body.innerHTML = `<audio src="${streamUrl}" controls autoplay style="width:100%"></audio>`;
          }
          const mediaElement = body.querySelector('img, video, audio');
          mediaEl = mediaElement;
          if (mediaElement?.tagName === 'VIDEO') enhanceVideoFullscreen(mediaElement);
          else if (mediaElement?.tagName === 'IMG') enhanceImageFullscreen(mediaElement, { title: displayName });
          let fallingBack = false;
          mediaElement?.addEventListener('error', async () => {
            if (closed) return;
            clearCloudStreamUrl(item);
            const code = mediaElement.error?.code;
            // 视频编码/容器不支持（3=解码失败，4=源不支持）时不必再整段下载
            if (item.kind === 'video' && (code === 3 || code === 4)) {
              showDecodeError();
              return;
            }
            if (fallingBack) {
              showDecodeError();
              return;
            }
            fallingBack = true;
            try {
              body.innerHTML = `<div class="player-loading" style="position:relative;min-height:260px;background:var(--surface)"><div class="player-loading-inner"><div class="spinner lg"></div><div class="player-loading-title">流式播放失败，正在回退…</div><div class="player-loading-sub cloud-preview-status">从云端完整拉取并校验分片</div></div></div>`;
              const blob = await previewCloudMedia(item, { signal: controller.signal, onProgress: updateProgress });
              if (closed) return;
              renderBlob(blob);
            } catch {
              if (closed || controller.signal.aborted) return;
              showDecodeError();
            }
          });
          return;
        }
      }

      const blob = await previewCloudMedia(item, { signal: controller.signal, onProgress: updateProgress });
      if (closed) return;
      renderBlob(blob);
    } catch (error) {
      if (closed || controller.signal.aborted) return;
      await releaseStreaming();
      body.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert', 28)}</div><div class="empty-title">云端预览失败</div><div class="empty-desc">${escapeHtml(error.message)}</div></div>`;
    }
  }

  function promptCloudName(item) {
    return new Promise((resolve) => {
      const currentName = displayNameOf(item);
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      openModal({
        title: '修改云端名称',
        sub: '只更新索引中的显示名称，不会重新编码文件',
        size: 'slim',
        body: `
          <div class="field">
            <label class="field-label" for="cloudNewName">新名称</label>
            <input class="input" id="cloudNewName" value="${escapeHtml(currentName)}" />
            <div class="field-desc">扩展名会自动保留；一刻相册会同时重命名相册。</div>
          </div>
          <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
        `,
        actions: [
          { label: '取消', onClick: () => finish(null) },
          {
            label: '保存',
            variant: 'primary',
            onClick: async (_close, backdrop) => {
              const value = backdrop.querySelector('#cloudNewName')?.value.trim() || '';
              const errorBox = backdrop.querySelector('.modal-error');
              if (!value) {
                if (errorBox) {
                  errorBox.textContent = '名称不能为空';
                  errorBox.style.display = 'block';
                }
                return false;
              }
              finish(value);
              return true;
            }
          }
        ],
        onMount(backdrop) {
          const input = backdrop.querySelector('#cloudNewName');
          input?.focus();
          input?.select();
          input?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              backdrop.querySelector('[data-action="1"]')?.click();
            }
          });
        },
        onClose: () => finish(null)
      });
    });
  }

  async function openCloudActions(item) {
    if (!item) return;
    if (item.pending) {
      toast('该云端媒体的索引尚未读取成功，请稍后点击“刷新云端”重试。', { type: 'warn', title: '索引待读取' });
      return;
    }
    const canRename = (!item.raw || item.backendType === 'webdav') && !item.encrypted;
    const modal = openModal({
      title: displayNameOf(item),
      sub: `云端 · ${formatBytes(item.sizeBytes)}${item.raw ? ' · 原始文件' : ` · ${item.segmentCount} 片`}`,
      size: 'slim',
      body: `
        <div class="cloud-action-list">
          <button type="button" class="cloud-action" data-cloud-action="download">${icon('download', 16)}<span>下载到本地</span></button>
          ${canRename ? `<button type="button" class="cloud-action" data-cloud-action="rename">${icon('edit', 16)}<span>修改名称</span></button>` : ''}
          <button type="button" class="cloud-action danger" data-cloud-action="delete">${icon('trash', 16)}<span>删除云端文件</span></button>
        </div>
      `,
      actions: [{ label: '关闭' }]
    });

    modal.element.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-cloud-action]');
      if (!button) return;
      const action = button.dataset.cloudAction;
      if (action === 'download') {
        modal.close();
        if (item.encrypted) {
          const unlocked = await ensureUnlocked('下载加密素材需要先解锁主密钥', item.manifest);
          if (!unlocked) return;
        }
        try {
          const displayName = await resolveMediaDisplayName(item);
          const downloadItem = { ...item, fileName: displayName, displayName };
          const size = await downloadCloudMedia(downloadItem);
          toast(`已下载 ${formatBytes(size)}，不会写入本地媒体库`, { type: 'ok', title: '下载完成' });
        } catch (error) {
          toast(error.message, { type: 'err', title: '下载失败' });
        }
        return;
      }
      if (action === 'rename') {
        modal.close();
        const name = await promptCloudName(item);
        if (!name) return;
        try {
          await renameCloudItem(item, name);
          toast('云端名称已更新', { type: 'ok' });
          await loadCloud(true);
        } catch (error) {
          toast(error.message, { type: 'err', title: '修改失败' });
        }
        return;
      }
      if (action === 'delete') {
        modal.close();
        const detail = item.raw
          ? '该云端原始文件'
          : `该媒体的 ${item.segmentCount} 个分片、封面和索引`;
        const ok = await confirmDialog({
          title: '删除云端文件？',
          message: `将从云端永久删除「${displayNameOf(item)}」的${detail.replace(/^该/, '')}。此操作不可撤销。`,
          confirmText: '删除',
          danger: true
        });
        if (!ok) return;
        try {
          const result = await deleteCloudItem(item);
          if (result?.notFound) toast('云端文件已不存在，已从本软件移除', { type: 'ok' });
          else if (result?.localRemoved) toast('云端文件与本地记录已删除', { type: 'ok' });
          else toast('云端文件已删除', { type: 'ok' });
          await loadCloud(true);
        } catch (error) {
          toast(error.message, { type: 'err', title: '删除失败' });
        }
      }
    });
  }

  async function draw() {
    const token = ++drawSequence;
    if (state.source === 'cloud') {
      drawCloud(token);
      return;
    }
    const all = await listMedia();
    // 解锁 / 切换筛选时可能有多个 draw 并发；只允许最新一次写入 DOM，
    // 避免较早开始、较晚返回的“锁定状态”结果覆盖解锁后的名称。
    if (token !== drawSequence) return;
    const stats = mediaStats(all);
    statsEl.innerHTML = [
      statCard({ label: '媒体总数', value: stats.count, unit: '项', iconName: 'layers' }),
      statCard({ label: '原始体积', value: formatBytes(stats.sizeBytes), iconName: 'hardDrive' }),
      statCard({ label: '分片总数', value: stats.segments, unit: '片', iconName: 'package' }),
      statCard({ label: '待上传 / 加密', value: `${stats.pending} / ${stats.encrypted}`, iconName: 'cloudUpload' })
    ].join('');

    const keyword = state.search.trim().toLowerCase();
    const filtered = all.filter((media) => {
      if (state.kind !== 'all' && media.kind !== state.kind) return false;
      if (state.status === 'pending' && !['ready', 'partial', 'failed', 'uploading'].includes(media.status)) return false;
      if (state.status === 'uploaded' && media.status !== 'uploaded') return false;
      if (state.encrypted === 'yes' && !media.encrypted) return false;
      if (state.encrypted === 'no' && media.encrypted) return false;
      if (keyword && !String(displayNameOf(media)).toLowerCase().includes(keyword)) return false;
      return true;
    });

    if (!all.length) {
      listEl.innerHTML = emptyState({
        iconName: 'film',
        title: '媒体库还是空的',
        desc: '导入视频、图片或音频，帧库会把它们无损切片、可选加密并备份到存储后端。',
        actions: `
          <button class="btn primary" id="emptyImport">${icon('upload')}导入素材</button>
          <button class="btn" id="emptyDemo">${icon('sparkles')}去生成演示素材</button>
        `
      });
      bindEmpty();
      return;
    }

    if (!filtered.length) {
      listEl.innerHTML = emptyState({
        iconName: 'search',
        title: '没有匹配的媒体',
        desc: '试试更换关键词或筛选条件。',
        actions: `<button class="btn" id="clearFilters">${icon('x')}清除筛选</button>`
      });
      listEl.querySelector('#clearFilters')?.addEventListener('click', () => {
        state.search = '';
        state.kind = 'all';
        state.status = 'all';
        state.encrypted = 'all';
        state.localVisible = 30;
        searchInput.value = '';
        statusFilter.value = 'all';
        encryptedFilter.value = 'all';
        root.querySelectorAll('[data-kind]').forEach((chip) => chip.classList.toggle('active', chip.dataset.kind === 'all'));
        draw();
      });
      return;
    }

    const visible = filtered.slice(0, state.localVisible);
    const more = filtered.length > visible.length;
    const loadMoreHtml = more
      ? `<div id="localLoadMore" style="display:flex;align-items:center;justify-content:center;gap:8px;padding:20px 12px;color:var(--muted);font-size:12px;cursor:pointer">继续滚动加载更多</div>`
      : '';
    if (state.view === 'list') {
      listEl.innerHTML = `<div class="media-list">${visible.map(mediaRow).join('')}</div>${loadMoreHtml}`;
    } else {
      listEl.innerHTML = `<div class="media-grid">${visible.map(mediaCardHtml).join('')}</div>${loadMoreHtml}`;
    }
    hydratePosters(visible);
    localObserver?.disconnect();
    localObserver = null;
    const sentinel = listEl.querySelector('#localLoadMore');
    if (sentinel && 'IntersectionObserver' in window) {
      localObserver = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          state.localVisible += 30;
          draw();
        }
      }, { rootMargin: '240px' });
      localObserver.observe(sentinel);
    }
  }

  function mediaCardHtml(media) {
    const name = displayNameOf(media);
    return `
      <article class="media-card" data-media-id="${media.id}" tabindex="0" role="button" aria-label="${escapeHtml(name)}">
        <div class="media-poster" data-poster="${media.id}">
          <div class="poster-placeholder">${icon(kindIcon(media.kind), 30)}</div>
          <div class="media-badges">
            ${modeBadge(media.mode)}
            ${media.status !== 'uploaded' ? mediaStatusBadge(media) : ''}
          </div>
          ${media.encrypted ? `<div class="media-lock">${icon('lock', 13)}</div>` : ''}
          ${media.durationSec ? `<div class="media-duration">${formatDuration(media.durationSec)}</div>` : ''}
        </div>
        <div class="media-body">
          <div class="media-name truncate">${escapeHtml(name)}</div>
          <div class="media-meta">
            <span>${formatBytes(media.sizeBytes)}</span>
            <span class="sep"></span>
            <span>${media.segmentCount} 片</span>
            <span class="sep"></span>
            <span>${relativeTime(media.createdAt)}</span>
          </div>
          ${['uploading', 'partial'].includes(media.status) ? `
            <div class="media-progress">
              <div class="media-progress-text"><span>上传进度</span><span>${media.uploadedSegments || 0}/${media.segmentCount}</span></div>
              <div class="progress thin"><i style="width:${Math.round(((media.uploadedSegments || 0) / Math.max(1, media.segmentCount)) * 100)}%"></i></div>
            </div>` : ''}
        </div>
      </article>
    `;
  }

  function mediaRow(media) {
    const name = displayNameOf(media);
    return `
      <div class="media-row" data-media-id="${media.id}" tabindex="0" role="button" aria-label="${escapeHtml(name)}">
        <div class="media-thumb" data-poster="${media.id}">
          <div class="poster-placeholder">${icon(kindIcon(media.kind), 17)}</div>
        </div>
        <div class="media-row-main">
          <div class="media-row-title truncate">${escapeHtml(name)}</div>
          <div class="media-row-meta">
            <span>${formatBytes(media.sizeBytes)}</span>
            ${media.durationSec ? `<span>·</span><span>${formatDuration(media.durationSec)}</span>` : ''}
            <span>·</span><span>${media.segmentCount} 片</span>
            <span>·</span>${modeBadge(media.mode)}
            ${media.encrypted ? `<span class="text-warn">${icon('lock', 11)}</span>` : ''}
          </div>
        </div>
        <div class="media-row-side">
          ${mediaStatusBadge(media)}
          <button class="btn sm ghost" data-open="${media.id}">${icon('chevronRight', 13)}</button>
        </div>
      </div>
    `;
  }

  async function hydratePosters(mediaList) {
    for (const media of mediaList.slice(0, 60)) {
      const holder = listEl.querySelector(`[data-poster="${CSS.escape(media.id)}"]`);
      if (!holder) continue;
      try {
        const url = await getPosterUrl(media);
        if (!url) continue;
        const img = document.createElement('img');
        img.src = url;
        img.alt = displayNameOf(media);
        img.loading = 'lazy';
        holder.querySelector('img')?.remove();
        holder.insertBefore(img, holder.firstChild);
        holder.querySelector('.poster-placeholder')?.remove();
      } catch {
        /* 缩略图失败不影响列表 */
      }
    }
  }

  function bindEmpty() {
    listEl.querySelector('#emptyImport')?.addEventListener('click', () => navigate('/import'));
    listEl.querySelector('#emptyDemo')?.addEventListener('click', () => navigate('/import?demo=1'));
  }

  function openMedia(id) {
    if (id) navigate(`/media/${id}`);
  }

  const onListClick = (event) => {
    const source = event.target.closest('[data-source]');
    if (source) {
      state.source = source.dataset.source;
      syncSourceUI();
      if (state.source === 'cloud') {
        loadCloud();
      } else {
        draw();
      }
      return;
    }
    const cloudMode = event.target.closest('[data-cloud-mode]');
    if (cloudMode) {
      state.cloudMode = cloudMode.dataset.cloudMode;
      localStorage.setItem('zhenku_cloud_mode', state.cloudMode);
      syncSourceUI();
      loadCloud(true);
      return;
    }
    if (event.target.closest('#localLoadMore')) {
      state.localVisible += 30;
      draw();
      return;
    }
    if (event.target.closest('#cloudLoadMoreRetry')) {
      state.cloudMoreError = null;
      loadMoreCloud();
      return;
    }
    const cloudRetry = event.target.closest('[data-cloud-retry]');
    if (cloudRetry) {
      event.preventDefault();
      event.stopPropagation();
      toast('正在重新读取云端索引…', { type: 'info' });
      loadCloud(true);
      return;
    }
    if (event.target.closest('#cloudLoadMore')) {
      loadMoreCloud();
      return;
    }
    const chip = event.target.closest('[data-kind]');
    if (chip) {
      state.kind = chip.dataset.kind;
      state.cloudVisible = 10;
      state.localVisible = 30;
      state.cloudMoreError = null;
      root.querySelectorAll('[data-kind]').forEach((item) => item.classList.toggle('active', item === chip));
      draw();
      return;
    }
    const view = event.target.closest('[data-view]');
    if (view) {
      state.view = view.dataset.view;
      localStorage.setItem('zhenku_library_view', state.view);
      root.querySelectorAll('[data-view]').forEach((item) => item.classList.toggle('active', item === view));
      draw();
      return;
    }
    const cloudActions = event.target.closest('[data-cloud-actions]');
    if (cloudActions) {
      event.preventDefault();
      event.stopPropagation();
      const item = (state.cloudItems || []).find((entry) => entry.id === cloudActions.dataset.cloudActions);
      if (item) openCloudActions(item);
      return;
    }
    const cloudCard = event.target.closest('[data-cloud-id]');
    if (cloudCard) {
      const item = (state.cloudItems || []).find((entry) => entry.id === cloudCard.dataset.cloudId);
      if (item) openCloudPreview(item);
      return;
    }
    const card = event.target.closest('[data-media-id]');
    if (card) openMedia(card.dataset.mediaId);
  };

  root.addEventListener('click', onListClick);
  root.querySelector('#gotoImport')?.addEventListener('click', () => navigate('/import'));
  root.querySelector('#refreshLibrary')?.addEventListener('click', async () => {
    if (state.source === 'cloud') {
      const ok = await loadCloud(true);
      toast(ok ? '云端列表已刷新' : '云端列表刷新失败', { type: ok ? 'ok' : 'err' });
    } else {
      await draw();
      toast('媒体库已刷新', { type: 'ok' });
    }
  });
  cloudBackendSelect?.addEventListener('change', () => {
    state.cloudBackendId = cloudBackendSelect.value;
    loadCloud(true);
  });
  statusFilter?.addEventListener('change', () => {
    state.status = statusFilter.value;
    state.localVisible = 30;
    draw();
  });
  encryptedFilter?.addEventListener('change', () => {
    state.encrypted = encryptedFilter.value;
    state.cloudVisible = 10;
    state.localVisible = 30;
    state.cloudMoreError = null;
    draw();
  });
  const searchHandler = debounce(() => {
    state.search = searchInput.value;
    state.cloudVisible = 10;
    state.localVisible = 30;
    state.cloudMoreError = null;
    draw();
  }, 180);
  searchInput?.addEventListener('input', searchHandler);

  const onKey = (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.target.closest('[data-cloud-actions]')) return;
    const cloudCard = event.target.closest('[data-cloud-id]');
    if (cloudCard) {
      event.preventDefault();
      const item = (state.cloudItems || []).find((entry) => entry.id === cloudCard.dataset.cloudId);
      if (item) openCloudPreview(item);
      return;
    }
    if (event.target.closest('[data-media-id]')) {
      event.preventDefault();
      openMedia(event.target.closest('[data-media-id]').dataset.mediaId);
    }
  };
  root.addEventListener('keydown', onKey);

  const refresh = debounce(() => draw(), 450);
  const offMedia = on('media:changed', refresh);
  const offUpload = on('upload:update', refresh);
  const offSecurity = on('security', async () => {
    revokeAllPosterUrls();
    if (state.source === 'cloud' && Array.isArray(state.cloudItems)) {
      state.cloudItems = await Promise.all(state.cloudItems.map(attachDisplayName));
    }
    draw();
  });

  syncSourceUI();
  await draw();

  return () => {
    cloudObserver?.disconnect();
    localObserver?.disconnect();
    root.removeEventListener('click', onListClick);
    root.removeEventListener('keydown', onKey);
    offMedia();
    offUpload();
    offSecurity();
  };
}
