import { on } from '../../bus.js';
import { listMedia, mediaStats, revokeAllPosterUrls, getPosterUrl } from '../../services/media.js';
import {
  debounce,
  escapeHtml,
  formatBytes,
  formatDuration,
  relativeTime
} from '../../utils.js';
import {
  emptyState,
  kindIcon,
  mediaStatusBadge,
  modeBadge,
  pageHead,
  statCard,
  toast
} from '../../ui/components.js';
import { icon } from '../../ui/icons.js';
import { navigate } from '../../ui/router.js';

const state = {
  search: '',
  kind: 'all',
  status: 'all',
  view: localStorage.getItem('zhenku_library_view') || 'grid'
};

export async function render(root) {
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

  async function draw() {
    const all = await listMedia();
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
      if (keyword && !String(media.fileName).toLowerCase().includes(keyword)) return false;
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
        searchInput.value = '';
        statusFilter.value = 'all';
        root.querySelectorAll('[data-kind]').forEach((chip) => chip.classList.toggle('active', chip.dataset.kind === 'all'));
        draw();
      });
      return;
    }

    if (state.view === 'list') {
      listEl.innerHTML = `<div class="media-list">${filtered.map(mediaRow).join('')}</div>`;
    } else {
      listEl.innerHTML = `<div class="media-grid">${filtered.map(mediaCardHtml).join('')}</div>`;
    }
    hydratePosters(filtered);
  }

  function mediaCardHtml(media) {
    return `
      <article class="media-card" data-media-id="${media.id}" tabindex="0" role="button" aria-label="${escapeHtml(media.fileName)}">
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
          <div class="media-name truncate">${escapeHtml(media.fileName)}</div>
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
    return `
      <div class="media-row" data-media-id="${media.id}" tabindex="0" role="button" aria-label="${escapeHtml(media.fileName)}">
        <div class="media-thumb" data-poster="${media.id}">
          <div class="poster-placeholder">${icon(kindIcon(media.kind), 17)}</div>
        </div>
        <div class="media-row-main">
          <div class="media-row-title truncate">${escapeHtml(media.fileName)}</div>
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
        img.alt = media.fileName;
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
    const chip = event.target.closest('[data-kind]');
    if (chip) {
      state.kind = chip.dataset.kind;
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
    const card = event.target.closest('[data-media-id]');
    if (card) openMedia(card.dataset.mediaId);
  };

  root.addEventListener('click', onListClick);
  root.querySelector('#gotoImport')?.addEventListener('click', () => navigate('/import'));
  root.querySelector('#refreshLibrary')?.addEventListener('click', async () => {
    await draw();
    toast('媒体库已刷新', { type: 'ok' });
  });
  statusFilter?.addEventListener('change', () => {
    state.status = statusFilter.value;
    draw();
  });
  const searchHandler = debounce(() => {
    state.search = searchInput.value;
    draw();
  }, 180);
  searchInput?.addEventListener('input', searchHandler);

  const onKey = (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.closest('[data-media-id]')) {
      event.preventDefault();
      openMedia(event.target.closest('[data-media-id]').dataset.mediaId);
    }
  };
  root.addEventListener('keydown', onKey);

  const refresh = debounce(() => draw(), 450);
  const offMedia = on('media:changed', refresh);
  const offUpload = on('upload:update', refresh);
  const offSecurity = on('security', () => {
    revokeAllPosterUrls();
    draw();
  });

  await draw();

  return () => {
    root.removeEventListener('click', onListClick);
    root.removeEventListener('keydown', onKey);
    offMedia();
    offUpload();
    offSecurity();
  };
}
