import { icon } from './icons.js';

const BODY_CLASS = 'video-faux-fullscreen-active';
const FAUX_WRAP_CLASS = 'video-fs-faux';
const origins = new WeakMap();
const controllers = new Set();

/**
 * 给 <video> 增加一个稳定的全屏按钮。
 *
 * 浏览器 Fullscreen API 在部分 Android WebView / 应用内浏览器里会无响应，
 * 因此优先调用原生 API；检测不到全屏状态时自动退化为页面内“伪全屏”。
 */
export function enhanceVideoFullscreen(video) {
  if (!video || video.dataset.fsEnhanced === '1') return null;
  video.dataset.fsEnhanced = '1';

  let wrap = video.parentElement;
  if (!wrap || !wrap.classList.contains('video-fs-wrap')) {
    wrap = document.createElement('div');
    wrap.className = 'video-fs-wrap';
    video.parentNode?.insertBefore(wrap, video);
    wrap.appendChild(video);
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'video-fs-toggle';
  button.title = '全屏';
  button.setAttribute('aria-label', '全屏');
  wrap.appendChild(button);

  let exitButton = null;
  let disposed = false;

  const nativeElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const isFaux = () => wrap.classList.contains(FAUX_WRAP_CLASS);
  const isActive = () => Boolean(nativeElement()) || isFaux();

  const syncButton = () => {
    const active = isActive();
    button.innerHTML = `${icon(active ? 'minimize' : 'maximize', 16)}<span>${active ? '退出' : '全屏'}</span>`;
  };

  const enterFaux = () => {
    if (disposed) return;
    if (!origins.has(wrap) && wrap.parentNode) {
      origins.set(wrap, { parent: wrap.parentNode, next: wrap.nextSibling });
    }
    // 移到 body，避免 modal 的 backdrop-filter / overflow 影响 fixed 定位。
    if (wrap.parentNode !== document.body) document.body.appendChild(wrap);
    wrap.classList.add(FAUX_WRAP_CLASS);
    document.body.classList.add(BODY_CLASS);
    if (!exitButton) {
      exitButton = document.createElement('button');
      exitButton.type = 'button';
      exitButton.className = 'video-fs-exit';
      exitButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        exitFaux();
      });
      document.body.appendChild(exitButton);
    }
    exitButton.innerHTML = `${icon('minimize', 16)}<span>退出全屏</span>`;
    exitButton.hidden = false;
    syncButton();
  };

  const restoreWrap = () => {
    const origin = origins.get(wrap);
    origins.delete(wrap);
    if (origin?.parent?.isConnected) {
      if (origin.next?.parentNode === origin.parent) origin.parent.insertBefore(wrap, origin.next);
      else origin.parent.appendChild(wrap);
      return true;
    }
    return false;
  };

  const exitFaux = () => {
    const wasConnected = wrap.isConnected;
    wrap.classList.remove(FAUX_WRAP_CLASS);
    document.body.classList.remove(BODY_CLASS);
    if (exitButton) exitButton.hidden = true;
    if (!wasConnected) {
      wrap.remove();
    } else if (!restoreWrap() && wrap.parentNode === document.body) {
      // 原容器已关闭（如弹窗被关掉），直接移除视频节点。
      const node = wrap.querySelector('video');
      try { node?.pause(); } catch { /* ignore */ }
      wrap.remove();
    }
    syncButton();
  };

  const toggle = async () => {
    if (isFaux()) {
      exitFaux();
      return;
    }
    if (nativeElement()) {
      try {
        await (document.exitFullscreen?.() || document.webkitExitFullscreen?.());
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      if (video.requestFullscreen) {
        const attempt = video.requestFullscreen({ navigationUI: 'hide' });
        // 某些 WebView 的 requestFullscreen Promise 永远不 resolve；
        // 用超时兜底，只要 700ms 后没有进入原生全屏就切换为伪全屏。
        Promise.race([
          Promise.resolve(attempt).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 700))
        ]).then(() => {
          if (!disposed && !nativeElement()) enterFaux();
        });
        return;
      }
      if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
        return;
      }
      if (video.webkitRequestFullscreen) {
        video.webkitRequestFullscreen();
        return;
      }
      enterFaux();
    } catch {
      enterFaux();
    }
  };

  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggle();
  });

  // 双击视频也可以切换，和常见播放器一致。
  video.addEventListener('dblclick', (event) => {
    event.preventDefault();
    toggle();
  });

  const onNativeChange = () => {
    if (nativeElement()) exitFaux();
    syncButton();
  };
  document.addEventListener('fullscreenchange', onNativeChange);
  document.addEventListener('webkitfullscreenchange', onNativeChange);
  syncButton();

  const controller = {
    toggle,
    destroy() {
      disposed = true;
      exitFaux();
      document.removeEventListener('fullscreenchange', onNativeChange);
      document.removeEventListener('webkitfullscreenchange', onNativeChange);
      exitButton?.remove();
      exitButton = null;
      button.remove();
      controllers.delete(controller);
    }
  };
  controllers.add(controller);
  return controller;
}

/** 关闭弹窗 / 离开页面时清除伪全屏状态，避免遮罩残留。 */
export function resetVideoFullscreen() {
  for (const controller of [...controllers]) controller.destroy();
  document.body.classList.remove(BODY_CLASS);
  document.querySelectorAll('.video-fs-exit').forEach((node) => node.remove());
  document.querySelectorAll('.video-fs-wrap.video-fs-faux').forEach((wrap) => {
    wrap.classList.remove(FAUX_WRAP_CLASS);
    const origin = origins.get(wrap);
    origins.delete(wrap);
    if (origin?.parent?.isConnected) {
      if (origin.next?.parentNode === origin.parent) origin.parent.insertBefore(wrap, origin.next);
      else origin.parent.appendChild(wrap);
    } else if (wrap.parentNode === document.body) {
      const video = wrap.querySelector('video');
      try { video?.pause(); } catch { /* ignore */ }
      wrap.remove();
    }
  });
  document.querySelectorAll('.video-fs-toggle').forEach((node) => {
    node.innerHTML = `${icon('maximize', 16)}<span>全屏</span>`;
  });
}
