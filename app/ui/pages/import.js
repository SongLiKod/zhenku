import { on } from '../../bus.js';
import {
  addFiles,
  startImport,
  stopImport,
  removeFile,
  clearFinished,
  getImportItems,
  importSnapshot,
  isImporting
} from '../../services/import-queue.js';
import { getSettings } from '../../services/settings.js';
import { getBackends } from '../../services/backends.js';
import { securityState } from '../../services/security.js';
import { generateDemoImage, generateDemoVideo, probeFile } from '../../core/metadata.js';
import { ensureUnlocked } from '../../ui/key-dialogs.js';
import {
  debounce,
  escapeHtml,
  formatBytes,
  formatDuration,
  kindFromMime
} from '../../utils.js';
import { pageHead, toast } from '../../ui/components.js';
import { icon } from '../../ui/icons.js';
import { navigate } from '../../ui/router.js';

const state = {
  mode: 'custom',
  encrypted: false,
  backendId: 'local'
};

export async function render(root, params = {}) {
  const settings = getSettings();
  const backends = getBackends();
  state.mode = settings.defaultMode;
  state.encrypted = settings.defaultEncrypted;
  state.backendId = backends.some((backend) => backend.id === settings.defaultBackendId)
    ? settings.defaultBackendId
    : backends[0]?.id || 'local';

  root.innerHTML = `
    ${pageHead({
      eyebrow: 'BACKUP PIPELINE',
      title: '导入与备份',
      sub: '选择素材，决定切片模式与加密策略。切片只做无损字节搬运，不重编码、不降低画质。',
      actions: `<button class="btn ghost" id="demoButton">${icon('sparkles')}生成演示素材</button>`
    })}
    <div class="import-grid">
      <div class="import-stack">
        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('upload')}选择素材</div>
              <div class="card-sub">支持图片、视频、音频；可拖拽到下方区域批量添加</div>
            </div>
            <span class="badge outline" id="fileCountBadge">0 项</span>
          </div>
          <div class="card-body">
            <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="选择或拖入文件">
              <div class="dropzone-icon">${icon('cloudUpload', 26)}</div>
              <div class="dropzone-title">拖入文件，或点击选择</div>
              <div class="dropzone-desc">图片原图直传；视频按分片保存；音频同样支持加密</div>
              <div class="dropzone-actions">
                <button class="btn primary" id="pickFiles" type="button">${icon('folder')}选择文件</button>
                <button class="btn" id="pickDemo" type="button">${icon('sparkles')}生成演示视频</button>
              </div>
            </div>
            <input type="file" id="fileInput" multiple accept="image/*,video/*,audio/*" hidden />
            <div class="file-list" id="fileList" style="margin-top:14px"></div>
          </div>
        </section>

        <section class="card" id="queueCard" hidden>
          <div class="card-head">
            <div>
              <div class="card-title">${icon('gauge')}处理队列</div>
              <div class="card-sub" id="queueSummary">等待开始</div>
            </div>
            <div class="btn-row">
              <button class="btn sm ghost" id="clearFinished" hidden>${icon('check')}清空已完成</button>
            </div>
          </div>
          <div class="card-body">
            <div class="queue-list" id="queueList"></div>
          </div>
        </section>
      </div>

      <div class="import-stack">
        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('layers')}切片模式</div>
              <div class="card-sub">每条媒体只能选择一种方案</div>
            </div>
          </div>
          <div class="card-body">
            <div class="mode-grid" id="modeGrid">
              <button class="mode-card" data-mode="custom" type="button">
                <span class="mode-radio"></span>
                <span class="mode-card-head"><span class="mode-icon">${icon('package', 14)}</span><span class="mode-title">模式 A · 自定义分片</span></span>
                <span class="mode-desc">原始字节无损分片，兼容性最好；播放端按索引重组，支持加密。</span>
                <span class="mode-tags"><span class="badge accent">推荐加密</span><span class="badge outline">兼容广</span></span>
              </button>
              <button class="mode-card" data-mode="hls" type="button">
                <span class="mode-radio"></span>
                <span class="mode-card-head"><span class="mode-icon">${icon('playCircle', 14)}</span><span class="mode-title">模式 B · HLS 切片</span></span>
                <span class="mode-desc">生成 m3u8 风格索引，适合 H.264/H.265 MP4 与成熟播放器体验。</span>
                <span class="mode-tags"><span class="badge outline">流式友好</span><span class="badge outline">演示封装</span></span>
              </button>
            </div>
            <div class="hint-box" id="modeHint" style="margin-top:12px"></div>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('shield')}加密与密钥</div>
              <div class="card-sub">逐媒体可选，密钥不上传云端</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="encryptToggle" ${state.encrypted ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="card-body">
            <div id="securityHint"></div>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('server')}存储后端</div>
              <div class="card-sub">上传逻辑通过统一适配器接入</div>
            </div>
          </div>
          <div class="card-body">
            <select class="select" id="backendSelect">
              ${backends.map((backend) => `<option value="${backend.id}" ${backend.id === state.backendId ? 'selected' : ''}>${escapeHtml(backend.name)} · ${escapeHtml(backend.type)}</option>`).join('')}
            </select>
            <div class="field-desc" id="backendHint" style="margin-top:8px"></div>
            <button class="btn sm ghost" id="manageBackends" style="margin-top:8px">${icon('settings', 13)}管理存储后端</button>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">${icon('zap')}备份摘要</div>
            </div>
          </div>
          <div class="card-body">
            <div class="info-list" id="summaryList"></div>
            <button class="btn primary block lg" id="startButton" style="margin-top:14px">${icon('zap')}开始备份</button>
            <button class="btn danger block" id="stopButton" style="margin-top:8px" hidden>${icon('stopCircle')}停止当前任务</button>
            <div class="hint-box" style="margin-top:12px">${icon('info', 16)}<div id="summaryHint">分片大小与并发数可在设置中调整。</div></div>
          </div>
        </section>
      </div>
    </div>
  `;

  const dropzone = root.querySelector('#dropzone');
  const fileInput = root.querySelector('#fileInput');
  const fileList = root.querySelector('#fileList');
  const fileCountBadge = root.querySelector('#fileCountBadge');
  const queueCard = root.querySelector('#queueCard');
  const queueList = root.querySelector('#queueList');
  const queueSummary = root.querySelector('#queueSummary');
  const clearButton = root.querySelector('#clearFinished');
  const startButton = root.querySelector('#startButton');
  const stopButton = root.querySelector('#stopButton');
  const securityHint = root.querySelector('#securityHint');
  const backendSelect = root.querySelector('#backendSelect');
  const backendHint = root.querySelector('#backendHint');
  const summaryList = root.querySelector('#summaryList');
  const summaryHint = root.querySelector('#summaryHint');
  const modeHint = root.querySelector('#modeHint');
  const encryptToggle = root.querySelector('#encryptToggle');
  const thumbUrls = new Map();
  let demoBusy = false;

  function probeLimit() {
    return 20;
  }

  async function probeItem(item) {
    if (item.probe || item.probing) return;
    item.probing = true;
    try {
      item.probe = await probeFile(item.file);
    } finally {
      item.probing = false;
      drawFiles();
      drawSummary();
    }
  }

  function thumbFor(item) {
    if (thumbUrls.has(item.id)) return thumbUrls.get(item.id);
    const kind = kindFromMime(item.file.type, item.file.name);
    if (kind !== 'image') return null;
    const url = URL.createObjectURL(item.file);
    thumbUrls.set(item.id, url);
    return url;
  }

  function drawFiles() {
    const items = getImportItems();
    const pendingCount = items.filter((item) => ['queued', 'error', 'cancelled'].includes(item.status)).length;
    fileCountBadge.textContent = `${items.length} 项`;

    if (!items.length) {
      fileList.innerHTML = `<div class="field-desc" style="padding:6px 2px">尚未选择文件。添加后会在这里显示大小、时长与预估分片数。</div>`;
      return;
    }

    fileList.innerHTML = items.map((item) => {
      const probe = item.probe;
      const thumb = thumbFor(item);
      const kind = kindFromMime(item.file.type, item.file.name);
      const metaBits = [formatBytes(item.size)];
      if (probe?.durationSec) metaBits.push(formatDuration(probe.durationSec));
      if (probe?.width && probe?.height) metaBits.push(`${probe.width}×${probe.height}`);
      metaBits.push(`${Math.max(1, Math.ceil(item.size / (getSettings().segmentSizeMB * 1024 * 1024)))} 片`);
      const disabled = isImporting() ? 'disabled' : '';
      return `
        <div class="file-item">
          <div class="file-thumb">${thumb ? `<img src="${thumb}" alt="" />` : icon(kind === 'video' ? 'video' : kind === 'audio' ? 'music' : 'image', 18)}</div>
          <div class="file-info">
            <div class="file-name truncate">${escapeHtml(item.name)}</div>
            <div class="file-meta">${metaBits.map(escapeHtml).join(' · ')}${probe?.probeNote ? ` · ${escapeHtml(probe.probeNote)}` : ''}</div>
          </div>
          <button class="file-remove" data-remove="${item.id}" title="移除" ${disabled}>${icon('x', 14)}</button>
        </div>
      `;
    }).join('');

    fileList.querySelectorAll('[data-remove]').forEach((button) => {
      button.addEventListener('click', () => {
        const item = getImportItems().find((entry) => entry.id === button.dataset.remove);
        if (item) {
          const url = thumbUrls.get(item.id);
          if (url) {
            URL.revokeObjectURL(url);
            thumbUrls.delete(item.id);
          }
        }
        removeFile(button.dataset.remove);
      });
    });

    for (const item of items) {
      if (!item.probe && !item.probing && !['done', 'processing'].includes(item.status)) probeItem(item);
    }

    if (pendingCount === 0 && items.length) {
      startButton.classList.add('disabled');
    } else {
      startButton.classList.remove('disabled');
    }
  }

  function drawSummary() {
    const items = getImportItems();
    const settings = getSettings();
    const pending = items.filter((item) => ['queued', 'error', 'cancelled'].includes(item.status));
    const totalBytes = pending.reduce((sum, item) => sum + item.size, 0);
    const estimated = pending.reduce((sum, item) => sum + Math.max(1, Math.ceil(item.size / (settings.segmentSizeMB * 1024 * 1024))), 0);
    const backend = backends.find((entry) => entry.id === backendSelect.value) || backends[0];

    summaryList.innerHTML = `
      <div class="info-row"><span class="info-key">待处理</span><span class="info-val">${pending.length} 项</span></div>
      <div class="info-row"><span class="info-key">总大小</span><span class="info-val">${formatBytes(totalBytes)}</span></div>
      <div class="info-row"><span class="info-key">预估分片</span><span class="info-val">${estimated} 片</span></div>
      <div class="info-row"><span class="info-key">单片上限</span><span class="info-val">${settings.segmentSizeMB} MB</span></div>
      <div class="info-row"><span class="info-key">切片模式</span><span class="info-val">${state.mode === 'hls' ? '模式 B · HLS' : '模式 A · 自定义'}</span></div>
      <div class="info-row"><span class="info-key">加密</span><span class="info-val">${state.encrypted ? '开启' : '关闭'}</span></div>
      <div class="info-row"><span class="info-key">目标后端</span><span class="info-val">${escapeHtml(backend?.name || '未选择')}</span></div>
    `;
    startButton.innerHTML = `${icon('zap')}${isImporting() ? '正在处理…' : `开始备份${pending.length ? `（${pending.length} 项）` : ''}`}`;
    startButton.disabled = isImporting() || pending.length === 0;
    stopButton.hidden = !isImporting();
    summaryHint.textContent = state.mode === 'hls'
      ? '浏览器无法执行 FFmpeg TS 封装，当前以字节无损切片 + HLS 风格索引演示；真实 HLS 请使用桌面/移动端引擎。'
      : '分片大小与并发数可在设置中调整；备份成功后可在线播放或导出原文件。';
  }

  function drawMode() {
    root.querySelectorAll('[data-mode]').forEach((card) => card.classList.toggle('active', card.dataset.mode === state.mode));
    modeHint.innerHTML = state.mode === 'hls'
      ? `${icon('alert', 16)}<div>模式 B 适合 H.264/H.265 MP4。Web 演示版会生成 m3u8 索引与分片清单，但播放仍由客户端解密重组，不等同于标准 HLS 播放。</div>`
      : `${icon('sparkles', 16)}<div>模式 A 对容器与编码几乎无要求，适合需要强私有加密与最大兼容性的素材。</div>`;
    drawSummary();
  }

  function drawSecurity() {
    const security = securityState();
    if (!state.encrypted) {
      securityHint.innerHTML = `<div class="hint-box">${icon('info', 16)}<div>当前不加密。分片以原始编码字节保存，可获得最大兼容性；敏感素材建议开启加密。</div></div>`;
    } else if (!security.configured) {
      securityHint.innerHTML = `<div class="warn-box">${icon('key', 16)}<div>尚未创建主密钥。开始备份时会引导你设置口令；密钥不会上传到任何存储后端。</div></div>`;
    } else if (!security.unlocked) {
      securityHint.innerHTML = `<div class="warn-box">${icon('lock', 16)}<div>密钥已锁定（指纹 ${escapeHtml(security.fingerprint)}）。开始前需要输入口令解锁。</div></div>`;
    } else {
      securityHint.innerHTML = `<div class="info-box">${icon('shield', 16)}<div>加密已就绪：XChaCha20-Poly1305，每个分片独立 nonce，认证标签与 SHA-256 双重校验。指纹 <span class="fingerprint">${escapeHtml(security.fingerprint)}</span></div></div>`;
    }
    drawSummary();
  }

  function drawBackendHint() {
    const backend = backends.find((entry) => entry.id === backendSelect.value);
    if (!backend) {
      backendHint.textContent = '未找到后端';
      return;
    }
    backendHint.textContent = backend.type === 'yike'
      ? (backend.config?.token ? '一刻相册：已配置授权令牌（演示适配器，不会发起真实网络请求）' : '一刻相册：缺少授权令牌，请先在设置中补充，否则上传会失败')
      : '本机存储：分片写入浏览器 IndexedDB 沙盒，离线可用，但不具备跨设备访问能力。';
  }

  function queueStatus(item) {
    if (item.status === 'processing') return `<span class="spin-inline"></span> ${escapeHtml(item.phase || '处理中')}`;
    if (item.status === 'uploading') return `<span class="spin-inline"></span> ${escapeHtml(item.phase || '上传中')}`;
    if (item.status === 'done') return '已完成';
    if (item.status === 'error') return '失败';
    if (item.status === 'ready') return '待上传';
    if (item.status === 'cancelled') return '已取消';
    return '等待处理';
  }

  function drawQueue() {
    const snapshot = importSnapshot();
    const items = snapshot.items;
    const active = items.filter((item) => ['processing', 'uploading'].includes(item.status)).length;
    const done = items.filter((item) => item.status === 'done').length;
    const failed = items.filter((item) => item.status === 'error').length;
    queueCard.hidden = items.length === 0;
    clearButton.hidden = !items.some((item) => ['done', 'error'].includes(item.status));

    queueSummary.textContent = items.length
      ? `${active ? `${active} 项进行中 · ` : ''}${done} 完成 · ${failed} 失败`
      : '等待开始';

    queueList.innerHTML = items.map((item) => {
      const percent = item.status === 'uploading' ? (item.uploadPercent || 0) : (item.progress || 0);
      const uploadInfo = item.status === 'uploading' ? ` · 上传 ${item.uploadPercent || 0}%` : '';
      return `
        <div class="queue-item ${item.status === 'done' ? 'done' : item.status === 'error' ? 'err' : ''}">
          <div class="queue-head">
            <span class="queue-name truncate">${escapeHtml(item.name)}</span>
            <span class="queue-status">${queueStatus(item)}${uploadInfo}</span>
          </div>
          <div class="progress"><i style="width:${Math.max(2, Math.min(100, percent))}%"></i></div>
          <div class="queue-sub">
            <span>${escapeHtml(item.error || item.phase || '')}</span>
            <span>${Math.round(percent)}%</span>
          </div>
          ${item.status === 'done' && item.mediaId ? `<button class="btn sm ghost" data-open-media="${item.mediaId}" style="margin-top:5px">${icon('playCircle', 13)}查看详情</button>` : ''}
        </div>
      `;
    }).join('');

    queueList.querySelectorAll('[data-open-media]').forEach((button) => {
      button.addEventListener('click', () => navigate(`/media/${button.dataset.openMedia}`));
    });
  }

  function addAndProbe(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const added = addFiles(list);
    if (!added.length) {
      toast('没有可添加的新文件（可能已在列表中）', { type: 'warn' });
    }
    drawFiles();
    drawSummary();
    for (const item of added.slice(0, probeLimit())) probeItem(item);
  }

  async function generateDemo() {
    if (demoBusy) return;
    demoBusy = true;
    const demoButton = root.querySelector('#demoButton');
    const pickDemo = root.querySelector('#pickDemo');
    for (const button of [demoButton, pickDemo]) {
      if (button) {
        button.disabled = true;
        button.dataset.previous = button.innerHTML;
        button.innerHTML = `<span class="spinner" style="width:14px;height:14px"></span>生成中…`;
      }
    }
    try {
      const video = await generateDemoVideo(4);
      addAndProbe([video]);
      try {
        const image = await generateDemoImage();
        addAndProbe([image]);
      } catch {
        /* 图片失败不影响视频 */
      }
      toast('演示素材已加入队列，点击「开始备份」体验完整流程', { type: 'ok', title: '演示素材已生成' });
    } catch (error) {
      toast(error.message, { type: 'err', title: '生成失败' });
    } finally {
      demoBusy = false;
      for (const button of [demoButton, pickDemo]) {
        if (button) {
          button.disabled = false;
          if (button.dataset.previous) button.innerHTML = button.dataset.previous;
        }
      }
    }
  }

  /* 事件绑定 */
  const openPicker = () => fileInput.click();
  dropzone.addEventListener('click', openPicker);
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPicker();
    }
  });
  root.querySelector('#pickFiles')?.addEventListener('click', (event) => {
    event.stopPropagation();
    openPicker();
  });
  root.querySelector('#pickDemo')?.addEventListener('click', (event) => {
    event.stopPropagation();
    generateDemo();
  });
  root.querySelector('#demoButton')?.addEventListener('click', generateDemo);
  fileInput.addEventListener('change', () => {
    addAndProbe(fileInput.files);
    fileInput.value = '';
  });

  let dragDepth = 0;
  const onDragEnter = (event) => {
    event.preventDefault();
    dragDepth++;
    dropzone.classList.add('dragover');
  };
  const onDragOver = (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropzone.classList.remove('dragover');
  };
  const onDrop = (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropzone.classList.remove('dragover');
    const files = [...(event.dataTransfer?.files || [])].filter((file) => {
      const kind = kindFromMime(file.type, file.name);
      return kind !== 'file';
    });
    if (!files.length) {
      toast('仅支持图片、视频与音频文件', { type: 'warn' });
      return;
    }
    addAndProbe(files);
  };
  dropzone.addEventListener('dragenter', onDragEnter);
  dropzone.addEventListener('dragover', onDragOver);
  dropzone.addEventListener('dragleave', onDragLeave);
  dropzone.addEventListener('drop', onDrop);

  root.querySelector('#modeGrid')?.addEventListener('click', (event) => {
    const card = event.target.closest('[data-mode]');
    if (!card) return;
    state.mode = card.dataset.mode;
    drawMode();
  });

  encryptToggle?.addEventListener('change', () => {
    state.encrypted = encryptToggle.checked;
    drawSecurity();
  });

  backendSelect?.addEventListener('change', () => {
    state.backendId = backendSelect.value;
    drawBackendHint();
    drawSummary();
  });

  root.querySelector('#manageBackends')?.addEventListener('click', () => navigate('/settings?section=backends'));

  startButton.addEventListener('click', async () => {
    const pending = getImportItems().filter((item) => ['queued', 'error', 'cancelled'].includes(item.status));
    if (!pending.length) {
      toast('请先添加待处理的文件', { type: 'warn' });
      return;
    }
    if (state.encrypted) {
      const unlocked = await ensureUnlocked('开始加密备份前需要主密钥');
      if (!unlocked) return;
    }
    state.backendId = backendSelect.value;
    try {
      startButton.disabled = true;
      await startImport({
        mode: state.mode,
        encrypted: state.encrypted,
        backendId: state.backendId
      });
    } catch (error) {
      toast(error.message, { type: 'err', title: '无法开始备份' });
      startButton.disabled = false;
    }
    drawFiles();
    drawSummary();
    drawQueue();
  });

  stopButton.addEventListener('click', () => {
    stopImport();
    toast('已请求停止，当前任务结束后队列将不再继续', { type: 'warn' });
  });

  clearButton.addEventListener('click', () => {
    clearFinished();
    drawFiles();
    drawSummary();
    drawQueue();
  });

  const refreshUi = debounce(() => {
    drawFiles();
    drawQueue();
    drawSummary();
  }, 160);
  const offImport = on('import:update', refreshUi);
  const offUpload = on('upload:update', refreshUi);
  const offSecurity = on('security', drawSecurity);
  const offFinished = on('import:finished', ({ success, failed }) => {
    toast(`成功 ${success} 项${failed ? `，失败 ${failed} 项` : ''}`, {
      type: failed ? 'warn' : 'ok',
      title: '导入队列已结束'
    });
    drawFiles();
    drawQueue();
    drawSummary();
  });

  drawFiles();
  drawMode();
  drawSecurity();
  drawBackendHint();
  drawQueue();
  drawSummary();

  if (params.demo === '1') {
    setTimeout(generateDemo, 200);
  }

  return () => {
    dropzone.removeEventListener('dragenter', onDragEnter);
    dropzone.removeEventListener('dragover', onDragOver);
    dropzone.removeEventListener('dragleave', onDragLeave);
    dropzone.removeEventListener('drop', onDrop);
    offImport();
    offUpload();
    offSecurity();
    offFinished();
    for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
    thumbUrls.clear();
  };
}
