import { escapeHtml, formatBytes, formatDuration, formatDate, relativeTime } from '../utils.js';
import { icon } from './icons.js';

/* ---------------- toast ---------------- */

export function toast(message, options = {}) {
  const { type = 'info', title = '', duration = 3800 } = options;
  const root = document.getElementById('toastRoot');
  if (!root) return;
  const element = document.createElement('div');
  const iconName = type === 'ok' ? 'checkCircle' : type === 'err' ? 'alert' : type === 'warn' ? 'alert' : 'info';
  element.className = `toast ${type}`;
  element.innerHTML = `${icon(iconName)}<div>${title ? `<strong>${escapeHtml(title)}</strong>` : ''}<span>${escapeHtml(message)}</span></div>`;
  root.appendChild(element);
  const remove = () => {
    element.classList.add('out');
    setTimeout(() => element.remove(), 220);
  };
  const timer = setTimeout(remove, duration);
  element.addEventListener('click', () => {
    clearTimeout(timer);
    remove();
  });
}

/* ---------------- modal ---------------- */

let escapeHandler = null;

export function openModal(options = {}) {
  const {
    title = '',
    sub = '',
    body = '',
    size = '',
    actions = [],
    onMount = null,
    closeOnBackdrop = true,
    onClose = null
  } = options;

  const root = document.getElementById('modalRoot');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const actionHtml = actions
    .map((action, index) => `<button class="btn ${action.variant || ''}" data-action="${index}" ${action.disabled ? 'disabled' : ''}>${action.icon ? icon(action.icon) : ''}${escapeHtml(action.label)}</button>`)
    .join('');

  backdrop.innerHTML = `
    <div class="modal ${size}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <div class="modal-head">
        <div>
          <div class="modal-title">${escapeHtml(title)}</div>
          ${sub ? `<div class="modal-sub">${escapeHtml(sub)}</div>` : ''}
        </div>
        <button class="modal-close" data-modal-close aria-label="关闭">${icon('x')}</button>
      </div>
      <div class="modal-body">${body}</div>
      ${actions.length ? `<div class="modal-foot">${actionHtml}</div>` : ''}
    </div>
  `;

  root.appendChild(backdrop);
  document.body.style.overflow = 'hidden';

  let closed = false;
  const close = (result = null) => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    if (!root.children.length) document.body.style.overflow = '';
    document.removeEventListener('keydown', escapeHandler);
    onClose?.(result);
  };

  escapeHandler = (event) => {
    if (event.key === 'Escape') close(null);
  };
  document.addEventListener('keydown', escapeHandler);

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop && closeOnBackdrop) close(null);
  });
  backdrop.querySelector('[data-modal-close]')?.addEventListener('click', () => close(null));

  actions.forEach((action, index) => {
    const button = backdrop.querySelector(`[data-action="${index}"]`);
    if (!button) return;
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      if (!action.onClick) {
        close();
        return;
      }
      const keepOpen = action.keepOpen !== false;
      const previous = button.innerHTML;
      try {
        button.disabled = true;
        button.innerHTML = `<span class="spinner" style="width:14px;height:14px"></span>${escapeHtml(action.label)}`;
        const result = await action.onClick(close, backdrop);
        if (result === false) {
          button.disabled = false;
          button.innerHTML = previous;
          return;
        }
        if (keepOpen) close(result);
      } catch (error) {
        button.disabled = false;
        button.innerHTML = previous;
        toast(error.message || String(error), { type: 'err', title: action.label + '失败' });
      }
    });
  });

  onMount?.(backdrop, close);
  const focusable = backdrop.querySelector('input, textarea, select, button:not([data-modal-close])');
  setTimeout(() => focusable?.focus(), 40);
  return { element: backdrop, close };
}

export function confirmDialog(options = {}) {
  const {
    title = '请确认',
    message = '',
    confirmText = '确认',
    cancelText = '取消',
    danger = false
  } = options;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const modal = openModal({
      title,
      body: `<div style="font-size:12.5px;color:var(--text-2);line-height:1.75">${escapeHtml(message)}</div>`,
      size: 'slim',
      actions: [
        { label: cancelText, onClick: () => finish(false) },
        { label: confirmText, variant: danger ? 'danger' : 'primary', onClick: () => finish(true) }
      ],
      onClose: () => finish(false)
    });
    modal.element.querySelector('.modal-foot').style.justifyContent = 'flex-end';
  });
}

