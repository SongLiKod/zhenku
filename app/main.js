import { on } from './bus.js';
import { loadSettings, getSettings, saveSettings, applyAppearance } from './services/settings.js';
import { loadBackends, getBackends } from './services/backends.js';
import {
  initSecurity,
  securityState,
  lock,
  syncSessionStorage
} from './services/security.js';
import {
  listMedia,
  mediaStats,
  normalizeInterruptedUploads,
  revokeAllPosterUrls
} from './services/media.js';
import { initImportQueue } from './services/import-queue.js';
import { log } from './services/logs.js';
import { parseRoute, navigate, refreshRoute } from './ui/router.js';
import { icon, BRAND_MARK } from './ui/icons.js';
import { toast } from './ui/components.js';
import { openUnlockDialog } from './ui/key-dialogs.js';
import { APP_VERSION, loadVersionInfo } from './version.js';
import { formatBytes, debounce, escapeHtml } from './utils.js';

import * as libraryPage from './ui/pages/library.js';
import * as importPage from './ui/pages/import.js';
import * as mediaPage from './ui/pages/media.js';
import * as playerPage from './ui/pages/player.js';
import * as settingsPage from './ui/pages/settings.js';
import * as logsPage from './ui/pages/logs.js';

const PAGES = {
  library: libraryPage,
  import: importPage,
  media: mediaPage,
  play: playerPage,
  settings: settingsPage,
  logs: logsPage
};

const TITLES = {
  library: '媒体库',
  import: '导入与备份',
  media: '媒体详情',
  play: '在线播放',
  settings: '设置',
  logs: '运行日志'
};

const app = document.getElementById('app');
const view = () => document.getElementById('view');
let cleanup = null;
let currentRouteName = 'library';
let lockTimer = 0;
let lastActivityAt = Date.now();
let booting = true;

function shell() {
  const security = securityState();
  app.innerHTML = `
    <aside class="sidebar">
      <a class="brand" href="#/library" aria-label="帧库首页">
        <span class="brand-mark">${BRAND_MARK}</span>
        <span>
          <span class="brand-name">帧库</span>
          <span class="brand-sub">ZHENKU · LOSSLESS</span>
        </span>
      </a>
      <nav class="side-nav" aria-label="主导航">
        <a class="nav-item" data-route="library" href="#/library">${icon('library')}媒体库<span class="nav-badge" id="pendingBadge" hidden>0</span></a>
        <a class="nav-item" data-route="import" href="#/import">${icon('cloudUpload')}导入与备份</a>
        <a class="nav-item" data-route="settings" href="#/settings">${icon('settings')}设置</a>
        <a class="nav-item" data-route="logs" href="#/logs">${icon('logs')}运行日志</a>
      </nav>
      <div class="side-foot">
        <div class="storage-mini" title="本机媒体占用">
          <div class="storage-mini-head"><span>本机媒体占用</span><span id="storageCount">0 项</span></div>
          <div class="storage-mini-value" id="storageValue">0 B</div>
          <div class="storage-mini-bar"><i id="storageBar" style="width:0%"></i></div>
        </div>
        <div class="security-mini" id="sideSecurity" role="button" tabindex="0">
          <span class="sm-icon" id="sideSecurityIcon">${icon(security.unlocked ? 'shield' : 'lock', 16)}</span>
          <span>
            <span class="sm-title" id="sideSecurityTitle">${security.unlocked ? '主密钥已解锁' : security.configured ? '主密钥已锁定' : '未启用加密'}</span>
            <span class="sm-sub" id="sideSecuritySub">${security.fingerprint ? `指纹 ${security.fingerprint}` : '密钥仅保存在本机'}</span>
          </span>
        </div>
        <div class="side-version">帧库 v${APP_VERSION} · schema 1.0</div>
      </div>
    </aside>
    <div class="main">
      <header class="topbar">
        <div class="topbar-left">
          <div class="topbar-mobile-brand">
            <span class="brand-mark">${BRAND_MARK}</span>
            <span>帧库</span>
          </div>
          <div class="topbar-title"><span class="dot"></span><span id="topbarTitle">媒体库</span></div>
        </div>
        <div class="topbar-right">
          <div class="status-pill" id="storagePill" title="当前默认存储后端">
            <span class="dot"></span><span id="storagePillText">本机存储</span>
          </div>
          <button class="icon-btn" id="securityButton" title="锁定 / 解锁主密钥" aria-label="锁定或解锁主密钥">
            ${icon(security.unlocked ? 'unlock' : 'lock', 18)}
          </button>
          <button class="icon-btn" id="themeButton" title="切换深浅色" aria-label="切换主题">
            ${icon(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun', 18)}
          </button>
        </div>
      </header>
      <main class="view" id="view"></main>
    </div>
    <nav class="bottom-nav" aria-label="移动端导航">
      <a class="bottom-item" data-route="library" href="#/library">${icon('library')}<span>媒体库</span></a>
      <a class="bottom-item" data-route="import" href="#/import">${icon('cloudUpload')}<span>导入</span></a>
      <a class="bottom-item" data-route="settings" href="#/settings">${icon('settings')}<span>设置</span></a>
    </nav>
  `;

  document.getElementById('securityButton')?.addEventListener('click', handleSecurityButton);
  document.getElementById('themeButton')?.addEventListener('click', toggleTheme);
  document.getElementById('sideSecurity')?.addEventListener('click', handleSecurityButton);
  document.getElementById('sideSecurity')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handleSecurityButton();
    }
  });
  updateSecurityUI();
}

