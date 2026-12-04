import { on } from '../../bus.js';
import { getSettings, saveSettings, resetSettings, ACCENTS } from '../../services/settings.js';
import {
  getBackends,
  loadBackends,
  addBackend,
  updateBackend,
  removeBackend,
  backendTypeLabel
} from '../../services/backends.js';
import { securityState, lock, exportKeyDocument, syncSessionStorage } from '../../services/security.js';
import { createAdapter } from '../../adapters/index.js';
import { cacheUsage, clearCache } from '../../services/cache.js';
import {
  exportLibraryDocument,
  listMedia,
  rebuildIndexFromCloud,
  deleteMedia
} from '../../services/media.js';
import { getLogs, clearLogs } from '../../services/logs.js';
import {
  openSetupDialog,
  openUnlockDialog,
  openChangePasswordDialog,
  openImportKeyDialog,
  openFingerprintCheck
} from '../../ui/key-dialogs.js';
import {
  confirmDialog,
  openModal,
  pageHead,
  toast
} from '../../ui/components.js';
import { icon } from '../../ui/icons.js';
import { refreshRoute } from '../../ui/router.js';
import {
  dbAll,
  dbClear
} from '../../db.js';
import {
  debounce,
  downloadBlob,
  escapeHtml,
  formatBytes,
  formatDate
} from '../../utils.js';

function switchRow({ id, title, desc, checked, iconName = 'sliders' }) {
  return `
    <div class="field-row">
      <div class="field-row-main">
        <div class="field-row-title">${icon(iconName, 14)}${escapeHtml(title)}</div>
        ${desc ? `<div class="field-row-desc">${escapeHtml(desc)}</div>` : ''}
      </div>
      <div class="field-row-control">
        <label class="switch"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''} /><span class="switch-track"></span></label>
      </div>
    </div>
  `;
}

function rangeRow({ id, title, desc, min, max, step = 1, value, suffix = '', iconName = 'sliders' }) {
  return `
    <div class="field-row">
      <div class="field-row-main">
        <div class="field-row-title">${icon(iconName, 14)}${escapeHtml(title)}</div>
        ${desc ? `<div class="field-row-desc">${escapeHtml(desc)}</div>` : ''}
      </div>
      <div class="field-row-control">
        <div class="range-wrap">
          <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}" />
          <span class="range-val" id="${id}Val">${value}${suffix}</span>
        </div>
      </div>
    </div>
  `;
}

function securityMarkup(state) {
  if (!state.configured) {
    return `
      <div class="key-card">
        <div class="key-icon locked">${icon('shieldOff', 20)}</div>
        <div class="key-main">
          <div class="key-title">尚未创建加密密钥</div>
          <div class="key-sub">创建后可为单个媒体开启 XChaCha20-Poly1305 加密；也支持导入其他设备导出的密钥文件。</div>
        </div>
      </div>
      <div class="btn-row" style="margin-top:12px">
        <button class="btn primary" id="createKey">${icon('key')}创建主密钥</button>
        <button class="btn" id="importKey">${icon('upload')}导入备份密钥</button>
      </div>
    `;
  }

  return `
    <div class="key-card">
      <div class="key-icon ${state.unlocked ? '' : 'locked'}">${icon(state.unlocked ? 'shield' : 'lock', 20)}</div>
      <div class="key-main">
        <div class="key-title">${state.unlocked ? '主密钥已解锁' : '主密钥已锁定'} <span class="badge ${state.unlocked ? 'ok' : 'warn'}">${state.unlocked ? '可用' : '需口令'}</span></div>
        <div class="key-sub">指纹 <span class="fingerprint">${escapeHtml(state.fingerprint || '—')}</span> · ${escapeHtml(state.kdf)} · ${state.iterations.toLocaleString()} 次迭代${state.imported ? ' · 已导入' : ''}</div>
      </div>
    </div>
    <div class="btn-row" style="margin-top:12px">
      ${state.unlocked
        ? `<button class="btn" id="lockKey">${icon('lock')}立即锁定</button>`
        : `<button class="btn primary" id="unlockKey">${icon('unlock')}解锁</button>`}
      <button class="btn" id="changePassword">${icon('key')}修改口令</button>
      <button class="btn" id="exportKey">${icon('download')}导出密钥</button>
      <button class="btn ghost" id="importKey">${icon('upload')}导入密钥</button>
      <button class="btn ghost" id="showFingerprint">${icon('hash')}指纹</button>
    </div>
    <div class="warn-box" style="margin-top:12px">${icon('alert', 16)}<div>密钥丢失后加密素材无法恢复，帧库不设后门。请定期导出密钥文件并离线保存；导出文件等同于媒体解密权限，切勿上传云端。</div></div>
  `;
}

