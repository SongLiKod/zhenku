import { icon } from './icons.js';

const BODY_CLASS = 'video-faux-fullscreen-active';
const FAUX_WRAP_CLASS = 'video-fs-faux';
const ROTATED_WRAP_CLASS = 'video-fs-rotated';
const STAGE_PROPS = ['--fs-angle', '--fs-stage-w', '--fs-stage-h'];
const origins = new WeakMap();
const controllers = new Set();

function viewportSize() {
  const vv = window.visualViewport;
  const width = Math.round(
    Number(vv?.width) || window.innerWidth || document.documentElement?.clientWidth || 0
  );
  const height = Math.round(
    Number(vv?.height) || window.innerHeight || document.documentElement?.clientHeight || 0
  );
  return {
    width: Math.max(1, width || 1),
    height: Math.max(1, height || 1)
  };
}

/**
 * 计算伪全屏时的画面旋转角度。
 * - 仅在竖屏视口播放横屏视频时自动顺时针旋转 90°，让横屏视频进入横屏显示；
 * - 竖屏视频在任何视口都保持原方向，不自动旋转；
 * - 手动旋转时使用手动角度，不再自动覆盖。
 */
export function computeVideoFullscreenAngle({
  videoWidth = 0,
  videoHeight = 0,
  viewportWidth = 0,
  viewportHeight = 0,
  manualAngle = null
} = {}) {
  if (manualAngle != null && Number.isFinite(Number(manualAngle))) {
    return ((Math.round(Number(manualAngle)) % 360) + 360) % 360;
  }
  const vw = Number(videoWidth) || 0;
  const vh = Number(videoHeight) || 0;
  if (!vw || !vh) return 0;
  const viewportLandscape = Number(viewportWidth) > Number(viewportHeight);
  const videoLandscape = vw > vh;
  if (videoLandscape && !viewportLandscape) return 90;
  return 0;
}

/** 旋转 90°/270° 时交换舞台宽高，保证旋转后的画面仍铺满整个视口。 */
export function videoFullscreenStageSize(angle = 0, viewportWidth = 0, viewportHeight = 0) {
  const normalized = ((Math.round(Number(angle) || 0) % 360) + 360) % 360;
  const width = Math.max(1, Number(viewportWidth) || 1);
  const height = Math.max(1, Number(viewportHeight) || 1);
  return normalized % 180 === 0
    ? { width, height }
    : { width: height, height: width };
}

/**
 * 给 <video> 增加稳定的全屏按钮与旋转按钮。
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
  let rotateButton = null;
  let disposed = false;
  let manualAngle = null;
  let currentAngle = 0;

  const nativeElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const isFaux = () => wrap.classList.contains(FAUX_WRAP_CLASS);
  const isActive = () => Boolean(nativeElement()) || isFaux();

  const syncButton = () => {
    const active = isActive();
    button.innerHTML = `${icon(active ? 'minimize' : 'maximize', 16)}<span>${active ? '退出' : '全屏'}</span>`;
  };

  const applyStageLayout = () => {
    if (!isFaux()) return;
    const { width: viewportWidth, height: viewportHeight } = viewportSize();
    const angle = computeVideoFullscreenAngle({
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      viewportWidth,
      viewportHeight,
      manualAngle
    });
    currentAngle = angle;
    const stage = videoFullscreenStageSize(angle, viewportWidth, viewportHeight);
    wrap.style.setProperty('--fs-angle', `${angle}deg`);
    wrap.style.setProperty('--fs-stage-w', `${stage.width}px`);
    wrap.style.setProperty('--fs-stage-h', `${stage.height}px`);
    wrap.classList.toggle(ROTATED_WRAP_CLASS, angle % 360 !== 0);
  };

  const resetStageLayout = () => {
    wrap.classList.remove(ROTATED_WRAP_CLASS);
    for (const prop of STAGE_PROPS) wrap.style.removeProperty(prop);
    currentAngle = 0;
    manualAngle = null;
  };

  const ensureOverlayButtons = () => {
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

    if (!rotateButton) {
      rotateButton = document.createElement('button');
      rotateButton.type = 'button';
      rotateButton.className = 'video-fs-rotate';
      rotateButton.title = '旋转屏幕';
      rotateButton.setAttribute('aria-label', '旋转屏幕');
      rotateButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        manualAngle = (((Number(manualAngle ?? currentAngle) || 0) + 90) % 360);
        applyStageLayout();
      });
      document.body.appendChild(rotateButton);
    }
    rotateButton.innerHTML = `${icon('rotate', 16)}<span>旋转</span>`;
    rotateButton.hidden = false;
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
    ensureOverlayButtons();
    manualAngle = null;
    applyStageLayout();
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
    resetStageLayout();
    document.body.classList.remove(BODY_CLASS);
    if (exitButton) exitButton.hidden = true;
    if (rotateButton) rotateButton.hidden = true;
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

  const onDoubleClick = (event) => {
    event.preventDefault();
    toggle();
  };
  video.addEventListener('dblclick', onDoubleClick);

  const onVideoMetadata = () => {
    if (!disposed && isFaux() && manualAngle == null) applyStageLayout();
  };
  video.addEventListener('loadedmetadata', onVideoMetadata);

  const onViewportChange = () => {
    if (!disposed && isFaux()) applyStageLayout();
  };
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('orientationchange', onViewportChange);
  window.visualViewport?.addEventListener('resize', onViewportChange);

  const onNativeChange = () => {
    if (nativeElement()) exitFaux();
    syncButton();
  };
  document.addEventListener('fullscreenchange', onNativeChange);
  document.addEventListener('webkitfullscreenchange', onNativeChange);
  syncButton();

  const controller = {
    toggle,
    rotate() {
      if (!isFaux()) return;
      manualAngle = (((Number(manualAngle ?? currentAngle) || 0) + 90) % 360);
      applyStageLayout();
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      exitFaux();
      video.removeEventListener('dblclick', onDoubleClick);
      video.removeEventListener('loadedmetadata', onVideoMetadata);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
      window.visualViewport?.removeEventListener('resize', onViewportChange);
      document.removeEventListener('fullscreenchange', onNativeChange);
      document.removeEventListener('webkitfullscreenchange', onNativeChange);
      exitButton?.remove();
      exitButton = null;
      rotateButton?.remove();
      rotateButton = null;
      button.remove();
      controllers.delete(controller);
    }
  };
  controllers.add(controller);
  return controller;
}

/** 关闭弹窗 / 离开页面时清除伪全屏与旋转状态，避免遮罩残留。 */
export function resetVideoFullscreen() {
  for (const controller of [...controllers]) controller.destroy();
  document.body.classList.remove(BODY_CLASS);
  document.querySelectorAll('.video-fs-exit, .video-fs-rotate').forEach((node) => node.remove());
  document.querySelectorAll('.video-fs-wrap.video-fs-faux').forEach((wrap) => {
    wrap.classList.remove(FAUX_WRAP_CLASS, ROTATED_WRAP_CLASS);
    for (const prop of STAGE_PROPS) wrap.style.removeProperty(prop);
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