async function handleSecurityButton() {
  const state = securityState();
  if (state.unlocked) {
    lock();
    toast('主密钥已锁定，内存中的密钥已清除', { type: 'ok' });
    return;
  }
  if (state.configured) {
    await openUnlockDialog();
    return;
  }
  toast('尚未创建加密密钥，正在前往安全设置', { type: 'warn' });
  navigate('/settings?section=security');
}

async function toggleTheme() {
  const resolved = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  await saveSettings({ theme: resolved === 'light' ? 'dark' : 'light' });
  const themeButton = document.getElementById('themeButton');
  if (themeButton) {
    themeButton.innerHTML = icon(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun', 18);
  }
}

function updateSecurityUI() {
  const state = securityState();
  const button = document.getElementById('securityButton');
  if (button) {
    button.innerHTML = icon(state.unlocked ? 'unlock' : 'lock', 18);
    button.classList.toggle('locked', !state.unlocked && state.configured);
    button.title = state.unlocked
      ? '主密钥已解锁，点击锁定'
      : state.configured
        ? '主密钥已锁定，点击解锁'
        : '尚未启用加密，点击前往设置';
  }
  const iconEl = document.getElementById('sideSecurityIcon');
  const title = document.getElementById('sideSecurityTitle');
  const sub = document.getElementById('sideSecuritySub');
  if (iconEl) iconEl.innerHTML = icon(state.unlocked ? 'shield' : 'lock', 16);
  if (title) title.textContent = state.unlocked ? '主密钥已解锁' : state.configured ? '主密钥已锁定' : '未启用加密';
  if (sub) sub.textContent = state.fingerprint ? `指纹 ${state.fingerprint}` : '密钥仅保存在本机';
  armAutoLock();
}

const refreshSidebar = debounce(async () => {
  try {
    const all = await listMedia();
    const stats = mediaStats(all);
    const settings = getSettings();
    const backend = getBackends().find((entry) => entry.id === settings.defaultBackendId) || getBackends()[0];
    const storageValue = document.getElementById('storageValue');
    const storageCount = document.getElementById('storageCount');
    const storageBar = document.getElementById('storageBar');
    const storagePillText = document.getElementById('storagePillText');
    const pendingBadge = document.getElementById('pendingBadge');
    let quota = 2 * 1024 * 1024 * 1024;
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (estimate?.quota) quota = estimate.quota;
    } catch {
      /* 浏览器不支持配额查询时退回 2GB 可视化基准 */
    }
    if (storageValue) storageValue.textContent = formatBytes(stats.sizeBytes);
    if (storageCount) storageCount.textContent = `${stats.count} 项`;
    if (storageBar) storageBar.style.width = `${Math.min(100, (stats.sizeBytes / quota) * 100).toFixed(1)}%`;
    if (storagePillText) storagePillText.textContent = `${backend?.name || '本机存储'}${stats.pending ? ` · ${stats.pending} 待传` : ''}`;
    if (pendingBadge) {
      pendingBadge.hidden = stats.pending === 0;
      pendingBadge.textContent = stats.pending;
    }
  } catch (error) {
    console.warn('侧栏统计刷新失败', error);
  }
}, 300);

function updateNav(name) {
  const activeName = name === 'media' || name === 'play' ? 'library' : name;
  document.querySelectorAll('[data-route]').forEach((item) => {
    item.classList.toggle('active', item.dataset.route === activeName);
  });
  const title = document.getElementById('topbarTitle');
  if (title) title.textContent = TITLES[name] || '帧库';
}

function renderError(error) {
  const container = view();
  if (!container) return;
  container.innerHTML = `
    <div class="card" style="margin-top:20px">
      <div class="card-body">
        <div class="empty">
          <div class="empty-icon">${icon('alert', 28)}</div>
          <div class="empty-title">页面加载失败</div>
          <div class="empty-desc">${escapeHtml(error?.message || error)}</div>
          <div class="btn-row">
            <button class="btn primary" id="reloadPage">${icon('refresh')}重新载入</button>
            <a class="btn" href="#/library">${icon('library')}返回媒体库</a>
          </div>
        </div>
      </div>
    </div>
  `;
  container.querySelector('#reloadPage')?.addEventListener('click', () => refreshRoute());
  console.error(error);
}

