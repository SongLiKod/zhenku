import { on } from '../../bus.js';
import { getSettings, saveSettings, resetSettings, ACCENTS } from '../../services/settings.js';
import {
  getBackends,
  loadBackends,
  addBackend,
  updateBackend,
  removeBackend,
  backendTypeLabel,
  backendIdsOf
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
import { getDesktopInfo, isDesktop, pickFfmpegPath, ffmpegExecute } from '../../desktop.js';
import { APP_VERSION, APP_BUILD } from '../../version.js';
import {
  openSetupDialog,
  openUnlockDialog,
  openChangePasswordDialog,
  openImportKeyDialog,
  openExportKeyDialog,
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
  dbClear,
  dbUsage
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
        <div class="key-sub">指纹 <span class="fingerprint">${escapeHtml(state.fingerprint || '—')}</span> · ${state.mode === 'derived' ? '固定密码模式' : '随机密钥模式'} · ${escapeHtml(state.kdf)} · ${state.iterations.toLocaleString()} 次迭代${state.imported ? ' · 已导入' : ''}</div>
      </div>
    </div>
    <div class="btn-row" style="margin-top:12px">
      ${state.unlocked
        ? `<button class="btn" id="lockKey">${icon('lock')}立即锁定</button>`
        : `<button class="btn primary" id="unlockKey">${icon('unlock')}解锁</button>`}
      <button class="btn" id="changePassword">${icon('key')}修改密钥</button>
      <button class="btn" id="exportKey">${icon('download')}导出密钥</button>
      <button class="btn ghost" id="importKey">${icon('upload')}导入密钥</button>
      <button class="btn ghost" id="showFingerprint">${icon('hash')}指纹</button>
    </div>
    ${state.mode === 'derived'
      ? `<div class="info-box" style="margin-top:12px">${icon('info', 16)}<div><strong>固定密码模式：</strong>换设备只要输入相同口令即可解密，但安全性取决于口令强度。可以在“修改密钥”里切换到随机密钥（主密钥保持不变），或更换固定密码（会更换主密钥，旧素材需要重新导入旧密钥）。</div></div>`
      : `<div class="warn-box" style="margin-top:12px">${icon('alert', 16)}<div>密钥丢失后加密素材无法恢复，帧库不设后门。请定期导出密钥文件并离线保存；导出文件等同于媒体解密权限，切勿上传云端。</div></div>`}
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
  const localUsage = await dbUsage('blobs');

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
              id: 'segmentSizeMinMB',
              title: '分片大小下限',
              desc: '每个分片的大小会在此范围随机；下限不能高于上限（1–200 MB）。',
              min: 1,
              max: 200,
              value: settings.segmentSizeMinMB,
              suffix: ' MB',
              iconName: 'package'
            })}
            ${rangeRow({
              id: 'segmentSizeMaxMB',
              title: '分片大小上限',
              desc: '随机分片的上限（最高 200 MB）；最后一个分片可能更小。一刻相册建议 ≤ 8 MB。',
              min: 1,
              max: 200,
              value: settings.segmentSizeMaxMB,
              suffix: ' MB',
              iconName: 'package'
            })}
            ${rangeRow({
              id: 'hlsDurationMin',
              title: 'HLS 分片时长下限',
              desc: '仅模式 B；每个分片的目标时长在此范围随机（1 秒 – 30 分钟）。',
              min: 1,
              max: 1800,
              value: settings.hlsDurationMin,
              suffix: ' s',
              iconName: 'clock'
            })}
            ${rangeRow({
              id: 'hlsDurationMax',
              title: 'HLS 分片时长上限',
              desc: '仅模式 B；最高 1800 秒（30 分钟），实际时长会因字节边界略有偏差。',
              min: 1,
              max: 1800,
              value: settings.hlsDurationMax,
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
              desc: '并发越高越快，但更耗电与流量（1–32 路）。移动网络建议 1~2。',
              min: 1,
              max: 32,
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
            <div class="hint-box" style="margin-top:12px">${icon('info', 16)}<div>已支持：本机存储、真实 WebDAV、一刻相册 Cookie 模式（实验性）。S3 / OSS 仍为 P2 预留，接入时只需实现统一适配器接口。</div></div>
          </div></div>
        </section>

        <section class="settings-section" id="playback">
          <div class="section-title">${icon('playCircle')}播放与缓存</div>
          <div class="section-desc">缓存只保存加密后的分片，解密后的明文只在内存中存在。</div>
          <div class="card"><div class="card-body">
            ${rangeRow({
              id: 'cacheLimitMB',
              title: '缓存上限',
              desc: '0 表示不缓存；最大 10240 MB（10 GB）。超出上限时按最早写入顺序清理。',
              min: 0,
              max: 10240,
              step: 10,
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
              <div class="btn-row">
                <button class="btn sm soft" id="addBackendButton">${icon('plus', 13)}添加一刻相册</button>
                <button class="btn sm" id="addWebdavButton">${icon('plus', 13)}添加 WebDAV</button>
              </div>
            </div>
            <div class="card-body"><div class="backend-list" id="backendList"></div></div>
          </div>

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
              <div class="field-row">
                <div class="field-row-main">
                  <div class="field-row-title">彻底重置本机数据</div>
                  <div class="field-row-desc">删除媒体、分片、缓存、日志、存储后端配置与主密钥记录，等同于恢复出厂状态。加密素材删除密钥后将无法恢复。</div>
                </div>
                <div class="field-row-control"><button class="btn sm danger" id="resetEverything">彻底重置</button></div>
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
          <div class="section-desc">跨端图片视频无损备份管理器 · Web / Windows / Android</div>
          <div class="card"><div class="card-body">
            <div class="about-grid">
              <div class="about-item"><b>版本</b><span>${APP_VERSION} · ${isDesktop() ? '原生客户端' : 'Web Client'} · ${APP_BUILD}</span></div>
              <div class="about-item"><b>索引 schema</b><span>1.0（向前兼容）</span></div>
              <div class="about-item"><b>对称加密</b><span>XChaCha20-Poly1305</span></div>
              <div class="about-item"><b>口令派生</b><span>PBKDF2-SHA256 · 210k</span></div>
              <div class="about-item"><b>本地数据库</b><span>IndexedDB</span></div>
              <div class="about-item"><b>切片引擎</b><span>Web Byte-Chunk（无损）</span></div>
              <div class="about-item"><b>运行环境</b><span id="desktopRuntime">Web 浏览器</span></div>
              <div class="about-item"><b>FFmpeg</b><span id="desktopFfmpeg">仅桌面端检测</span></div>
            </div>
            <div class="btn-row" id="desktopActions" style="margin-top:12px" hidden>
              <button class="btn sm" id="pickFfmpeg">${icon('folder', 13)}选择本机 FFmpeg</button>
              <button class="btn sm" id="testFfmpeg">${icon('play', 13)}测试 FFmpeg</button>
              <button class="btn sm ghost" id="refreshDesktop">${icon('refresh', 13)}重新检测</button>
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
    // 拖动过程中也落盘（防抖），避免用户改完立即刷新导致丢失。
    const saveDebounced = debounce(async () => {
      const value = Number(input.value);
      await patch({ [key]: value });
      await after?.(value);
    }, 250);
    input.addEventListener('input', () => {
      if (label) label.textContent = `${input.value}${suffix}`;
      saveDebounced();
    });
    input.addEventListener('change', async () => {
      const value = Number(input.value);
      await patch({ [key]: value });
      await after?.(value);
    });
  }

  root.querySelector('#defaultMode')?.addEventListener('change', (event) => patch({ defaultMode: event.target.value }));
  bindSwitch('defaultEncrypted', 'defaultEncrypted');
  bindRange('segmentSizeMinMB', 'segmentSizeMinMB', ' MB', async (value) => {
    if (value > (settings.segmentSizeMaxMB || value)) {
      settings = await saveSettings({ segmentSizeMaxMB: value });
      const maxInput = root.querySelector('#segmentSizeMaxMB');
      if (maxInput) maxInput.value = String(value);
      const maxLabel = root.querySelector('#segmentSizeMaxMBVal');
      if (maxLabel) maxLabel.textContent = `${value} MB`;
    }
  });
  bindRange('segmentSizeMaxMB', 'segmentSizeMaxMB', ' MB', async (value) => {
    if (value < (settings.segmentSizeMinMB || value)) {
      settings = await saveSettings({ segmentSizeMinMB: value });
      const minInput = root.querySelector('#segmentSizeMinMB');
      if (minInput) minInput.value = String(value);
      const minLabel = root.querySelector('#segmentSizeMinMBVal');
      if (minLabel) minLabel.textContent = `${value} MB`;
    }
  });
  bindRange('hlsDurationMin', 'hlsDurationMin', ' s', async (value) => {
    if (value > (settings.hlsDurationMax || value)) {
      settings = await saveSettings({ hlsDurationMax: value });
      const maxInput = root.querySelector('#hlsDurationMax');
      if (maxInput) maxInput.value = String(value);
      const maxLabel = root.querySelector('#hlsDurationMaxVal');
      if (maxLabel) maxLabel.textContent = `${value} s`;
    }
  });
  bindRange('hlsDurationMax', 'hlsDurationMax', ' s', async (value) => {
    if (value < (settings.hlsDurationMin || value)) {
      settings = await saveSettings({ hlsDurationMin: value });
      const minInput = root.querySelector('#hlsDurationMin');
      if (minInput) minInput.value = String(value);
      const minLabel = root.querySelector('#hlsDurationMinVal');
      if (minLabel) minLabel.textContent = `${value} s`;
    }
  });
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
      const choice = await openExportKeyDialog();
      if (!choice) return;
      try {
        const doc = await exportKeyDocument(choice.password);
        downloadBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `zhenku-key-${doc.fingerprint}.json`);
        toast(choice.password ? '密钥文件已加密导出，请离线妥善保存' : '密钥文件已导出（未加密），请离线妥善保存', {
          type: choice.password ? 'ok' : 'warn'
        });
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
    const usage = new Map();
    const allMedia = await listMedia();
    for (const media of allMedia) {
      for (const backendId of backendIdsOf(media)) {
        const entry = usage.get(backendId) || { count: 0, sizeBytes: 0, encrypted: 0 };
        entry.count++;
        entry.sizeBytes += Number(media.sizeBytes) || 0;
        if (media.encrypted) entry.encrypted++;
        usage.set(backendId, entry);
      }
    }

    container.innerHTML = list.map((backend) => {
      const used = usage.get(backend.id) || { count: 0, sizeBytes: 0, encrypted: 0 };
      return `
      <div class="backend-card ${backend.id === settings.defaultBackendId ? 'active' : ''}" data-backend="${backend.id}">
        <div class="backend-logo ${backend.type}">${backend.type === 'yike' ? '一' : backend.type === 'local' ? '本' : backend.type === 'webdav' ? 'W' : escapeHtml(backend.type.slice(0, 1).toUpperCase())}</div>
        <div class="backend-main">
          <div class="backend-name">
            ${escapeHtml(backend.name)}
            ${backend.id === settings.defaultBackendId ? '<span class="badge accent">默认</span>' : ''}
            <span class="badge outline">${escapeHtml(backendTypeLabel(backend.type))}</span>
            ${backend.config?.__decryptFailed ? '<span class="badge warn">凭据需重填</span>' : ''}
          </div>
          <div class="backend-meta">
            ${used.count} 条媒体 · ${formatBytes(used.sizeBytes)}${used.encrypted ? ` · ${used.encrypted} 条加密` : ''} · ${backend.type === 'yike'
              ? (backend.config?.mode === 'cookie'
                ? 'Cookie 真实模式（实验性）'
                : backend.config?.token ? '演示令牌已填' : '未填演示令牌')
              : backend.type === 'webdav'
                ? escapeHtml(backend.config?.url || '未配置地址')
                : 'IndexedDB 沙盒'} · 最近检测 ${backend.lastCheckAt ? formatDate(backend.lastCheckAt) : '—'}
          </div>
        </div>
        <div class="backend-actions">
          ${backend.id !== settings.defaultBackendId ? `<button class="btn sm ghost" data-action="default">设为默认</button>` : ''}
          <button class="btn sm ghost" data-action="test">测试</button>
          <button class="btn sm ghost" data-action="edit">${icon('edit', 13)}</button>
          ${backend.id !== 'local' ? `<button class="btn sm ghost" data-action="remove">${icon('trash', 13)}</button>` : ''}
        </div>
      </div>
    `;
    }).join('');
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
      settings = await saveSettings({ defaultBackendId: id, defaultBackendIds: [id] });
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
      const defaultIds = (Array.isArray(settings.defaultBackendIds)
        ? settings.defaultBackendIds
        : [settings.defaultBackendId]).filter((entry) => entry && entry !== id);
      if (!defaultIds.length) defaultIds.push('local');
      if (settings.defaultBackendId === id || defaultIds.length !== (settings.defaultBackendIds || []).length) {
        settings = await saveSettings({
          defaultBackendIds: defaultIds,
          defaultBackendId: defaultIds[0]
        });
      }
      await removeBackend(id);
      await drawBackends();
      toast('存储后端已删除', { type: 'ok' });
    }
  });

  function openBackendModal(existing = null, onSaved = null, newType = 'yike') {
    const isEdit = Boolean(existing);
    const backend = existing || {
      type: newType,
      name: newType === 'webdav' ? 'WebDAV' : '一刻相册',
      config: {}
    };
    const isWebdav = backend.type === 'webdav';
    openModal({
      title: isEdit ? '编辑存储后端' : isWebdav ? '添加 WebDAV 后端' : '添加一刻相册后端',
      sub: isEdit
        ? `${backendTypeLabel(backend.type)} · ${backend.id}`
        : isWebdav
          ? '填写真实 WebDAV 地址与账号，保存后即可测试并上传文件'
          : '演示适配器不会发起真实网络请求',
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="bkName">显示名称</label>
          <input class="input" id="bkName" value="${escapeHtml(backend.name)}" placeholder="${isWebdav ? '例如：NAS · 帧库' : '例如：一刻相册 · 主账号'}" />
        </div>
        ${isWebdav ? `
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkUrl">WebDAV 地址（含目录）</label>
            <input class="input" id="bkUrl" value="${escapeHtml(backend.config?.url || '')}" placeholder="https://nas.example.com/remote.php/dav/files/user/zhenku" />
            <span class="field-desc">必须是完整的 WebDAV 目录地址；首次上传会自动创建子目录。</span>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkUsername">用户名</label>
            <input class="input" id="bkUsername" value="${escapeHtml(backend.config?.username || '')}" autocomplete="username" placeholder="WebDAV 用户名" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkPassword">密码 / 应用专用密码</label>
            <input class="input" id="bkPassword" type="password" value="${escapeHtml(backend.config?.password || '')}" autocomplete="current-password" placeholder="WebDAV 密码" />
            <span class="field-desc">凭据仅保存在本机 IndexedDB；桌面端通过 Rust 原生网络层访问，可绕过浏览器 CORS。</span>
          </div>
          <div class="info-box">${icon('info', 16)}<div>需要服务端允许 WebDAV 方法：PROPFIND / MKCOL / PUT / GET / HEAD / DELETE。适用于 Nextcloud、群晖、坚果云等标准 WebDAV 服务。</div></div>
        ` : `
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkYikeMode">连接模式</label>
            <select class="select" id="bkYikeMode">
              <option value="demo" ${backend.config?.mode !== 'cookie' ? 'selected' : ''}>演示模式（不会访问真实服务）</option>
              <option value="cookie" ${backend.config?.mode === 'cookie' ? 'selected' : ''}>Cookie 真实模式（非官方、实验性）</option>
            </select>
          </div>
          <div id="bkYikeDemoFields" ${backend.config?.mode === 'cookie' ? 'hidden' : ''}>
            <div class="warn-box" style="margin-bottom:12px">${icon('key', 16)}<div>
              演示模式不会访问真实一刻相册。任意填写至少 4 个字符即可（如 <code>demo-token</code>），仅用于走通上传队列与多后端架构。
            </div></div>
            <div class="field" style="margin-bottom:12px">
              <label class="field-label" for="bkToken">演示令牌（占位，非真实授权）</label>
              <div style="display:flex;gap:8px">
                <input class="input" id="bkToken" type="password" value="${escapeHtml(backend.config?.token || '')}" placeholder="至少 4 个字符，例如 demo-token" />
                <button class="btn sm" type="button" id="bkDemoToken" style="flex:0 0 auto">生成占位令牌</button>
              </div>
              <span class="field-desc">仅保存在本机，用于走通演示适配器校验。</span>
            </div>
          </div>
          <div id="bkYikeCookieFields" ${backend.config?.mode === 'cookie' ? '' : 'hidden'}>
            <div class="warn-box" style="margin-bottom:12px">${icon('alert', 16)}<div>
              <strong>非官方实验功能：</strong>Cookie 模式通过你自己登录一刻相册网页后的 Cookie 调用其内部接口，不是官方 API，可能随时失效，也可能违反平台服务条款并导致账号风控。请自行评估风险，不要使用主账号，不要分享 Cookie。
              桌面端走原生网络；Web / 手机浏览器需配置同源 API 代理。Cookie 与 bdstoken 只保存在本机。
            </div></div>
            <div class="field" style="margin-bottom:12px">
              <label class="field-label" for="bkCookie">Cookie</label>
              <textarea class="input" id="bkCookie" rows="3" placeholder="粘贴 photo.baidu.com 已登录状态下的 Cookie，例如 BDUSS=...; STOKEN=...; BAIDUID=...">${escapeHtml(backend.config?.cookie || '')}</textarea>
              <span class="field-desc">在浏览器登录 photo.baidu.com 后，从开发者工具任意请求的请求头中复制完整 Cookie。</span>
            </div>
            <div class="field" style="margin-bottom:12px">
              <label class="field-label" for="bkBdstoken">bdstoken（可选）</label>
              <input class="input" id="bkBdstoken" value="${escapeHtml(backend.config?.bdstoken || '')}" placeholder="通常可留空，由客户端从网页自动获取" />
              <span class="field-desc">自动获取失败时，可在一刻相册网页源码中搜索 bdstoken 后手动填写。</span>
            </div>
            <div class="field" style="margin-bottom:12px">
              <label class="field-label" for="bkProxyUrl">API 代理地址（Web / 移动浏览器需要）</label>
              <input class="input" id="bkProxyUrl" value="${escapeHtml(backend.config?.proxyUrl || (isDesktop() ? '' : '/api/yike-proxy'))}" placeholder="/api/yike-proxy" />
              <span class="field-desc">桌面端可留空（走原生网络）；Web / 手机浏览器必须填写同源代理地址，由代理转发到一刻相册私有接口。</span>
            </div>
          </div>
          <div class="info-box">${icon('info', 16)}<div>官方渠道是百度网盘开放平台合作接入，需要 app_id / app_secret / OAuth。Cookie 模式仅作为现有账号的兼容方案，不代表官方支持。</div></div>
        `}
        <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
      `,
      onMount(backdrop) {
        backdrop.querySelector('#bkDemoToken')?.addEventListener('click', () => {
          const input = backdrop.querySelector('#bkToken');
          if (!input) return;
          input.value = `demo-${Math.random().toString(36).slice(2, 10)}`;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        });
        const mode = backdrop.querySelector('#bkYikeMode');
        mode?.addEventListener('change', () => {
          const demo = backdrop.querySelector('#bkYikeDemoFields');
          const cookie = backdrop.querySelector('#bkYikeCookieFields');
          if (demo) demo.hidden = mode.value !== 'demo';
          if (cookie) cookie.hidden = mode.value !== 'cookie';
        });
      },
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
            const url = backdrop.querySelector('#bkUrl')?.value.trim() || '';
            const username = backdrop.querySelector('#bkUsername')?.value.trim() || '';
            const password = backdrop.querySelector('#bkPassword')?.value || '';
            const yikeMode = backdrop.querySelector('#bkYikeMode')?.value || 'demo';
            const cookie = backdrop.querySelector('#bkCookie')?.value.trim() || '';
            const bdstoken = backdrop.querySelector('#bkBdstoken')?.value.trim() || '';
            const proxyUrl = backdrop.querySelector('#bkProxyUrl')?.value.trim() || '';
            if (!name) {
              errorBox.textContent = '请输入显示名称';
              errorBox.style.display = 'block';
              return false;
            }
            if (isWebdav) {
              if (!/^https?:\/\//i.test(url)) {
                errorBox.textContent = 'WebDAV 地址必须以 http:// 或 https:// 开头';
                errorBox.style.display = 'block';
                return false;
              }
              if (!username) {
                errorBox.textContent = '请输入 WebDAV 用户名';
                errorBox.style.display = 'block';
                return false;
              }
            } else if (yikeMode === 'cookie') {
              if (!isDesktop() && !proxyUrl) {
                errorBox.textContent = 'Web / 手机浏览器使用 Cookie 模式需要填写同源 API 代理地址（桌面端可留空）';
                errorBox.style.display = 'block';
                return false;
              }
              if (!cookie.includes('BDUSS')) {
                errorBox.textContent = '请粘贴包含 BDUSS 的完整 Cookie';
                errorBox.style.display = 'block';
                return false;
              }
            } else if (token.length < 4) {
              errorBox.textContent = '演示令牌至少需要 4 个字符；它不是一刻相册的真实授权令牌，可点击“生成占位令牌”';
              errorBox.style.display = 'block';
              return false;
            }
            try {
              const config = isWebdav
                ? { url, username, password }
                : yikeMode === 'cookie'
                  ? { mode: 'cookie', cookie, bdstoken, proxyUrl }
                  : { mode: 'demo', token };
              if (isEdit) {
                await updateBackend(backend.id, { name, config });
                toast('存储后端配置已更新', { type: 'ok' });
              } else {
                const created = await addBackend({ type: backend.type, name, config, status: 'connected' });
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

  root.querySelector('#addBackendButton')?.addEventListener('click', () => openBackendModal(null, drawBackends, 'yike'));
  root.querySelector('#addWebdavButton')?.addEventListener('click', () => openBackendModal(null, drawBackends, 'webdav'));
  await drawBackends();

  /* ---------- 桌面端运行时 ---------- */
  const desktopActions = root.querySelector('#desktopActions');
  function applyDesktopInfo(info) {
    const runtime = root.querySelector('#desktopRuntime');
    const ffmpeg = root.querySelector('#desktopFfmpeg');
    if (!runtime || !ffmpeg) return;
    if (!info) {
      runtime.textContent = 'Web 浏览器';
      ffmpeg.textContent = '仅桌面端检测';
      if (desktopActions) desktopActions.hidden = true;
      return;
    }
    const isMobile = ['android', 'ios'].includes(String(info.platform || '').toLowerCase());
    const platformLabel = isMobile
      ? String(info.platform).toLowerCase() === 'ios' ? 'iOS' : 'Android'
      : '桌面端';
    runtime.textContent = `Tauri ${platformLabel} · ${info.platform || ''} ${info.arch || ''}`.trim();
    ffmpeg.textContent = info.ffmpegFound
      ? `可用 · ${info.ffmpegVersion || info.ffmpegPath || 'ffmpeg'}`
      : isMobile ? 'FFmpegKit 不可用' : '未检测到（原生 FFmpeg 切片尚未启用）';
    if (desktopActions) {
      desktopActions.hidden = false;
      const pick = root.querySelector('#pickFfmpeg');
      if (pick) pick.hidden = isMobile;
    }
  }

  async function refreshDesktopInfo() {
    if (!isDesktop()) {
      applyDesktopInfo(null);
      return;
    }
    applyDesktopInfo(await getDesktopInfo());
  }

  root.querySelector('#pickFfmpeg')?.addEventListener('click', async () => {
    try {
      const info = await pickFfmpegPath();
      if (!info) return;
      applyDesktopInfo(info);
      toast(info.ffmpegFound ? '已设置本机 FFmpeg 路径' : '未能运行所选 FFmpeg', {
        type: info.ffmpegFound ? 'ok' : 'warn'
      });
    } catch (error) {
      toast(error.message, { type: 'err', title: '选择 FFmpeg 失败' });
    }
  });
  root.querySelector('#testFfmpeg')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const previous = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" style="width:13px;height:13px"></span>测试中…`;
    try {
      const output = await ffmpegExecute('-version');
      openModal({
        title: 'FFmpeg 可用',
        sub: '原生 FFmpeg 已成功执行 -version',
        size: 'wide',
        body: `<div class="manifest-box" style="max-height:46vh"><pre>${escapeHtml(output || 'FFmpeg 执行成功')}</pre></div>`,
        actions: [{ label: '关闭', variant: 'primary' }]
      });
    } catch (error) {
      toast(error.message || String(error), { type: 'err', title: 'FFmpeg 测试失败' });
    } finally {
      button.disabled = false;
      button.innerHTML = previous;
    }
  });
  root.querySelector('#refreshDesktop')?.addEventListener('click', async () => {
    await refreshDesktopInfo();
    toast('桌面端 / 移动端检测已刷新', { type: 'ok' });
  });
  await refreshDesktopInfo();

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

  root.querySelector('#resetEverything')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '彻底重置本机数据',
      message: '将删除全部媒体、分片、缓存、日志、存储后端配置与主密钥记录，且无法恢复。若加密素材没有导出过密钥，重置后将永久无法解密。确定继续吗？',
      confirmText: '确认彻底重置',
      danger: true
    });
    if (!ok) return;
    try {
      for (const store of ['media', 'blobs', 'cache', 'logs', 'kv']) {
        await dbClear(store);
      }
      toast('本机数据已彻底重置，正在重新载入…', { type: 'warn', title: '已重置' });
      setTimeout(() => {
        location.hash = '#/library';
        location.reload();
      }, 600);
    } catch (error) {
      toast(error.message, { type: 'err', title: '重置失败' });
    }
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
