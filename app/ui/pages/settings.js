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
import { WEBDAV_PRESETS, getWebdavPreset, detectWebdavPreset } from '../../adapters/webdav-presets.js';
import { startOneDriveDeviceCode, pollOneDriveDeviceCode } from '../../adapters/onedrive-auth.js';
import {
  buildGoogleDriveAuthUrl,
  exchangeGoogleAuthorizationCode,
  GOOGLE_DRIVE_SCOPE,
  GOOGLE_DRIVE_FILE_SCOPE
} from '../../adapters/google-drive-auth.js';
import {
  buildAliyunDriveAuthUrl,
  exchangeAliyunAuthorizationCode,
  ALIYUN_DRIVE_SCOPE
} from '../../adapters/aliyun-drive-auth.js';
import {
  buildBaiduDriveAuthUrl,
  exchangeBaiduAuthorizationCode,
  BAIDU_DRIVE_SCOPE
} from '../../adapters/baidu-drive-auth.js';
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

/** 打开外链的说明文字；步骤内容由页面静态维护。 */
function guideLink(url, label = url) {
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
}

/** 新增后端弹窗里的“申请步骤”折叠框。steps 为已转义的 HTML 片段数组。 */
function guideBox(title, steps, footer = '') {
  return `
    <details class="guide-box" open>
      <summary>${icon('info', 15)}<span>${escapeHtml(title)}</span></summary>
      <ol>${(steps || []).map((step) => `<li>${step}</li>`).join('')}</ol>
      ${footer ? `<div class="guide-foot">${footer}</div>` : ''}
    </details>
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
              desc: '模式 A 每个分片大小在此范围随机；模式 B 优先按时长切分，可能与下限略有偏差（1–200 MB）。',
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
              desc: '仅模式 B；最高 1800 秒（30 分钟）。实际时长会在范围内随机，并受码率与大小上限约束。',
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
                <button class="btn sm soft" id="addOnedriveButton">${icon('plus', 13)}添加 OneDrive</button>
                <button class="btn sm soft" id="addGoogleDriveButton">${icon('plus', 13)}添加 Google Drive</button>
                <button class="btn sm soft" id="addPan123Button">${icon('plus', 13)}添加 123 云盘</button>
                <button class="btn sm soft" id="addAliyunDriveButton">${icon('plus', 13)}添加阿里云盘</button>
                <button class="btn sm soft" id="addBaiduDriveButton">${icon('plus', 13)}添加百度网盘</button>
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
        <div class="backend-logo ${backend.type}">${backend.type === 'yike' ? '一' : backend.type === 'local' ? '本' : backend.type === 'webdav' ? 'W' : backend.type === 'onedrive' ? 'O' : backend.type === 'google-drive' ? 'G' : backend.type === 'pan123' ? '1' : backend.type === 'aliyun-drive' ? 'A' : backend.type === 'baidu-drive' ? 'B' : escapeHtml(backend.type.slice(0, 1).toUpperCase())}</div>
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
                : backend.type === 'onedrive'
                  ? (backend.config?.account || (backend.config?.refreshToken ? '已授权' : '未连接'))
                  : backend.type === 'google-drive'
                    ? (backend.config?.account || (backend.config?.refreshToken ? '已授权' : '未连接'))
                    : backend.type === 'pan123'
                      ? (backend.config?.clientId ? `根目录 ${backend.config?.rootFolderName || 'Zhenku'}` : '未配置 clientID')
                      : backend.type === 'aliyun-drive'
                        ? (backend.config?.refreshToken ? '已授权' : '未连接')
                        : backend.type === 'baidu-drive'
                          ? (backend.config?.refreshToken ? `已授权 · ${backend.config?.appPath || '/apps/zhenku'}` : '未连接')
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
    const isWebdav = (existing?.type || newType) === 'webdav';
    const isOnedrive = (existing?.type || newType) === 'onedrive';
    const isGoogleDrive = (existing?.type || newType) === 'google-drive';
    const isPan123 = (existing?.type || newType) === 'pan123';
    const isAliyunDrive = (existing?.type || newType) === 'aliyun-drive';
    const isBaiduDrive = (existing?.type || newType) === 'baidu-drive';
    const webdavPresetId = isWebdav ? detectWebdavPreset(existing?.config?.url) : 'custom';
    const webdavPreset = getWebdavPreset(webdavPresetId);
    const backend = existing || {
      type: newType,
      name: isWebdav ? webdavPreset.name : isOnedrive ? 'OneDrive' : isGoogleDrive ? 'Google Drive' : isPan123 ? '123 云盘' : isAliyunDrive ? '阿里云盘' : isBaiduDrive ? '百度网盘' : '一刻相册',
      config: {}
    };
    let oneDriveTokens = {
      accessToken: backend.config?.accessToken || '',
      refreshToken: backend.config?.refreshToken || '',
      expiresAt: Number(backend.config?.expiresAt) || 0,
      account: backend.config?.account || ''
    };
    let oneDriveAbort = null;
    let oneDriveReconnected = false;
    let googleTokens = {
      accessToken: backend.config?.accessToken || '',
      refreshToken: backend.config?.refreshToken || '',
      expiresAt: Number(backend.config?.expiresAt) || 0,
      scope: backend.config?.scope || GOOGLE_DRIVE_SCOPE
    };
    let googleReconnected = false;
    let aliyunTokens = {
      accessToken: backend.config?.accessToken || '',
      refreshToken: backend.config?.refreshToken || '',
      expiresAt: Number(backend.config?.expiresAt) || 0,
      scope: backend.config?.scope || ALIYUN_DRIVE_SCOPE
    };
    let aliyunReconnected = false;
    let baiduTokens = {
      accessToken: backend.config?.accessToken || '',
      refreshToken: backend.config?.refreshToken || '',
      expiresAt: Number(backend.config?.expiresAt) || 0,
      scope: backend.config?.scope || BAIDU_DRIVE_SCOPE
    };
    let baiduReconnected = false;
    openModal({
      title: isEdit ? '编辑存储后端' : isWebdav ? '添加 WebDAV 后端' : isOnedrive ? '添加 OneDrive 后端' : isGoogleDrive ? '添加 Google Drive 后端' : isPan123 ? '添加 123 云盘后端' : isAliyunDrive ? '添加阿里云盘后端' : isBaiduDrive ? '添加百度网盘后端' : '添加一刻相册后端',
      sub: isEdit
        ? `${backendTypeLabel(backend.type)} · ${backend.id}`
        : isWebdav
          ? '选择服务预设或自定义地址，保存后即可测试并上传文件'
          : isOnedrive
            ? '使用 Microsoft Graph 设备代码授权；需要自备 Azure 应用 client_id'
            : isGoogleDrive
              ? '使用 Google Drive API + OAuth；需要自备 client_id / client_secret'
              : isPan123
                ? '使用 123 云盘开放平台 API；需要 clientID / clientSecret'
                : isAliyunDrive
                  ? '使用阿里云盘开放平台 OAuth；需要 client_id / client_secret'
                  : isBaiduDrive
                    ? '使用百度网盘开放平台 OAuth；需要 API Key / Secret Key 与应用目录'
                    : '演示适配器不会发起真实网络请求',
      onClose: () => oneDriveAbort?.abort(),
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="bkName">显示名称</label>
          <input class="input" id="bkName" value="${escapeHtml(backend.name)}" placeholder="${isWebdav ? '例如：NAS · 帧库' : isOnedrive ? '例如：OneDrive · 个人' : isGoogleDrive ? '例如：Google Drive · 个人' : isPan123 ? '例如：123 云盘 · 主账号' : isAliyunDrive ? '例如：阿里云盘 · 主账号' : isBaiduDrive ? '例如：百度网盘 · 主账号' : '例如：一刻相册 · 主账号'}" />
        </div>
        ${isWebdav ? `
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkWebdavPreset">服务预设</label>
            <select class="select" id="bkWebdavPreset">
              ${WEBDAV_PRESETS.map((preset) => `<option value="${preset.id}" ${preset.id === webdavPresetId ? 'selected' : ''}>${escapeHtml(preset.label)}</option>`).join('')}
            </select>
            <span class="field-desc" id="bkWebdavPresetHint">${escapeHtml(webdavPreset.hint)}</span>
          </div>
          <div id="bkWebdavGuide">${guideBox(
            `如何获取「${webdavPreset.label}」的地址和账号`,
            webdavPreset.steps || [],
            '填写完成后点「添加」保存，再在存储后端卡片上点「测试」。'
          )}</div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkUrl">WebDAV 地址（含目录）</label>
            <input class="input" id="bkUrl" value="${escapeHtml(backend.config?.url || webdavPreset.url || '')}" placeholder="${escapeHtml(webdavPreset.urlHint || 'https://example.com/webdav/')}" />
            <span class="field-desc">必须是完整的 WebDAV 目录地址；首次上传会自动创建子目录。</span>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkUsername">用户名</label>
            <input class="input" id="bkUsername" value="${escapeHtml(backend.config?.username || '')}" autocomplete="username" placeholder="${escapeHtml(webdavPreset.usernameHint || 'WebDAV 用户名')}" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkPassword">密码 / 应用专用密码</label>
            <input class="input" id="bkPassword" type="password" value="${escapeHtml(backend.config?.password || '')}" autocomplete="current-password" placeholder="${escapeHtml(webdavPreset.passwordHint || 'WebDAV 密码')}" />
            <span class="field-desc">凭据仅保存在本机 IndexedDB；桌面端通过 Rust 原生网络层访问，可绕过浏览器 CORS。</span>
          </div>
          <div class="info-box" id="bkWebdavPresetNotes">${icon('info', 16)}<div>${escapeHtml(webdavPreset.notes)}</div></div>
        ` : isOnedrive ? `
          ${guideBox('如何申请 OneDrive client_id', [
            `打开 ${guideLink('https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade', 'Azure Portal → 应用注册')} 并登录 Microsoft 账号。`,
            '点击「新注册」，名称随意填（例如 Zhenku），账户类型选择「任何组织目录中的账户和个人 Microsoft 账户」。',
            '注册完成后，在「概述」页复制「应用程序（客户端）ID」，这就是下面的 client_id。',
            '进入「身份验证」→「添加平台」→ 选择「移动和桌面应用程序」。',
            '展开「高级设置」，把「允许公共客户端流」设为「是」，然后保存。',
            '回到帧库，把 client_id 填到下面的输入框，点击「连接 OneDrive」，在 Microsoft 页面输入显示的一次性代码。'
          ], '不需要创建 client_secret；设备代码流不会要求回调地址。')}
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkOnedriveClientId">Azure 应用 client_id</label>
            <input class="input" id="bkOnedriveClientId" value="${escapeHtml(backend.config?.clientId || '')}" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" autocomplete="off" />
            <span class="field-desc">在 Azure Portal 注册应用：支持个人 Microsoft 账户，添加“移动和桌面应用程序”平台，并启用“允许公共客户端流”。</span>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkOnedriveTenant">账户类型</label>
            <select class="select" id="bkOnedriveTenant">
              <option value="common" ${(backend.config?.tenant || 'common') === 'common' ? 'selected' : ''}>个人 + 工作/学校账户</option>
              <option value="consumers" ${backend.config?.tenant === 'consumers' ? 'selected' : ''}>仅个人 Microsoft 账户</option>
              <option value="organizations" ${backend.config?.tenant === 'organizations' ? 'selected' : ''}>仅工作/学校账户</option>
            </select>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkOnedriveRoot">根目录</label>
            <input class="input" id="bkOnedriveRoot" value="${escapeHtml(backend.config?.rootPath || 'Zhenku')}" placeholder="Zhenku" />
            <span class="field-desc">帧库会在 OneDrive 该目录下按媒体 ID 创建子目录。</span>
          </div>
          <div class="info-box" style="margin-bottom:12px">${icon('info', 16)}<div>使用设备代码流授权：点击“连接 OneDrive”后，在 Microsoft 页面输入一次性代码即可，不需要回调地址。授权成功后令牌只保存在本机。</div></div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label">连接状态</label>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <button class="btn sm" type="button" id="bkOnedriveConnect">连接 OneDrive</button>
              <span id="bkOnedriveStatus" style="font-size:12px;color:var(--text-dim)">${backend.config?.refreshToken ? `已授权${backend.config?.account ? `：${escapeHtml(backend.config.account)}` : ''}` : '未连接'}</span>
            </div>
            <div id="bkOnedriveCode" style="display:none;margin-top:10px;padding:10px;border:1px dashed var(--border);border-radius:8px">
              <div style="font-size:12px;color:var(--text-dim);margin-bottom:6px">在 Microsoft 页面输入以下代码：</div>
              <div style="font-size:22px;font-weight:600;letter-spacing:2px" id="bkOnedriveUserCode"></div>
              <div style="margin-top:8px"><a id="bkOnedriveVerifyLink" href="#" target="_blank" rel="noopener">打开 Microsoft 授权页面</a></div>
            </div>
          </div>
          <div class="info-box">${icon('alert', 16)}<div>需要 Files.ReadWrite 权限。OneDrive 单次简单上传上限为 250MB；帧库默认分片远小于该限制。若使用组织账户，管理员可能禁止第三方应用授权。</div></div>
        ` : isGoogleDrive ? `
          ${guideBox('如何申请 Google Drive client_id / client_secret', [
            `打开 ${guideLink('https://console.cloud.google.com/', 'Google Cloud Console')}，新建或选择一个项目。`,
            `进入 ${guideLink('https://console.cloud.google.com/apis/library/drive.googleapis.com', 'Google Drive API')}，点击「启用」。`,
            '进入「OAuth 同意屏幕」：用户类型选「外部」，填写应用名称和邮箱；测试阶段把自己的 Google 账号加入「测试用户」。',
            `进入 ${guideLink('https://console.cloud.google.com/apis/credentials', 'API 和服务 → 凭据')}，点击「创建凭据」→「OAuth 客户端 ID」。`,
            '应用类型选「桌面应用」或「Web 应用」；在「已获授权的重定向 URI」中加入 <code>http://localhost</code>（必须与下面填写的一致）。',
            '创建完成后复制 client_id 和 client_secret，填入下面两个输入框。',
            '点击「生成授权链接」→ 在 Google 页面同意 → 浏览器跳转到 <code>http://localhost/?code=...</code>（打不开也没关系）。',
            '复制地址栏中的 <code>code</code> 参数，粘贴到「授权码」输入框，点击「用授权码换取令牌」，确认 refresh_token 已填入后保存。'
          ], '如果使用 drive.file 范围，只能看到帧库自己创建的文件；drive 范围可以浏览整个 Drive。')}
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkGoogleClientId">Google OAuth client_id</label>
            <input class="input" id="bkGoogleClientId" value="${escapeHtml(backend.config?.clientId || '')}" placeholder="xxxxxxxxxxxx.apps.googleusercontent.com" autocomplete="off" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkGoogleClientSecret">client_secret</label>
            <input class="input" id="bkGoogleClientSecret" type="password" value="${escapeHtml(backend.config?.clientSecret || '')}" autocomplete="off" placeholder="Google OAuth client_secret" />
            <span class="field-desc">在 Google Cloud Console → API 和服务 → 凭据中创建 OAuth 客户端；桌面应用或 Web 应用均可。</span>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkGoogleRoot">根目录</label>
            <input class="input" id="bkGoogleRoot" value="${escapeHtml(backend.config?.rootFolderName || 'Zhenku')}" placeholder="Zhenku" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkGoogleScope">权限范围</label>
            <select class="select" id="bkGoogleScope">
              <option value="${GOOGLE_DRIVE_FILE_SCOPE}" ${(backend.config?.scope || GOOGLE_DRIVE_SCOPE) === GOOGLE_DRIVE_FILE_SCOPE ? 'selected' : ''}>仅帧库创建的文件（drive.file，推荐）</option>
              <option value="${GOOGLE_DRIVE_SCOPE}" ${(backend.config?.scope || GOOGLE_DRIVE_SCOPE) === GOOGLE_DRIVE_SCOPE ? 'selected' : ''}>全部 Drive 文件（drive，可浏览普通文件）</option>
            </select>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkGoogleRedirect">重定向 URI</label>
            <input class="input" id="bkGoogleRedirect" value="${escapeHtml(backend.config?.redirectUri || 'http://localhost')}" placeholder="http://localhost" />
            <span class="field-desc">必须与 Google Cloud Console 中「已获授权的重定向 URI」完全一致；桌面应用通常填 http://localhost。</span>
          </div>
          <div class="info-box" style="margin-bottom:12px">${icon('info', 16)}<div>先点击“生成授权链接”，在 Google 页面同意后浏览器会跳转到 redirect_uri（可能显示无法连接）；复制地址栏中的 code 参数，粘贴到下方并换取令牌。</div></div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label">OAuth 授权</label>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
              <button class="btn sm" type="button" id="bkGoogleAuthLink">生成授权链接</button>
              <span id="bkGoogleStatus" style="font-size:12px;color:var(--text-dim)">${backend.config?.refreshToken ? '已授权' : '未连接'}</span>
            </div>
            <input class="input" id="bkGoogleAuthCode" placeholder="粘贴 Google 返回的 code 参数" autocomplete="off" style="margin-bottom:8px" />
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <button class="btn sm" type="button" id="bkGoogleExchange">用授权码换取令牌</button>
              <span style="font-size:12px;color:var(--text-dim)">授权码只能使用一次</span>
            </div>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkGoogleRefreshToken">refresh_token</label>
            <input class="input" id="bkGoogleRefreshToken" type="password" value="${escapeHtml(backend.config?.refreshToken || '')}" autocomplete="off" placeholder="授权码换取后自动填入，也可手动粘贴" />
            <span class="field-desc">refresh_token 只保存在本机；access_token 过期后会自动刷新。</span>
          </div>
          <div class="info-box">${icon('alert', 16)}<div>使用 drive 范围可以浏览整个 Drive，但属于受限权限；公开分发时可能需要 Google 审核。自用客户端可忽略“未验证应用”提示。drive.file 只能访问帧库自己创建的文件。</div></div>
        ` : isPan123 ? `
          ${guideBox('如何申请 123 云盘 clientID / clientSecret', [
            `打开 ${guideLink('https://www.123pan.com/developer', '123 云盘开放平台')} 并登录 123 云盘账号。`,
            '按页面提示申请开发者 / 创建应用；审核通过后会得到 clientID 和 clientSecret。',
            '复制 clientID，填入下面的「clientID」输入框。',
            '复制 clientSecret，填入下面的「clientSecret」输入框。',
            '根目录名保持默认 <code>Zhenku</code> 即可；保存后点后端卡片上的「测试」。'
          ], '首次测试会自动用 clientID / clientSecret 换取 access_token；不需要手动填 token。')}
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkPan123ClientId">clientID</label>
            <input class="input" id="bkPan123ClientId" value="${escapeHtml(backend.config?.clientId || '')}" placeholder="123 云盘开放平台 clientID" autocomplete="off" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkPan123ClientSecret">clientSecret</label>
            <input class="input" id="bkPan123ClientSecret" type="password" value="${escapeHtml(backend.config?.clientSecret || '')}" placeholder="123 云盘开放平台 clientSecret" autocomplete="off" />
            <span class="field-desc">在 123 云盘开放平台申请 clientID / clientSecret；令牌只保存在本机。</span>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkPan123Root">根目录</label>
            <input class="input" id="bkPan123Root" value="${escapeHtml(backend.config?.rootFolderName || 'Zhenku')}" placeholder="Zhenku" />
            <span class="field-desc">帧库会在该目录下按媒体 ID 创建子目录，并上传 manifest.json / poster.jpg / seg_0000.bin。</span>
          </div>
          <div class="info-box">${icon('info', 16)}<div>123 云盘开放平台需要单独申请开发者凭据。上传使用 V2 分片接口，下载使用 download_info 返回的直链。免费账号的容量、流量和接口频率以官方为准。</div></div>
        ` : isAliyunDrive ? `
          ${guideBox('如何申请阿里云盘 client_id / client_secret', [
            `打开 ${guideLink('https://www.alipan.com/developer', '阿里云盘开发者门户')} 并登录阿里云盘账号。`,
            '申请开发者 / 创建应用；如果没有入口，需要先按官方要求提交开发者认证。',
            '在应用配置中填写回调地址 <code>http://localhost</code>（必须与下面的「重定向 URI」一致）。',
            '申请权限范围：<code>user:base</code>、<code>file:all:read</code>、<code>file:all:write</code>。',
            '复制 client_id 和 client_secret，填入下面两个输入框。',
            '点击「生成授权链接」→ 在阿里云盘页面同意 → 复制回调地址中的 <code>code</code>。',
            '把 code 粘贴到「授权码」输入框，点击「用授权码换取令牌」，确认 refresh_token 已填入后保存。'
          ], '阿里云盘开放平台通常需要应用审核；审核通过前授权或接口可能不可用。')}
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkAliyunClientId">阿里云盘 client_id</label>
            <input class="input" id="bkAliyunClientId" value="${escapeHtml(backend.config?.clientId || '')}" placeholder="阿里云盘开放平台 client_id" autocomplete="off" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkAliyunClientSecret">client_secret</label>
            <input class="input" id="bkAliyunClientSecret" type="password" value="${escapeHtml(backend.config?.clientSecret || '')}" placeholder="阿里云盘开放平台 client_secret" autocomplete="off" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkAliyunRoot">根目录</label>
            <input class="input" id="bkAliyunRoot" value="${escapeHtml(backend.config?.rootFolderName || 'Zhenku')}" placeholder="Zhenku" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkAliyunRedirect">重定向 URI</label>
            <input class="input" id="bkAliyunRedirect" value="${escapeHtml(backend.config?.redirectUri || 'http://localhost')}" placeholder="http://localhost" />
            <span class="field-desc">必须与阿里云盘开放平台应用配置中的回调地址完全一致。</span>
          </div>
          <div class="info-box" style="margin-bottom:12px">${icon('info', 16)}<div>先点击“生成授权链接”，同意后复制回调地址中的 code，再换取 refresh_token。授权范围固定为 user:base、file:all:read、file:all:write。</div></div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label">OAuth 授权</label>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
              <button class="btn sm" type="button" id="bkAliyunAuthLink">生成授权链接</button>
              <span id="bkAliyunStatus" style="font-size:12px;color:var(--text-dim)">${backend.config?.refreshToken ? '已授权' : '未连接'}</span>
            </div>
            <input class="input" id="bkAliyunAuthCode" placeholder="粘贴阿里云盘返回的 code 参数" autocomplete="off" style="margin-bottom:8px" />
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <button class="btn sm" type="button" id="bkAliyunExchange">用授权码换取令牌</button>
              <span style="font-size:12px;color:var(--text-dim)">授权码只能使用一次</span>
            </div>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkAliyunRefreshToken">refresh_token</label>
            <input class="input" id="bkAliyunRefreshToken" type="password" value="${escapeHtml(backend.config?.refreshToken || '')}" autocomplete="off" placeholder="授权码换取后自动填入，也可手动粘贴" />
          </div>
          <div class="info-box">${icon('alert', 16)}<div>阿里云盘开放平台需要申请应用并通过审核；接口频率、容量和权益以官方为准。上传按 20MB 分片，下载使用 4 小时有效的直链。</div></div>
        ` : isBaiduDrive ? `
          ${guideBox('如何申请百度网盘 API Key / Secret Key', [
            `打开 ${guideLink('https://pan.baidu.com/union/console/applist', '百度网盘开放平台控制台')} 并登录百度账号。`,
            '按平台要求完成开发者认证，然后创建应用；应用名称会决定可访问的目录 <code>/apps/应用名称</code>。',
            '在应用详情中复制 API Key 和 Secret Key，填入下面两个输入框。',
            '把回调地址设为 <code>http://localhost</code>（必须与下面的「重定向 URI」一致），权限勾选 <code>basic</code> 和 <code>netdisk</code>。',
            '把「应用目录」改成 <code>/apps/你的应用名称</code>，例如应用名是 zhenku 就填 <code>/apps/zhenku</code>。',
            '点击「生成授权链接」→ 在百度页面同意 → 复制回调地址中的 <code>code</code>。',
            '把 code 粘贴到「授权码」输入框，点击「用授权码换取令牌」，确认 refresh_token 已填入后保存。'
          ], '百度网盘第三方应用只能读写 /apps/{应用名称} 目录；开发者资质和应用审核以官方要求为准。')}
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkBaiduClientId">百度网盘 API Key</label>
            <input class="input" id="bkBaiduClientId" value="${escapeHtml(backend.config?.clientId || '')}" placeholder="开放平台应用的 API Key" autocomplete="off" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkBaiduClientSecret">Secret Key</label>
            <input class="input" id="bkBaiduClientSecret" type="password" value="${escapeHtml(backend.config?.clientSecret || '')}" placeholder="开放平台应用的 Secret Key" autocomplete="off" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkBaiduAppPath">应用目录</label>
            <input class="input" id="bkBaiduAppPath" value="${escapeHtml(backend.config?.appPath || '/apps/zhenku')}" placeholder="/apps/你的应用名称" />
            <span class="field-desc">第三方应用只能访问 <code>/apps/{appname}</code> 下的文件；必须与开放平台控制台的应用名称一致。</span>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkBaiduRoot">根目录名</label>
            <input class="input" id="bkBaiduRoot" value="${escapeHtml(backend.config?.rootFolderName || 'Zhenku')}" placeholder="Zhenku" />
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkBaiduRedirect">重定向 URI</label>
            <input class="input" id="bkBaiduRedirect" value="${escapeHtml(backend.config?.redirectUri || 'http://localhost')}" placeholder="http://localhost" />
            <span class="field-desc">必须与百度开放平台应用配置中的回调地址完全一致。</span>
          </div>
          <div class="info-box" style="margin-bottom:12px">${icon('info', 16)}<div>先点击“生成授权链接”，同意后复制回调地址中的 code，再换取 refresh_token。授权范围固定为 basic、netdisk。</div></div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label">OAuth 授权</label>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
              <button class="btn sm" type="button" id="bkBaiduAuthLink">生成授权链接</button>
              <span id="bkBaiduStatus" style="font-size:12px;color:var(--text-dim)">${backend.config?.refreshToken ? '已授权' : '未连接'}</span>
            </div>
            <input class="input" id="bkBaiduAuthCode" placeholder="粘贴百度网盘返回的 code 参数" autocomplete="off" style="margin-bottom:8px" />
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <button class="btn sm" type="button" id="bkBaiduExchange">用授权码换取令牌</button>
              <span style="font-size:12px;color:var(--text-dim)">授权码只能使用一次</span>
            </div>
          </div>
          <div class="field" style="margin-bottom:12px">
            <label class="field-label" for="bkBaiduRefreshToken">refresh_token</label>
            <input class="input" id="bkBaiduRefreshToken" type="password" value="${escapeHtml(backend.config?.refreshToken || '')}" autocomplete="off" placeholder="授权码换取后自动填入，也可手动粘贴" />
          </div>
          <div class="info-box">${icon('alert', 16)}<div>百度网盘开放平台需要开发者资质与应用审核；上传按 4MB 分片，下载使用 filemetas 返回的 dlink。免费账号的限速、容量和接口频率以官方为准。</div></div>
        ` : `
          ${guideBox('一刻相册怎么配置', [
            '演示模式：不需要申请任何东西，点击下面的「生成占位令牌」即可走通上传队列和多后端流程，不会访问真实一刻相册。',
            `Cookie 模式：浏览器打开 ${guideLink('https://photo.baidu.com/', 'photo.baidu.com')} 并登录。`,
            '按 F12 打开开发者工具 →「网络 / Network」→ 刷新页面 → 点任意请求 → 在请求头里复制完整 Cookie（至少包含 <code>BDUSS</code>、<code>STOKEN</code>、<code>BAIDUID</code>）。',
            '把 Cookie 粘贴到下面的「Cookie」输入框；bdstoken 通常留空即可，客户端会自动获取。',
            '桌面端可以直接保存；Web / 手机浏览器需要同源 API 代理（默认 <code>/api/yike-proxy</code>）。',
            '官方合作接入需要百度开放平台 app_id / app_secret / OAuth，个人开发者通常没有申请入口。'
          ], 'Cookie 模式使用非官方私有接口，可能随时失效，也可能触发账号风控；建议不要使用主账号。')}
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
        const presetSelect = backdrop.querySelector('#bkWebdavPreset');
        presetSelect?.addEventListener('change', () => {
          const preset = getWebdavPreset(presetSelect.value);
          const urlInput = backdrop.querySelector('#bkUrl');
          if (urlInput) {
            if (preset.url) urlInput.value = preset.url;
            urlInput.placeholder = preset.urlHint || 'https://example.com/webdav/';
          }
          const hint = backdrop.querySelector('#bkWebdavPresetHint');
          if (hint) hint.textContent = preset.hint || '';
          const notes = backdrop.querySelector('#bkWebdavPresetNotes div');
          if (notes) notes.textContent = preset.notes || '';
          const guide = backdrop.querySelector('#bkWebdavGuide');
          if (guide) {
            guide.innerHTML = guideBox(
              `如何获取「${preset.label}」的地址和账号`,
              preset.steps || [],
              '填写完成后点「添加」保存，再在存储后端卡片上点「测试」。'
            );
          }
          const usernameInput = backdrop.querySelector('#bkUsername');
          if (usernameInput) usernameInput.placeholder = preset.usernameHint || 'WebDAV 用户名';
          const passwordInput = backdrop.querySelector('#bkPassword');
          if (passwordInput) passwordInput.placeholder = preset.passwordHint || 'WebDAV 密码';
          const nameInput = backdrop.querySelector('#bkName');
          if (nameInput && (!nameInput.value.trim() || nameInput.value === 'WebDAV'
            || WEBDAV_PRESETS.some((entry) => entry.name === nameInput.value))) {
            nameInput.value = preset.name || 'WebDAV';
          }
        });

        const oneDriveConnect = backdrop.querySelector('#bkOnedriveConnect');
        oneDriveConnect?.addEventListener('click', async () => {
          const errorBox = backdrop.querySelector('.modal-error');
          const status = backdrop.querySelector('#bkOnedriveStatus');
          const codeBox = backdrop.querySelector('#bkOnedriveCode');
          const userCode = backdrop.querySelector('#bkOnedriveUserCode');
          const verifyLink = backdrop.querySelector('#bkOnedriveVerifyLink');
          const clientId = backdrop.querySelector('#bkOnedriveClientId')?.value.trim() || '';
          const tenant = backdrop.querySelector('#bkOnedriveTenant')?.value || 'common';
          if (!clientId) {
            errorBox.textContent = '请先填写 Azure 应用 client_id';
            errorBox.style.display = 'block';
            return;
          }
          oneDriveAbort?.abort();
          const controller = new AbortController();
          oneDriveAbort = controller;
          oneDriveConnect.disabled = true;
          if (status) status.textContent = '正在请求设备代码…';
          if (codeBox) codeBox.style.display = 'none';
          if (errorBox) errorBox.style.display = 'none';
          try {
            const code = await startOneDriveDeviceCode({
              clientId,
              tenant,
              signal: controller.signal
            });
            const target = code.verificationUriComplete || code.verificationUri;
            if (userCode) userCode.textContent = code.userCode;
            if (verifyLink) verifyLink.href = target;
            if (codeBox) codeBox.style.display = 'block';
            if (status) status.textContent = `等待授权（代码 ${code.userCode}）…`;
            try {
              window.open(target, '_blank', 'noopener');
            } catch {
              /* 弹窗被拦截时用户可点击页面中的链接 */
            }
            const tokens = await pollOneDriveDeviceCode({
              clientId,
              tenant,
              deviceCode: code.deviceCode,
              interval: code.interval,
              expiresIn: code.expiresIn,
              signal: controller.signal
            });
            oneDriveTokens = {
              ...tokens,
              account: oneDriveTokens.account || ''
            };
            oneDriveReconnected = true;
            if (status) status.textContent = '已连接，点击“添加/保存”完成配置';
            oneDriveConnect.textContent = '重新连接';
            if (codeBox) codeBox.style.display = 'none';
          } catch (error) {
            if (status) status.textContent = error.message;
            if (errorBox && error.message) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
            }
          } finally {
            oneDriveConnect.disabled = false;
          }
        });

        backdrop.querySelector('#bkGoogleAuthLink')?.addEventListener('click', () => {
          const errorBox = backdrop.querySelector('.modal-error');
          const status = backdrop.querySelector('#bkGoogleStatus');
          const clientId = backdrop.querySelector('#bkGoogleClientId')?.value.trim() || '';
          const redirectUri = backdrop.querySelector('#bkGoogleRedirect')?.value.trim() || 'http://localhost';
          const scope = backdrop.querySelector('#bkGoogleScope')?.value || GOOGLE_DRIVE_SCOPE;
          try {
            const url = buildGoogleDriveAuthUrl({ clientId, redirectUri, scope });
            window.open(url, '_blank', 'noopener');
            if (status) status.textContent = '已打开授权页，完成后复制地址栏中的 code';
          } catch (error) {
            if (status) status.textContent = error.message;
            if (errorBox) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
            }
          }
        });

        const googleExchange = backdrop.querySelector('#bkGoogleExchange');
        googleExchange?.addEventListener('click', async () => {
          const errorBox = backdrop.querySelector('.modal-error');
          const status = backdrop.querySelector('#bkGoogleStatus');
          const clientId = backdrop.querySelector('#bkGoogleClientId')?.value.trim() || '';
          const clientSecret = backdrop.querySelector('#bkGoogleClientSecret')?.value || '';
          const code = backdrop.querySelector('#bkGoogleAuthCode')?.value.trim() || '';
          const redirectUri = backdrop.querySelector('#bkGoogleRedirect')?.value.trim() || 'http://localhost';
          const scope = backdrop.querySelector('#bkGoogleScope')?.value || GOOGLE_DRIVE_SCOPE;
          const refreshInput = backdrop.querySelector('#bkGoogleRefreshToken');
          googleExchange.disabled = true;
          if (status) status.textContent = '正在换取令牌…';
          try {
            const tokens = await exchangeGoogleAuthorizationCode({
              clientId,
              clientSecret,
              code,
              redirectUri
            });
            googleTokens = { ...tokens, scope };
            googleReconnected = true;
            if (refreshInput && tokens.refreshToken) refreshInput.value = tokens.refreshToken;
            if (status) {
              status.textContent = tokens.refreshToken
                ? '已获取令牌，点击“添加/保存”完成配置'
                : '已获取 access_token，但未返回 refresh_token；请重新生成授权链接并同意离线访问';
            }
            if (errorBox) errorBox.style.display = 'none';
          } catch (error) {
            if (status) status.textContent = error.message;
            if (errorBox) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
            }
          } finally {
            googleExchange.disabled = false;
          }
        });

        backdrop.querySelector('#bkAliyunAuthLink')?.addEventListener('click', () => {
          const errorBox = backdrop.querySelector('.modal-error');
          const status = backdrop.querySelector('#bkAliyunStatus');
          const clientId = backdrop.querySelector('#bkAliyunClientId')?.value.trim() || '';
          const redirectUri = backdrop.querySelector('#bkAliyunRedirect')?.value.trim() || 'http://localhost';
          try {
            const url = buildAliyunDriveAuthUrl({ clientId, redirectUri });
            window.open(url, '_blank', 'noopener');
            if (status) status.textContent = '已打开授权页，完成后复制地址栏中的 code';
          } catch (error) {
            if (status) status.textContent = error.message;
            if (errorBox) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
            }
          }
        });

        const aliyunExchange = backdrop.querySelector('#bkAliyunExchange');
        aliyunExchange?.addEventListener('click', async () => {
          const errorBox = backdrop.querySelector('.modal-error');
          const status = backdrop.querySelector('#bkAliyunStatus');
          const clientId = backdrop.querySelector('#bkAliyunClientId')?.value.trim() || '';
          const clientSecret = backdrop.querySelector('#bkAliyunClientSecret')?.value || '';
          const code = backdrop.querySelector('#bkAliyunAuthCode')?.value.trim() || '';
          const redirectUri = backdrop.querySelector('#bkAliyunRedirect')?.value.trim() || 'http://localhost';
          const refreshInput = backdrop.querySelector('#bkAliyunRefreshToken');
          aliyunExchange.disabled = true;
          if (status) status.textContent = '正在换取令牌…';
          try {
            const tokens = await exchangeAliyunAuthorizationCode({
              clientId,
              clientSecret,
              code,
              redirectUri
            });
            aliyunTokens = { ...tokens, scope: ALIYUN_DRIVE_SCOPE };
            aliyunReconnected = true;
            if (refreshInput && tokens.refreshToken) refreshInput.value = tokens.refreshToken;
            if (status) {
              status.textContent = tokens.refreshToken
                ? '已获取令牌，点击“添加/保存”完成配置'
                : '已获取 access_token，但未返回 refresh_token，请重新授权';
            }
            if (errorBox) errorBox.style.display = 'none';
          } catch (error) {
            if (status) status.textContent = error.message;
            if (errorBox) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
            }
          } finally {
            aliyunExchange.disabled = false;
          }
        });

        backdrop.querySelector('#bkBaiduAuthLink')?.addEventListener('click', () => {
          const errorBox = backdrop.querySelector('.modal-error');
          const status = backdrop.querySelector('#bkBaiduStatus');
          const clientId = backdrop.querySelector('#bkBaiduClientId')?.value.trim() || '';
          const redirectUri = backdrop.querySelector('#bkBaiduRedirect')?.value.trim() || 'http://localhost';
          try {
            const url = buildBaiduDriveAuthUrl({ clientId, redirectUri });
            window.open(url, '_blank', 'noopener');
            if (status) status.textContent = '已打开授权页，完成后复制地址栏中的 code';
          } catch (error) {
            if (status) status.textContent = error.message;
            if (errorBox) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
            }
          }
        });

        const baiduExchange = backdrop.querySelector('#bkBaiduExchange');
        baiduExchange?.addEventListener('click', async () => {
          const errorBox = backdrop.querySelector('.modal-error');
          const status = backdrop.querySelector('#bkBaiduStatus');
          const clientId = backdrop.querySelector('#bkBaiduClientId')?.value.trim() || '';
          const clientSecret = backdrop.querySelector('#bkBaiduClientSecret')?.value || '';
          const code = backdrop.querySelector('#bkBaiduAuthCode')?.value.trim() || '';
          const redirectUri = backdrop.querySelector('#bkBaiduRedirect')?.value.trim() || 'http://localhost';
          const refreshInput = backdrop.querySelector('#bkBaiduRefreshToken');
          baiduExchange.disabled = true;
          if (status) status.textContent = '正在换取令牌…';
          try {
            const tokens = await exchangeBaiduAuthorizationCode({
              clientId,
              clientSecret,
              code,
              redirectUri
            });
            baiduTokens = { ...tokens, scope: BAIDU_DRIVE_SCOPE };
            baiduReconnected = true;
            if (refreshInput && tokens.refreshToken) refreshInput.value = tokens.refreshToken;
            if (status) {
              status.textContent = tokens.refreshToken
                ? '已获取令牌，点击“添加/保存”完成配置'
                : '已获取 access_token，但未返回 refresh_token，请重新授权';
            }
            if (errorBox) errorBox.style.display = 'none';
          } catch (error) {
            if (status) status.textContent = error.message;
            if (errorBox) {
              errorBox.textContent = error.message;
              errorBox.style.display = 'block';
            }
          } finally {
            baiduExchange.disabled = false;
          }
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
            const onedriveClientId = backdrop.querySelector('#bkOnedriveClientId')?.value.trim() || '';
            const onedriveTenant = backdrop.querySelector('#bkOnedriveTenant')?.value || 'common';
            const onedriveRoot = backdrop.querySelector('#bkOnedriveRoot')?.value.trim() || 'Zhenku';
            const googleClientId = backdrop.querySelector('#bkGoogleClientId')?.value.trim() || '';
            const googleClientSecret = backdrop.querySelector('#bkGoogleClientSecret')?.value || '';
            const googleRoot = backdrop.querySelector('#bkGoogleRoot')?.value.trim() || 'Zhenku';
            const googleScope = backdrop.querySelector('#bkGoogleScope')?.value || GOOGLE_DRIVE_SCOPE;
            const googleRedirect = backdrop.querySelector('#bkGoogleRedirect')?.value.trim() || 'http://localhost';
            const googleRefreshInput = backdrop.querySelector('#bkGoogleRefreshToken')?.value.trim() || '';
            const pan123ClientId = backdrop.querySelector('#bkPan123ClientId')?.value.trim() || '';
            const pan123ClientSecret = backdrop.querySelector('#bkPan123ClientSecret')?.value || '';
            const pan123Root = backdrop.querySelector('#bkPan123Root')?.value.trim() || 'Zhenku';
            const aliyunClientId = backdrop.querySelector('#bkAliyunClientId')?.value.trim() || '';
            const aliyunClientSecret = backdrop.querySelector('#bkAliyunClientSecret')?.value || '';
            const aliyunRoot = backdrop.querySelector('#bkAliyunRoot')?.value.trim() || 'Zhenku';
            const aliyunRedirect = backdrop.querySelector('#bkAliyunRedirect')?.value.trim() || 'http://localhost';
            const aliyunRefreshInput = backdrop.querySelector('#bkAliyunRefreshToken')?.value.trim() || '';
            const baiduClientId = backdrop.querySelector('#bkBaiduClientId')?.value.trim() || '';
            const baiduClientSecret = backdrop.querySelector('#bkBaiduClientSecret')?.value || '';
            const baiduAppPath = backdrop.querySelector('#bkBaiduAppPath')?.value.trim() || '/apps/zhenku';
            const baiduRoot = backdrop.querySelector('#bkBaiduRoot')?.value.trim() || 'Zhenku';
            const baiduRedirect = backdrop.querySelector('#bkBaiduRedirect')?.value.trim() || 'http://localhost';
            const baiduRefreshInput = backdrop.querySelector('#bkBaiduRefreshToken')?.value.trim() || '';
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
            } else if (isOnedrive) {
              if (!onedriveClientId) {
                errorBox.textContent = '请填写 Azure 应用 client_id';
                errorBox.style.display = 'block';
                return false;
              }
              if (!oneDriveTokens.refreshToken) {
                errorBox.textContent = '请先点击“连接 OneDrive”完成设备代码授权';
                errorBox.style.display = 'block';
                return false;
              }
              if (isEdit && !oneDriveReconnected && backend.config?.clientId
                && backend.config.clientId !== onedriveClientId) {
                errorBox.textContent = 'client_id 已变更，请重新点击“连接 OneDrive”完成授权';
                errorBox.style.display = 'block';
                return false;
              }
            } else if (isGoogleDrive) {
              if (!googleClientId) {
                errorBox.textContent = '请填写 Google OAuth client_id';
                errorBox.style.display = 'block';
                return false;
              }
              if (!googleClientSecret) {
                errorBox.textContent = '请填写 Google OAuth client_secret';
                errorBox.style.display = 'block';
                return false;
              }
              if (!(googleRefreshInput || googleTokens.refreshToken)) {
                errorBox.textContent = '请先生成授权链接并用授权码换取令牌，或手动粘贴 refresh_token';
                errorBox.style.display = 'block';
                return false;
              }
              if (isEdit && !googleReconnected && backend.config?.clientId
                && backend.config.clientId !== googleClientId) {
                errorBox.textContent = 'client_id 已变更，请重新用授权码换取令牌';
                errorBox.style.display = 'block';
                return false;
              }
            } else if (isPan123) {
              if (!pan123ClientId) {
                errorBox.textContent = '请填写 123 云盘开放平台 clientID';
                errorBox.style.display = 'block';
                return false;
              }
              if (!pan123ClientSecret) {
                errorBox.textContent = '请填写 123 云盘开放平台 clientSecret';
                errorBox.style.display = 'block';
                return false;
              }
            } else if (isAliyunDrive) {
              if (!aliyunClientId) {
                errorBox.textContent = '请填写阿里云盘 client_id';
                errorBox.style.display = 'block';
                return false;
              }
              if (!aliyunClientSecret) {
                errorBox.textContent = '请填写阿里云盘 client_secret';
                errorBox.style.display = 'block';
                return false;
              }
              if (!(aliyunRefreshInput || aliyunTokens.refreshToken)) {
                errorBox.textContent = '请先生成授权链接并用授权码换取令牌，或手动粘贴 refresh_token';
                errorBox.style.display = 'block';
                return false;
              }
              if (isEdit && !aliyunReconnected && backend.config?.clientId
                && backend.config.clientId !== aliyunClientId) {
                errorBox.textContent = 'client_id 已变更，请重新用授权码换取令牌';
                errorBox.style.display = 'block';
                return false;
              }
            } else if (isBaiduDrive) {
              if (!baiduClientId) {
                errorBox.textContent = '请填写百度网盘 API Key';
                errorBox.style.display = 'block';
                return false;
              }
              if (!baiduClientSecret) {
                errorBox.textContent = '请填写百度网盘 Secret Key';
                errorBox.style.display = 'block';
                return false;
              }
              if (!/^\/apps\/[^/]+/.test(baiduAppPath)) {
                errorBox.textContent = '应用目录必须以 /apps/ 开头，例如 /apps/zhenku';
                errorBox.style.display = 'block';
                return false;
              }
              if (!(baiduRefreshInput || baiduTokens.refreshToken)) {
                errorBox.textContent = '请先生成授权链接并用授权码换取令牌，或手动粘贴 refresh_token';
                errorBox.style.display = 'block';
                return false;
              }
              if (isEdit && !baiduReconnected && backend.config?.clientId
                && backend.config.clientId !== baiduClientId) {
                errorBox.textContent = 'API Key 已变更，请重新用授权码换取令牌';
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
              const googleRefreshToken = googleRefreshInput || googleTokens.refreshToken;
              const manualGoogleToken = !googleReconnected
                && googleRefreshToken !== (backend.config?.refreshToken || '');
              const googleAccessToken = manualGoogleToken ? '' : (googleTokens.accessToken || '');
              const googleExpiresAt = manualGoogleToken ? 0 : (googleTokens.expiresAt || 0);
              const panCredentialsChanged = isEdit && (
                backend.config?.clientId !== pan123ClientId
                || backend.config?.clientSecret !== pan123ClientSecret
              );
              const aliyunRefreshToken = aliyunRefreshInput || aliyunTokens.refreshToken;
              const manualAliyunToken = !aliyunReconnected
                && aliyunRefreshToken !== (backend.config?.refreshToken || '');
              const aliyunAccessToken = manualAliyunToken ? '' : (aliyunTokens.accessToken || '');
              const aliyunExpiresAt = manualAliyunToken ? 0 : (aliyunTokens.expiresAt || 0);
              const baiduRefreshToken = baiduRefreshInput || baiduTokens.refreshToken;
              const manualBaiduToken = !baiduReconnected
                && baiduRefreshToken !== (backend.config?.refreshToken || '');
              const baiduAccessToken = manualBaiduToken ? '' : (baiduTokens.accessToken || '');
              const baiduExpiresAt = manualBaiduToken ? 0 : (baiduTokens.expiresAt || 0);
              const config = isWebdav
                ? { url, username, password }
                : isOnedrive
                  ? {
                    clientId: onedriveClientId,
                    tenant: onedriveTenant,
                    rootPath: onedriveRoot,
                    accessToken: oneDriveTokens.accessToken,
                    refreshToken: oneDriveTokens.refreshToken,
                    expiresAt: oneDriveTokens.expiresAt,
                    account: oneDriveTokens.account || ''
                  }
                  : isGoogleDrive
                    ? {
                      clientId: googleClientId,
                      clientSecret: googleClientSecret,
                      refreshToken: googleRefreshToken,
                      accessToken: googleAccessToken,
                      expiresAt: googleExpiresAt,
                      rootFolderName: googleRoot,
                      scope: googleScope,
                      redirectUri: googleRedirect
                    }
                    : isPan123
                      ? {
                        clientId: pan123ClientId,
                        clientSecret: pan123ClientSecret,
                        rootFolderName: pan123Root,
                        accessToken: panCredentialsChanged ? '' : (backend.config?.accessToken || ''),
                        expiresAt: panCredentialsChanged ? 0 : (Number(backend.config?.expiresAt) || 0)
                      }
                      : isAliyunDrive
                        ? {
                          clientId: aliyunClientId,
                          clientSecret: aliyunClientSecret,
                          refreshToken: aliyunRefreshToken,
                          accessToken: aliyunAccessToken,
                          expiresAt: aliyunExpiresAt,
                          rootFolderName: aliyunRoot,
                          redirectUri: aliyunRedirect,
                          scope: ALIYUN_DRIVE_SCOPE,
                          driveId: backend.config?.clientId === aliyunClientId
                            ? (backend.config?.driveId || '')
                            : ''
                        }
                        : isBaiduDrive
                          ? {
                            clientId: baiduClientId,
                            clientSecret: baiduClientSecret,
                            refreshToken: baiduRefreshToken,
                            accessToken: baiduAccessToken,
                            expiresAt: baiduExpiresAt,
                            appPath: baiduAppPath,
                            rootFolderName: baiduRoot,
                            redirectUri: baiduRedirect,
                            scope: BAIDU_DRIVE_SCOPE
                          }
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
  root.querySelector('#addOnedriveButton')?.addEventListener('click', () => openBackendModal(null, drawBackends, 'onedrive'));
  root.querySelector('#addGoogleDriveButton')?.addEventListener('click', () => openBackendModal(null, drawBackends, 'google-drive'));
  root.querySelector('#addPan123Button')?.addEventListener('click', () => openBackendModal(null, drawBackends, 'pan123'));
  root.querySelector('#addAliyunDriveButton')?.addEventListener('click', () => openBackendModal(null, drawBackends, 'aliyun-drive'));
  root.querySelector('#addBaiduDriveButton')?.addEventListener('click', () => openBackendModal(null, drawBackends, 'baidu-drive'));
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