async function renderRoute({ scroll = true } = {}) {
  const route = parseRoute();
  const name = PAGES[route.name] ? route.name : 'library';
  currentRouteName = name;
  updateNav(name);

  if (cleanup) {
    try {
      cleanup();
    } catch (error) {
      console.warn('页面清理失败', error);
    }
    cleanup = null;
  }

  const container = view();
  if (!container) return;
  container.innerHTML = `<div class="card"><div class="card-body" style="display:flex;align-items:center;gap:12px"><div class="spinner"></div><div class="field-desc">正在载入${TITLES[name] || '页面'}…</div></div></div>`;

  try {
    const result = await PAGES[name].render(container, route.params);
    cleanup = typeof result === 'function' ? result : null;
  } catch (error) {
    renderError(error);
  }

  refreshSidebar();
  updateSecurityUI();
  if (scroll) window.scrollTo({ top: 0, behavior: 'auto' });
}

function noteActivity() {
  lastActivityAt = Date.now();
  armAutoLock();
}

function armAutoLock() {
  clearTimeout(lockTimer);
  const state = securityState();
  const minutes = Number(getSettings().autoLockMinutes) || 0;
  if (!state.unlocked || minutes <= 0) return;
  lockTimer = window.setTimeout(() => {
    if (securityState().unlocked) {
      lock();
      toast(`已 ${minutes} 分钟无操作，主密钥自动锁定`, { type: 'warn', title: '已自动锁定' });
    }
  }, minutes * 60 * 1000);
}

function bindGlobalEvents() {
  window.addEventListener('hashchange', () => renderRoute({ scroll: true }));
  window.addEventListener('zhenku:refresh-route', () => renderRoute({ scroll: false }));

  document.addEventListener('pointerdown', noteActivity, { passive: true });
  document.addEventListener('keydown', noteActivity);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // 页面隐藏后 setTimeout 可能被浏览器节流；可见时还会按最后活动时间补充判断。
      armAutoLock();
      return;
    }
    const minutes = Number(getSettings().autoLockMinutes) || 0;
    if (securityState().unlocked && minutes > 0 && Date.now() - lastActivityAt >= minutes * 60 * 1000) {
      lock();
      toast(`页面在后台超过 ${minutes} 分钟，主密钥已自动锁定`, { type: 'warn', title: '已自动锁定' });
      return;
    }
    noteActivity();
  });

  on('security', () => {
    const state = securityState();
    if (state.unlocked) lastActivityAt = Date.now();
    // 锁定或切换密钥后立即回收已解密的缩略图 Blob URL，避免明文缓存残留。
    revokeAllPosterUrls();
    updateSecurityUI();
  });
  on('settings', () => {
    armAutoLock();
    refreshSidebar();
    const themeButton = document.getElementById('themeButton');
    if (themeButton) themeButton.innerHTML = icon(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun', 18);
  });
  on('media:changed', () => refreshSidebar());
  on('media:deleted', () => refreshSidebar());
  on('upload:update', () => refreshSidebar());
  on('upload:done', (media) => {
    refreshSidebar();
    if (!booting && currentRouteName !== 'import') {
      toast(`「${media.fileName}」已上传完成`, { type: 'ok' });
    }
  });
  on('upload:error', ({ mediaId, error }) => {
    refreshSidebar();
    if (!booting && currentRouteName !== 'import') {
      toast(error || '上传失败，可在媒体详情重试', { type: 'err', title: '上传失败' });
    }
  });
  on('import:finished', ({ success, failed }) => {
    refreshSidebar();
    if (!booting && currentRouteName !== 'import') {
      toast(`成功 ${success} 项${failed ? `，失败 ${failed} 项` : ''}`, { type: failed ? 'warn' : 'ok', title: '导入队列已结束' });
    }
  });
}

async function boot() {
  try {
    await loadVersionInfo();
    await loadSettings();
    await loadBackends();
    await initSecurity();
    await syncSessionStorage();
    initImportQueue();
    await normalizeInterruptedUploads();
    applyAppearance();
    shell();
    bindGlobalEvents();

    if (!location.hash) history.replaceState(null, '', '#/library');
    await renderRoute({ scroll: true });
    armAutoLock();

    const { resumePendingUploads: resume } = await import('./services/upload.js');
    const resumed = await resume();
    booting = false;
    if (resumed) {
      toast(`已恢复 ${resumed} 个待上传任务`, { type: 'info', title: '上传队列' });
    }
    await log('info', 'app', '帧库 Web 客户端已启动');
  } catch (error) {
    console.error(error);
    app.innerHTML = `
      <div style="padding:40px;font-family:system-ui">
        <h1 style="font-size:20px">帧库启动失败</h1>
        <p style="color:#8b95ad">${escapeHtml(error?.message || error)}</p>
        <button onclick="location.reload()" style="padding:8px 14px;margin-top:10px">重新载入</button>
      </div>
    `;
  }
}

// 路由切换时由页面内部触发的刷新保持滚动位置
boot();