async function loadRecentLogs() {
  const logs = await getLogs({ limit: 5 });
  if (!logs.length) return `<div class="field-desc">暂无日志。</div>`;
  return `<div class="log-list">${logs.map((item) => `
    <div class="log-item">
      <span class="log-time">${formatDate(item.time).slice(11)}</span>
      <span class="log-level ${item.level}">${item.level}</span>
      <span class="log-msg"><span class="log-scope">[${escapeHtml(item.scope)}]</span>${escapeHtml(item.message)}</span>
    </div>
  `).join('')}</div>`;
}

export async function render(root, params = {}) {
  let settings = { ...getSettings() };
  const mediaList = await listMedia();
  const usage = await cacheUsage();
  const blobs = await dbAll('blobs');
  const localUsage = blobs.reduce((sum, record) => sum + (record.size || 0), 0);
  const mediaCountByBackend = new Map();
  for (const media of mediaList) {
    mediaCountByBackend.set(media.backendId, (mediaCountByBackend.get(media.backendId) || 0) + 1);
  }

  root.innerHTML = `
    ${pageHead({
      eyebrow: 'PREFERENCES & SECURITY',
      title: '设置',
      sub: '管理默认切片策略、加密密钥、存储后端与播放缓存。改动即时生效并保存在本机。',
      actions: `<a class="btn ghost" href="#/logs">${icon('logs')}运行日志</a>`
    })}
    <div class="settings-layout">
      <nav class="settings-nav">
        <a href="#appearance" data-scroll="appearance">${icon('sun')}外观</a>
        <a href="#slicing" data-scroll="slicing">${icon('layers')}切片与备份</a>
        <a href="#upload" data-scroll="upload">${icon('cloudUpload')}上传与网络</a>
        <a href="#playback" data-scroll="playback">${icon('playCircle')}播放与缓存</a>
        <a href="#security" data-scroll="security">${icon('shield')}安全与密钥</a>
        <a href="#backends" data-scroll="backends">${icon('server')}存储后端</a>
        <a href="#data" data-scroll="data">${icon('database')}数据管理</a>
        <a href="#diagnostics" data-scroll="diagnostics">${icon('terminal')}诊断</a>
        <a href="#about" data-scroll="about">${icon('info')}关于</a>
      </nav>

      <div class="settings-content">
        <section class="settings-section" id="appearance">
          <div class="section-title">${icon('sun')}外观</div>
          <div class="section-desc">主题与强调色仅影响本机界面，不写入媒体索引。</div>
          <div class="card"><div class="card-body">
            <div class="field-row">
              <div class="field-row-main">
                <div class="field-row-title">${icon('monitor', 14)}界面主题</div>
                <div class="field-row-desc">跟随系统会实时响应操作系统的深浅色偏好。</div>
              </div>
              <div class="field-row-control">
                <div class="theme-options" id="themeOptions">
                  <button class="theme-option ${settings.theme === 'dark' ? 'active' : ''}" data-theme-value="dark">${icon('moon')}深色</button>
                  <button class="theme-option ${settings.theme === 'light' ? 'active' : ''}" data-theme-value="light">${icon('sun')}浅色</button>
                  <button class="theme-option ${settings.theme === 'auto' ? 'active' : ''}" data-theme-value="auto">${icon('monitor')}跟随系统</button>
                </div>
              </div>
            </div>
            <div class="field-row">
              <div class="field-row-main">
                <div class="field-row-title">${icon('sparkles', 14)}强调色</div>
                <div class="field-row-desc">用于品牌、按钮与进度指示。</div>
              </div>
              <div class="field-row-control">
                <div class="theme-options" id="accentOptions">
                  ${Object.entries(ACCENTS).map(([key, accent]) => `
                    <button class="theme-option ${settings.accent === key ? 'active' : ''}" data-accent="${key}">
                      <span style="width:12px;height:12px;border-radius:50%;background:linear-gradient(135deg,${accent.accent},${accent.accent2})"></span>${escapeHtml(accent.name)}
                    </button>
                  `).join('')}
                </div>
              </div>
            </div>
          </div></div>
        </section>

        <section class="settings-section" id="slicing">
          <div class="section-title">${icon('layers')}切片与备份</div>
          <div class="section-desc">新建备份时使用的默认策略；单条媒体仍可在导入页临时覆盖。</div>
          <div class="card"><div class="card-body">
            <div class="field-row">
              <div class="field-row-main">
                <div class="field-row-title">${icon('layers', 14)}默认切片模式</div>
                <div class="field-row-desc">模式 A 兼容性最好；模式 B 适合常见 H.264/H.265 MP4，追求成熟播放体验。</div>
              </div>
              <div class="field-row-control">
                <select class="select" id="defaultMode">
                  <option value="custom" ${settings.defaultMode === 'custom' ? 'selected' : ''}>模式 A · 自定义无损分片</option>
                  <option value="hls" ${settings.defaultMode === 'hls' ? 'selected' : ''}>模式 B · HLS 无损切片</option>
                </select>
              </div>
            </div>
            ${switchRow({
              id: 'defaultEncrypted',
              title: '默认开启加密',
              desc: '仅影响新导入任务；开启后每个分片使用独立 nonce 加密。',
              checked: settings.defaultEncrypted,
              iconName: 'shield'
            })}
            ${rangeRow({
              id: 'segmentSizeMB',
              title: '单片大小上限',
              desc: '分片越小越容易低于上传门槛，但索引条目更多。一刻相册默认建议 ≤ 8MB。',
              min: 1,
              max: 32,
              value: settings.segmentSizeMB,
              suffix: ' MB',
              iconName: 'package'
            })}
            ${rangeRow({
              id: 'hlsDuration',
              title: 'HLS 目标分片时长',
              desc: '仅模式 B 使用；Web 演示版写入 m3u8 索引的 EXTINF。',
              min: 2,
              max: 12,
              value: settings.hlsDuration,
              suffix: ' s',
              iconName: 'clock'
            })}
            ${switchRow({
              id: 'autoUpload',
              title: '切片完成后自动上传',
              desc: '关闭后媒体停留在「待上传」，可在媒体详情手动继续。',
              checked: settings.autoUpload,
              iconName: 'cloudUpload'
            })}
          </div></div>
        </section>

        <section class="settings-section" id="upload">
          <div class="section-title">${icon('cloudUpload')}上传与网络</div>
          <div class="section-desc">上传队列通过统一存储适配器执行，失败分片可断点续传。</div>
          <div class="card"><div class="card-body">
            ${rangeRow({
              id: 'concurrency',
              title: '上传并发数',
              desc: '并发越高越快，但更耗电与流量。移动网络建议 1~2。',
              min: 1,
              max: 4,
              value: settings.concurrency,
              suffix: ' 路',
              iconName: 'gauge'
            })}
            ${switchRow({
              id: 'wifiOnly',
              title: '仅 Wi-Fi 上传',
              desc: '浏览器能识别网络类型时会阻止蜂窝网络上传；无法识别时按允许处理并记录提示。',
              checked: settings.wifiOnly,
              iconName: 'wifi'
            })}
            ${switchRow({
              id: 'simulateLatency',
              title: '模拟后端网络时延',
              desc: '让演示适配器的上传/测试更接近真实网络；关闭后本机后端瞬间完成。',
              checked: settings.simulateLatency,
              iconName: 'zap'
            })}
            <div class="hint-box" style="margin-top:12px">${icon('info', 16)}<div>一期适配器：本机存储（完整可用）与一刻相册（演示）。S3 / WebDAV 为 P2 预留，接入时只需实现统一适配器接口。</div></div>
          </div></div>
        </section>

        <section class="settings-section" id="playback">
          <div class="section-title">${icon('playCircle')}播放与缓存</div>
          <div class="section-desc">缓存只保存加密后的分片，解密后的明文只在内存中存在。</div>
          <div class="card"><div class="card-body">
            ${rangeRow({
              id: 'cacheLimitMB',
              title: '缓存上限',
              desc: '0 表示不缓存。超出上限时按最早写入顺序清理。',
              min: 0,
              max: 1024,
              step: 50,
              value: settings.cacheLimitMB,
              suffix: ' MB',
              iconName: 'hardDrive'
            })}
            <div class="field-row">
              <div class="field-row-main">
                <div class="field-row-title">${icon('database', 14)}当前缓存</div>
                <div class="field-row-desc" id="cacheUsageText">${formatBytes(usage.bytes)} · ${usage.count} 个加密分片</div>
              </div>
              <div class="field-row-control">
                <button class="btn sm" id="clearCacheButton">${icon('trash', 13)}清理缓存</button>
              </div>
            </div>
            ${switchRow({
              id: 'showHints',
              title: '显示能力提示',
              desc: '在 Web 端显示浏览器限制、索引引擎与降级建议。',
              checked: settings.showHints,
              iconName: 'info'
            })}
          </div></div>
        </section>

        <section class="settings-section" id="security">
          <div class="section-title">${icon('shield')}安全与密钥</div>
          <div class="section-desc">主密钥仅保存在本机，绝不随索引或分片上传。跨设备需手动导入密钥文件。</div>
          <div class="card"><div class="card-body" id="securityBody">${securityMarkup(securityState())}</div></div>
          <div class="card" style="margin-top:10px"><div class="card-body">
            ${rangeRow({
              id: 'autoLockMinutes',
              title: '自动锁定',
              desc: '无操作达到设定时长后清除内存中的主密钥。0 表示不自动锁定。',
              min: 0,
              max: 60,
              value: settings.autoLockMinutes,
              suffix: ' 分钟',
              iconName: 'clock'
            })}
            ${switchRow({
              id: 'rememberSession',
              title: '在本标签页记住解锁状态',
              desc: '将主密钥临时写入 sessionStorage，刷新页面无需重新输入口令。安全性低于仅内存保存。',
              checked: settings.rememberSession,
              iconName: 'unlock'
            })}
          </div></div>
        </section>

        <section class="settings-section" id="backends">
          <div class="section-title">${icon('server')}存储后端</div>
          <div class="section-desc">同一客户端可配置多个后端；每条媒体记录自己的 backendType / backendRef。</div>
          <div class="card">
            <div class="card-head">
              <div>
                <div class="card-title">${icon('database')}已配置后端</div>
                <div class="card-sub">本机占用 ${formatBytes(localUsage)} · ${mediaList.length} 条媒体记录</div>
              </div>
              <button class="btn sm soft" id="addBackendButton">${icon('plus', 13)}添加一刻相册</button>
            </div>
            <div class="card-body"><div class="backend-list" id="backendList"></div></div>
          </div>
          <div class="info-box" style="margin-top:10px">${icon('info', 16)}<div>一刻相册适配器为合规演示实现：不逆向登录、不绕过鉴权、不发起真实网络请求；仅供验证多后端架构与上传队列。</div></div>
        </section>

        <section class="settings-section" id="data">
          <div class="section-title">${icon('database')}数据管理</div>
          <div class="section-desc">索引可导出为 JSON；换设备后可从后端清单重建媒体库。</div>
          <div class="card"><div class="card-body">
            <div class="field-row">
              <div class="field-row-main">
                <div class="field-row-title">${icon('download', 14)}导出媒体库索引</div>
                <div class="field-row-desc">导出所有媒体的 manifest，不包含密钥与明文分片。</div>
              </div>
              <div class="field-row-control"><button class="btn sm" id="exportLibrary">导出 JSON</button></div>
            </div>
            <div class="field-row">
              <div class="field-row-main">
                <div class="field-row-title">${icon('refresh', 14)}从存储后端重建索引</div>
                <div class="field-row-desc">扫描后端中的 manifest 文件，恢复缺失的本地媒体记录。</div>
              </div>
              <div class="field-row-control"><button class="btn sm" id="rebuildIndex">开始重建</button></div>
            </div>
            <div class="field-row">
              <div class="field-row-main">
                <div class="field-row-title">${icon('hardDrive', 14)}本机数据占用</div>
                <div class="field-row-desc">${formatBytes(localUsage)} · ${mediaList.length} 条媒体 · ${mediaList.reduce((sum, media) => sum + (media.segmentCount || 0), 0)} 个分片</div>
              </div>
              <div class="field-row-control"><button class="btn sm ghost" id="refreshStorage">刷新</button></div>
            </div>
          </div></div>
          <div class="card danger-zone" style="margin-top:10px">
            <div class="card-head"><div class="card-title">${icon('alert')}危险操作</div></div>
            <div class="card-body">
              <div class="field-row">
                <div class="field-row-main">
                  <div class="field-row-title">清空本机媒体库</div>
                  <div class="field-row-desc">删除所有媒体记录、本机分片与缓存。若使用外部后端，其演示数据也会一并清理。</div>
                </div>
                <div class="field-row-control"><button class="btn sm danger" id="wipeLibrary">清空</button></div>
              </div>
              <div class="field-row">
                <div class="field-row-main">
                  <div class="field-row-title">重置全部设置</div>
                  <div class="field-row-desc">恢复默认主题、切片策略与上传参数，不删除媒体。</div>
                </div>
                <div class="field-row-control"><button class="btn sm" id="resetSettings">重置设置</button></div>
              </div>
            </div>
          </div>
        </section>

        <section class="settings-section" id="diagnostics">
          <div class="section-title">${icon('terminal')}诊断</div>
          <div class="section-desc">日志已脱敏，不记录密钥、口令、nonce 或明文素材。</div>
          <div class="card">
            <div class="card-head">
              <div><div class="card-title">${icon('logs')}最近日志</div></div>
              <div class="btn-row">
                <a class="btn sm ghost" href="#/logs">查看全部</a>
                <button class="btn sm ghost" id="clearLogsButton">清空</button>
              </div>
            </div>
            <div class="card-body" id="recentLogs">${await loadRecentLogs()}</div>
          </div>
        </section>

        <section class="settings-section" id="about">
          <div class="section-title">${icon('info')}关于帧库</div>
          <div class="section-desc">跨端图片视频无损备份管理器 · Web 客户端演示</div>
          <div class="card"><div class="card-body">
            <div class="about-grid">
              <div class="about-item"><b>版本</b><span>0.1.0 · Web Client</span></div>
              <div class="about-item"><b>索引 schema</b><span>1.0（向前兼容）</span></div>
              <div class="about-item"><b>对称加密</b><span>XChaCha20-Poly1305</span></div>
              <div class="about-item"><b>口令派生</b><span>PBKDF2-SHA256 · 210k</span></div>
              <div class="about-item"><b>本地数据库</b><span>IndexedDB</span></div>
              <div class="about-item"><b>切片引擎</b><span>Web Byte-Chunk（无损）</span></div>
            </div>
            <div class="warn-box" style="margin-top:14px">${icon('alert', 16)}<div>
              <strong>Web 端能力边界：</strong>浏览器不做 1~2GB 视频的主力切片与批量后台上传，也不保证 FFmpeg 流拷贝 HLS 封装。
              需要完整 HLS、系统相册写入与后台续传时，请使用桌面端或移动端客户端。Web 端定位为浏览、在线点播、图片预览与轻量处理。
            </div></div>
            <div class="hint-box" style="margin-top:10px">${icon('info', 16)}<div>PBKDF2 是浏览器 Web Crypto 可用的 KDF；桌面/移动端可替换为 Argon2id，索引中的 kdf 字段已显式记录算法，便于向前兼容。</div></div>
          </div></div>
        </section>
      </div>
    </div>
  `;

  /* ---------- 外观 ---------- */
  root.querySelector('#themeOptions')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-theme-value]');
    if (!button) return;
    settings = await saveSettings({ theme: button.dataset.themeValue });
    root.querySelectorAll('[data-theme-value]').forEach((item) => item.classList.toggle('active', item === button));
  });
  root.querySelector('#accentOptions')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-accent]');
    if (!button) return;
    settings = await saveSettings({ accent: button.dataset.accent });
    root.querySelectorAll('[data-accent]').forEach((item) => item.classList.toggle('active', item === button));
  });

  /* ---------- 通用设置控件 ---------- */
  async function patch(patchObject, message = '') {
    settings = await saveSettings(patchObject);
    if (message) toast(message, { type: 'ok' });
    return settings;
  }

  function bindSwitch(id, key, after = null) {
    root.querySelector(`#${id}`)?.addEventListener('change', async (event) => {
      await patch({ [key]: event.target.checked });
      await after?.(event.target.checked);
    });
  }

  function bindRange(id, key, suffix = '', after = null) {
    const input = root.querySelector(`#${id}`);
    const label = root.querySelector(`#${id}Val`);
    if (!input) return;
    input.addEventListener('input', () => {
      if (label) label.textContent = `${input.value}${suffix}`;
    });
    input.addEventListener('change', async () => {
      await patch({ [key]: Number(input.value) });
      await after?.(Number(input.value));
    });
  }

  root.querySelector('#defaultMode')?.addEventListener('change', (event) => patch({ defaultMode: event.target.value }));
  bindSwitch('defaultEncrypted', 'defaultEncrypted');
  bindRange('segmentSizeMB', 'segmentSizeMB', ' MB');
  bindRange('hlsDuration', 'hlsDuration', ' s');
  bindSwitch('autoUpload', 'autoUpload');
  bindRange('concurrency', 'concurrency', ' 路');
  bindSwitch('wifiOnly', 'wifiOnly');
  bindSwitch('simulateLatency', 'simulateLatency');
  bindRange('cacheLimitMB', 'cacheLimitMB', ' MB');
  bindSwitch('showHints', 'showHints');
  bindRange('autoLockMinutes', 'autoLockMinutes', ' 分钟');
  bindSwitch('rememberSession', 'rememberSession', async () => {
    await syncSessionStorage();
    drawSecurity();
  });

  /* ---------- 缓存 ---------- */
  async function drawCacheUsage() {
    const next = await cacheUsage();
    const text = root.querySelector('#cacheUsageText');
    if (text) text.textContent = `${formatBytes(next.bytes)} · ${next.count} 个加密分片`;
  }

  root.querySelector('#clearCacheButton')?.addEventListener('click', async () => {
    const result = await clearCache();
    await drawCacheUsage();
    toast(`已清理 ${formatBytes(result.freed)} 缓存`, { type: 'ok' });
  });

  /* ---------- 安全 ---------- */
  function drawSecurity() {
    const container = root.querySelector('#securityBody');
    if (!container) return;
    container.innerHTML = securityMarkup(securityState());
    bindSecurity();
  }

  function bindSecurity() {
    const container = root.querySelector('#securityBody');
    container.querySelector('#createKey')?.addEventListener('click', async () => {
      const created = await openSetupDialog();
      if (created) drawSecurity();
    });
    container.querySelector('#importKey')?.addEventListener('click', async () => {
      const imported = await openImportKeyDialog();
      if (imported) drawSecurity();
    });
    container.querySelector('#unlockKey')?.addEventListener('click', async () => {
      const unlocked = await openUnlockDialog();
      if (unlocked) drawSecurity();
    });
    container.querySelector('#lockKey')?.addEventListener('click', () => {
      lock();
      drawSecurity();
      toast('主密钥已锁定，内存中的密钥已清除', { type: 'ok' });
    });
    container.querySelector('#changePassword')?.addEventListener('click', async () => {
      const changed = await openChangePasswordDialog();
      if (changed) drawSecurity();
    });
    container.querySelector('#showFingerprint')?.addEventListener('click', () => openFingerprintCheck(securityState()));
    container.querySelector('#exportKey')?.addEventListener('click', async () => {
      const state = securityState();
      if (!state.unlocked) {
        const unlocked = await openUnlockDialog('导出密钥前需要先解锁');
        if (!unlocked) return;
      }
      const ok = await confirmDialog({
        title: '导出备份密钥',
        message: '导出的密钥文件等同于全部加密媒体的解密权限。请保存到离线介质，切勿上传到任何存储后端或聊天工具。',
        confirmText: '我已了解，导出',
        danger: true
      });
      if (!ok) return;
      try {
        const doc = exportKeyDocument();
        downloadBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `zhenku-key-${doc.fingerprint}.json`);
        toast('密钥文件已导出，请离线妥善保存', { type: 'ok' });
      } catch (error) {
        toast(error.message, { type: 'err', title: '导出失败' });
      }
    });
  }
  bindSecurity();

  /* ---------- 存储后端 ---------- */
  async function drawBackends() {
    const list = await loadBackends();
    const container = root.querySelector('#backendList');
    if (!container) return;
    const counts = new Map();
    const allMedia = await listMedia();
    for (const media of allMedia) counts.set(media.backendId, (counts.get(media.backendId) || 0) + 1);

    container.innerHTML = list.map((backend) => `
      <div class="backend-card ${backend.id === settings.defaultBackendId ? 'active' : ''}" data-backend="${backend.id}">
        <div class="backend-logo ${backend.type}">${backend.type === 'yike' ? '一' : backend.type === 'local' ? '本' : escapeHtml(backend.type.slice(0, 1).toUpperCase())}</div>
        <div class="backend-main">
          <div class="backend-name">
            ${escapeHtml(backend.name)}
            ${backend.id === settings.defaultBackendId ? '<span class="badge accent">默认</span>' : ''}
            <span class="badge outline">${escapeHtml(backendTypeLabel(backend.type))}</span>
          </div>
          <div class="backend-meta">
            ${counts.get(backend.id) || 0} 条媒体 · ${backend.type === 'yike' ? (backend.config?.token ? '令牌已配置' : '缺少令牌') : 'IndexedDB 沙盒'} · 最近检测 ${backend.lastCheckAt ? formatDate(backend.lastCheckAt) : '—'}
          </div>
        </div>
        <div class="backend-actions">
          ${backend.id !== settings.defaultBackendId ? `<button class="btn sm ghost" data-action="default">设为默认</button>` : ''}
          <button class="btn sm ghost" data-action="test">测试</button>
          <button class="btn sm ghost" data-action="edit">${icon('edit', 13)}</button>
          ${backend.id !== 'local' ? `<button class="btn sm ghost" data-action="remove">${icon('trash', 13)}</button>` : ''}
        </div>
      </div>
    `).join('');
  }

  root.querySelector('#backendList')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    const card = event.target.closest('[data-backend]');
    if (!button || !card) return;
    const id = card.dataset.backend;
    const backend = getBackends().find((entry) => entry.id === id);
    if (!backend) return;
    const action = button.dataset.action;

    if (action === 'default') {
      settings = await saveSettings({ defaultBackendId: id });
      await drawBackends();
      toast(`默认存储后端已切换为「${backend.name}」`, { type: 'ok' });
      return;
    }

    if (action === 'test') {
      button.disabled = true;
      button.innerHTML = `<span class="spinner" style="width:12px;height:12px"></span>`;
      try {
        const adapter = createAdapter(backend);
        const result = await adapter.testConnection();
        await updateBackend(id, {
          status: result.ok ? 'connected' : 'error',
          lastCheckAt: new Date().toISOString()
        });
        toast(result.message, { type: result.ok ? 'ok' : 'err', title: result.ok ? '连接正常' : '连接失败' });
      } catch (error) {
        toast(error.message, { type: 'err', title: '连接失败' });
      } finally {
        await drawBackends();
      }
      return;
    }

    if (action === 'edit') {
      openBackendModal(backend, async () => {
        await drawBackends();
      });
      return;
    }

    if (action === 'remove') {
      const used = (await listMedia()).some((media) => media.backendId === id);
      const ok = await confirmDialog({
        title: '删除存储后端',
        message: used
          ? '该后端仍有关联媒体记录。删除后端配置不会自动删除云端数据，但这些媒体将无法继续上传或播放。确定删除吗？'
          : '确定删除该存储后端配置吗？',
        confirmText: '删除',
        danger: true
      });
      if (!ok) return;
      if (settings.defaultBackendId === id) {
        settings = await saveSettings({ defaultBackendId: 'local' });
      }
      await removeBackend(id);
      await drawBackends();
      toast('存储后端已删除', { type: 'ok' });
    }
  });

  function openBackendModal(existing = null, onSaved = null) {
    const isEdit = Boolean(existing);
    const backend = existing || { type: 'yike', name: '一刻相册', config: {} };
    openModal({
      title: isEdit ? '编辑存储后端' : '添加一刻相册后端',
      sub: isEdit ? `${backendTypeLabel(backend.type)} · ${backend.id}` : '演示适配器不会发起真实网络请求',
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="bkName">显示名称</label>
          <input class="input" id="bkName" value="${escapeHtml(backend.name)}" placeholder="例如：一刻相册 · 主账号" />
        </div>
        ${backend.type === 'yike' ? `
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkToken">授权令牌</label>
            <input class="input" id="bkToken" type="password" value="${escapeHtml(backend.config?.token || '')}" placeholder="至少 4 个字符（仅保存在本机）" />
            <span class="field-desc">仅用于演示适配器校验；帧库不会绕过任何平台鉴权。</span>
          </div>` : ''}
        <div class="info-box">${icon('info', 16)}<div>统一适配器接口：auth / mkdir / upload / download(Range) / list / delete / stat / getResolvedUrl。后续 S3、WebDAV 可按同一接口接入。</div></div>
        <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
      `,
      actions: [
        { label: '取消' },
        {
          label: isEdit ? '保存' : '添加',
          variant: 'primary',
          icon: 'check',
          onClick: async (_close, backdrop) => {
            const errorBox = backdrop.querySelector('.modal-error');
            const name = backdrop.querySelector('#bkName')?.value.trim();
            const token = backdrop.querySelector('#bkToken')?.value.trim() || '';
            if (!name) {
              errorBox.textContent = '请输入显示名称';
              errorBox.style.display = 'block';
              return false;
            }
            if (backend.type === 'yike' && token.length < 4) {
              errorBox.textContent = '一刻相册授权令牌至少需要 4 个字符';
              errorBox.style.display = 'block';
              return false;
            }
            try {
              if (isEdit) {
                await updateBackend(backend.id, { name, config: { token } });
                toast('存储后端配置已更新', { type: 'ok' });
              } else {
                const created = await addBackend({ type: 'yike', name, config: { token }, status: 'connected' });
                toast(`已添加「${created.name}」`, { type: 'ok' });
              }
              await onSaved?.();
            } catch (error) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
              return false;
            }
          }
        }
      ]
    });
  }

  root.querySelector('#addBackendButton')?.addEventListener('click', () => openBackendModal(null, drawBackends));
  await drawBackends();

  /* ---------- 数据管理 ---------- */
  root.querySelector('#exportLibrary')?.addEventListener('click', async () => {
    try {
      const doc = await exportLibraryDocument();
      downloadBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `zhenku-library-${Date.now()}.json`);
      toast(`已导出 ${doc.media.length} 条索引`, { type: 'ok' });
    } catch (error) {
      toast(error.message, { type: 'err', title: '导出失败' });
    }
  });

  root.querySelector('#rebuildIndex')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" style="width:12px;height:12px"></span>重建中…`;
    try {
      const result = await rebuildIndexFromCloud();
      toast(`扫描 ${result.scanned} 个索引，新增 ${result.created} 条，已存在 ${result.skipped} 条`, { type: 'ok', title: '索引重建完成' });
      await drawBackends();
    } catch (error) {
      toast(error.message, { type: 'err', title: '重建失败' });
    } finally {
      button.disabled = false;
      button.textContent = '开始重建';
    }
  });

  root.querySelector('#refreshStorage')?.addEventListener('click', () => refreshRoute());

  root.querySelector('#wipeLibrary')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空本机媒体库',
      message: '将删除全部媒体记录、本机分片、索引与播放缓存，且无法恢复。加密素材若已导出密钥，云端密文仍可另行恢复，但本操作不会保留任何本地副本。',
      confirmText: '确认清空',
      danger: true
    });
    if (!ok) return;
    const all = await listMedia();
    for (const media of all) {
      await deleteMedia(media.id).catch(() => {});
    }
    await clearCache();
    await dbClear('blobs');
    toast(`已清空 ${all.length} 条媒体与本地数据`, { type: 'ok' });
    setTimeout(() => refreshRoute(), 500);
  });

  root.querySelector('#resetSettings')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '重置全部设置',
      message: '主题、切片策略、上传参数、缓存上限等将恢复默认值；媒体与密钥不会被删除。',
      confirmText: '重置设置',
      danger: true
    });
    if (!ok) return;
    await resetSettings();
    toast('设置已恢复默认值', { type: 'ok' });
    refreshRoute();
  });

  root.querySelector('#clearLogsButton')?.addEventListener('click', async () => {
    await clearLogs();
    const container = root.querySelector('#recentLogs');
    if (container) container.innerHTML = `<div class="field-desc">暂无日志。</div>`;
    toast('运行日志已清空', { type: 'ok' });
  });

  /* ---------- 锚点 / 订阅 ---------- */
  root.querySelectorAll('[data-scroll]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      root.querySelector(`#${link.dataset.scroll}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  if (params.section) {
    setTimeout(() => root.querySelector(`#${params.section}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
  }

  const drawSecurityDebounced = debounce(drawSecurity, 200);
  const offSecurity = on('security', drawSecurityDebounced);
  const offBackends = on('backends', () => drawBackends().catch(() => {}));
  const offSettings = on('settings', (next) => {
    settings = next;
  });

  return () => {
    offSecurity();
    offBackends();
    offSettings();
  };
}