/* ---------------- page helpers ---------------- */

export function pageHead({ eyebrow = '', title = '', sub = '', actions = '' } = {}) {
  return `
    <div class="page-head">
      <div>
        ${eyebrow ? `<div class="page-eyebrow">${icon('sparkles', 13)}${escapeHtml(eyebrow)}</div>` : ''}
        <h1 class="page-title">${escapeHtml(title)}</h1>
        ${sub ? `<p class="page-sub">${escapeHtml(sub)}</p>` : ''}
      </div>
      ${actions ? `<div class="page-actions">${actions}</div>` : ''}
    </div>
  `;
}

export function emptyState({ iconName = 'film', title, desc, actions = '' }) {
  return `
    <div class="empty">
      <div class="empty-icon">${icon(iconName, 28)}</div>
      <div class="empty-title">${escapeHtml(title)}</div>
      <div class="empty-desc">${escapeHtml(desc)}</div>
      ${actions ? `<div class="btn-row">${actions}</div>` : ''}
    </div>
  `;
}

export function mediaStatusBadge(media) {
  const map = {
    ready: ['待上传', 'accent'],
    uploading: ['上传中', 'warn'],
    partial: ['部分上传', 'warn'],
    failed: ['上传失败', 'err'],
    uploaded: ['已上传', 'ok'],
    slicing: ['处理中', 'accent']
  };
  const [label, tone] = map[media.status] || ['未知', ''];
  const spin = media.status === 'uploading' ? '<span class="spin-inline"></span>' : '';
  return `<span class="badge ${tone}">${spin}${escapeHtml(label)}</span>`;
}

export function modeBadge(mode) {
  return `<span class="badge outline">${mode === 'hls' ? '模式 B · HLS' : '模式 A · 分片'}</span>`;
}

export function kindLabel(kind) {
  return { image: '图片', video: '视频', audio: '音频', file: '文件' }[kind] || '文件';
}

export function kindIcon(kind) {
  return { image: 'image', video: 'video', audio: 'music', file: 'file' }[kind] || 'file';
}

export function mediaMetaLine(media) {
  const bits = [kindLabel(media.kind), formatBytes(media.sizeBytes)];
  if (media.durationSec) bits.push(formatDuration(media.durationSec));
  if (media.width && media.height) bits.push(`${media.width}×${media.height}`);
  return bits.map(escapeHtml).join(' · ');
}

export function statCard({ label, value, unit = '', iconName = 'film' }) {
  return `
    <div class="stat-card">
      <div class="stat-value">${escapeHtml(value)}${unit ? `<small>${escapeHtml(unit)}</small>` : ''}</div>
      <div class="stat-label">${icon(iconName, 12)}${escapeHtml(label)}</div>
    </div>
  `;
}

export function infoRow(key, value, options = {}) {
  const html = options.html ? value : escapeHtml(value);
  return `<div class="info-row"><span class="info-key">${escapeHtml(key)}</span><span class="info-val ${options.className || ''}">${html}</span></div>`;
}

export function mediaCard(media) {
  const locked = media.encrypted;
  return `
    <article class="media-card" data-media-id="${media.id}" tabindex="0" role="button" aria-label="${escapeHtml(media.fileName)}">
      <div class="media-poster" data-poster="${media.id}">
        <div class="poster-placeholder">${icon(kindIcon(media.kind), 30)}</div>
        <div class="media-badges">
          ${modeBadge(media.mode)}
          ${media.status !== 'uploaded' ? mediaStatusBadge(media) : ''}
        </div>
        ${locked ? `<div class="media-lock">${icon('lock', 13)}</div>` : ''}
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

export function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  document.execCommand('copy');
  area.remove();
  return Promise.resolve();
}

export function setButtonBusy(button, busy, label = '处理中') {
  if (!button) return;
  if (busy) {
    button.dataset.previous = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" style="width:14px;height:14px"></span>${escapeHtml(label)}`;
  } else {
    button.disabled = false;
    if (button.dataset.previous) button.innerHTML = button.dataset.previous;
  }
}

export function formatManifestJson(manifest) {
  return JSON.stringify(manifest, null, 2);
}

export function statusTextForMedia(media) {
  return {
    ready: '待上传',
    uploading: '上传中',
    partial: '部分上传',
    failed: '上传失败',
    uploaded: '已上传',
    slicing: '处理中'
  }[media.status] || media.status;
}

export { formatBytes, formatDuration, formatDate, relativeTime };
