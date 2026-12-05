import { icon } from './icons.js';

let overlay = null;
let overlayKeyHandler = null;

/** 关闭图片全屏灯箱。 */
export function closeImageLightbox() {
  if (!overlay) return;
  if (overlayKeyHandler) document.removeEventListener('keydown', overlayKeyHandler);
  overlayKeyHandler = null;
  overlay.remove();
  overlay = null;
  document.body.classList.remove('image-lightbox-open');
}

/**
 * 打开图片全屏灯箱。使用 fixed 覆盖层，不依赖浏览器 Fullscreen API，
 * 因此在 Tauri Android WebView / 手机内置浏览器里也能正常显示。
 */
export function openImageLightbox(src, { alt = '', title = '' } = {}) {
  if (!src) return null;
  closeImageLightbox();

  overlay = document.createElement('div');
  overlay.className = 'image-lightbox';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.innerHTML = `
    <button type="button" class="image-lightbox-close" aria-label="关闭">${icon('x', 22)}</button>
    <img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" draggable="false" />
    ${title ? `<div class="image-lightbox-title">${escapeAttr(title)}</div>` : ''}
  `;
  const close = () => closeImageLightbox();
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay || event.target.closest('.image-lightbox-close')) close();
  });
  // 双击在“适应屏幕”和“原始尺寸”之间切换，方便查看细节。
  overlay.querySelector('img')?.addEventListener('dblclick', (event) => {
    event.preventDefault();
    overlay?.classList.toggle('zoomed');
  });
  overlayKeyHandler = (event) => {
    if (event.key === 'Escape') close();
  };
  document.addEventListener('keydown', overlayKeyHandler);
  document.body.appendChild(overlay);
  document.body.classList.add('image-lightbox-open');
  overlay.classList.add('visible');
  return overlay;
}

function escapeAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 给预览图片加“全屏”按钮：点击按钮或图片本身打开灯箱。
 * 返回清理函数，供弹窗关闭 / 页面离开时调用。
 */
export function enhanceImageFullscreen(img, { title = '' } = {}) {
  if (!img || img.dataset.imageFs === '1') return null;
  img.dataset.imageFs = '1';

  let wrap = img.parentElement;
  if (!wrap || !wrap.classList.contains('image-fs-wrap')) {
    wrap = document.createElement('div');
    wrap.className = 'image-fs-wrap';
    img.parentNode?.insertBefore(wrap, img);
    wrap.appendChild(img);
  }
  img.classList.add('image-preview-clickable');
  img.title = '点击全屏查看';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'image-fs-toggle';
  button.innerHTML = `${icon('maximize', 16)}<span>全屏</span>`;
  button.setAttribute('aria-label', '全屏查看');
  wrap.appendChild(button);

  const open = (event) => {
    event?.preventDefault();
    event?.stopPropagation();
    openImageLightbox(img.currentSrc || img.src, { alt: img.alt || title, title });
  };
  button.addEventListener('click', open);
  img.addEventListener('click', open);

  return () => {
    button.removeEventListener('click', open);
    img.removeEventListener('click', open);
    button.remove();
    closeImageLightbox();
  };
}
