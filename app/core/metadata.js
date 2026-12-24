import { fileExtension, kindFromMime } from '../utils.js';
import { isMpegTsBytes, generateTsPoster } from '../services/ts-mse-player.js';

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]);
}

// Web 端无法读取编码器与关键帧信息，只能按容器给出模式 B 的适用性提示。
const HLS_CONTAINERS = new Set(['MP4', 'M4V', 'MOV', 'TS', 'M2TS', 'M4A', 'AAC', 'MP3']);

function hlsSuitability(kind, container) {
  if (kind === 'image') {
    return { compatible: false, reason: '图片不需要 HLS 切片，建议使用模式 A' };
  }
  if (kind !== 'video' && kind !== 'audio') {
    return { compatible: false, reason: '未知媒体类型，无法判断 HLS 兼容性' };
  }
  if (HLS_CONTAINERS.has(container)) {
    return { compatible: true, reason: '容器通常可流拷贝为 HLS，仍需源文件关键帧对齐' };
  }
  return {
    compatible: false,
    reason: `模式 B 主要支持 MP4/M4V/MOV/TS，当前容器 ${container || '未知'} 建议改用模式 A`
  };
}

export async function probeFile(file) {
  const kind = kindFromMime(file.type, file.name);
  const container = fileExtension(file.name).toUpperCase() || 'BIN';
  const hls = hlsSuitability(kind, container);
  const meta = {
    fileName: file.name,
    sizeBytes: file.size,
    mime: file.type || 'application/octet-stream',
    kind,
    container,
    durationSec: 0,
    width: 0,
    height: 0,
    frameRate: null,
    bitRate: 0,
    hlsCompatible: hls.compatible,
    hlsReason: hls.reason,
    probeNote: ''
  };

  if (kind === 'image') {
    const url = URL.createObjectURL(file);
    try {
      const image = await withTimeout(new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('无法解析图片'));
        img.src = url;
      }), 8000, '图片解析超时');
      meta.width = image.naturalWidth;
      meta.height = image.naturalHeight;
    } catch (error) {
      meta.probeNote = error.message;
    } finally {
      URL.revokeObjectURL(url);
    }
    return meta;
  }

  if (kind === 'video' || kind === 'audio') {
    const url = URL.createObjectURL(file);
    try {
      const media = await withTimeout(new Promise((resolve, reject) => {
        const element = document.createElement(kind === 'video' ? 'video' : 'audio');
        element.preload = 'metadata';
        element.muted = true;
        element.playsInline = true;
        element.onloadedmetadata = () => resolve(element);
        element.onerror = () => reject(new Error('浏览器无法解析该媒体格式'));
        element.src = url;
      }), 10000, '媒体元信息读取超时');
      const duration = Number(media.duration);
      meta.durationSec = Number.isFinite(duration) && duration > 0 ? duration : 0;
      if (!meta.durationSec && file.__duration) meta.durationSec = file.__duration;
      if (!meta.durationSec) meta.probeNote = '容器未声明时长，按实际播放时长处理';
      meta.width = media.videoWidth || 0;
      meta.height = media.videoHeight || 0;
    } catch (error) {
      meta.probeNote = error.message;
      if (file.__duration) meta.durationSec = file.__duration;
    } finally {
      if (meta.durationSec > 0) meta.bitRate = Math.round((file.size * 8) / meta.durationSec);
      URL.revokeObjectURL(url);
    }
    return meta;
  }

  meta.probeNote = '未知文件类型，将按原始二进制备份';
  return meta;
}

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.82) {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

export async function generatePoster(file, meta, maxWidth = 720) {
  if (meta.kind === 'image') {
    const url = URL.createObjectURL(file);
    try {
      const image = await withTimeout(new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片预览生成失败'));
        img.src = url;
      }), 8000, '图片预览生成超时');
      const ratio = Math.min(1, maxWidth / (image.naturalWidth || maxWidth));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round((image.naturalWidth || 1) * ratio));
      canvas.height = Math.max(1, Math.round((image.naturalHeight || 1) * ratio));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      return await canvasToBlob(canvas, 'image/jpeg', 0.84);
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  if (meta.kind === 'video') {
    // MPEG-TS（包括扩展名为 .mp4 的 TS 内容）浏览器无法直接截帧，改用 mux.js 转封装后取帧。
    try {
      const head = new Uint8Array(await file.slice(0, Math.min(file.size, 376)).arrayBuffer());
      if (isMpegTsBytes(head)) return await generateTsPoster(file, maxWidth);
    } catch {
      /* 嗅探失败时继续按普通视频处理 */
    }
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    video.src = url;
    try {
      await withTimeout(new Promise((resolve, reject) => {
        video.onloadeddata = () => resolve();
        video.onerror = () => reject(new Error('视频预览生成失败'));
      }), 12000, '视频预览生成超时');

      const target = Math.min(0.4, Math.max(0.05, (meta.durationSec || 1) * 0.05));
      if (Number.isFinite(video.duration) && video.duration > 0) {
        try {
          await withTimeout(new Promise((resolve) => {
            video.onseeked = () => resolve();
            video.currentTime = target;
          }), 5000, '视频定位超时');
        } catch {
          /* 定位失败时直接绘制当前帧 */
        }
      }
      const width = video.videoWidth || 1280;
      const height = video.videoHeight || 720;
      const ratio = Math.min(1, maxWidth / width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      return await canvasToBlob(canvas, 'image/jpeg', 0.82);
    } catch {
      return null;
    } finally {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    }
  }

  return null;
}

export async function generateDemoVideo(seconds = 4) {
  if (typeof MediaRecorder === 'undefined') throw new Error('当前浏览器不支持 MediaRecorder，无法生成演示视频');
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(30);
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm'
  ];
  const mimeType = candidates.find((type) => MediaRecorder.isTypeSupported?.(type)) || '';
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 1_600_000 } : undefined);
  const chunks = [];
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size) chunks.push(event.data);
  };

  const started = performance.now();
  const duration = Math.max(2, Math.min(10, seconds));
  let frameHandle = 0;
  const draw = () => {
    const t = (performance.now() - started) / 1000;
    const hue = (t * 40) % 360;
    const gradient = ctx.createLinearGradient(0, 0, 640, 360);
    gradient.addColorStop(0, `hsl(${hue}, 72%, 26%)`);
    gradient.addColorStop(1, `hsl(${(hue + 70) % 360}, 78%, 12%)`);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 640, 360);

    for (let i = 0; i < 9; i++) {
      const phase = t * 1.4 + i * 0.7;
      const x = 320 + Math.cos(phase) * (110 + i * 15);
      const y = 180 + Math.sin(phase * 1.3) * (52 + i * 7);
      ctx.beginPath();
      ctx.arc(x, y, 8 + (i % 4) * 5, 0, Math.PI * 2);
      ctx.fillStyle = `hsla(${(hue + i * 34) % 360}, 90%, 65%, .72)`;
      ctx.fill();
    }

    ctx.fillStyle = 'rgba(255,255,255,.92)';
    ctx.font = '700 26px system-ui, sans-serif';
    ctx.fillText('帧库 · 无损切片演示', 34, 58);
    ctx.fillStyle = 'rgba(255,255,255,.62)';
    ctx.font = '500 14px system-ui, sans-serif';
    ctx.fillText(`${t.toFixed(1)}s / ${duration.toFixed(0)}s  ·  640×360  ·  DEMO`, 36, 84);
    ctx.fillStyle = 'rgba(255,255,255,.14)';
    ctx.fillRect(34, 326, 572, 4);
    ctx.fillStyle = 'rgba(124,108,255,.95)';
    ctx.fillRect(34, 326, 572 * Math.min(1, t / duration), 4);

    if (t < duration) frameHandle = requestAnimationFrame(draw);
  };

  recorder.start(200);
  draw();

  const blob = await new Promise((resolve) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
    setTimeout(() => {
      cancelAnimationFrame(frameHandle);
      if (recorder.state !== 'inactive') recorder.stop();
      stream.getTracks().forEach((track) => track.stop());
    }, duration * 1000);
  });

  const stamp = new Date();
  const fileName = `演示视频_${stamp.getHours()}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}.webm`;
  const file = new File([blob], fileName, { type: blob.type || 'video/webm' });
  file.__duration = duration;
  return file;
}

export async function generateDemoImage() {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 800;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createLinearGradient(0, 0, 1280, 800);
  gradient.addColorStop(0, '#7c6cff');
  gradient.addColorStop(0.55, '#3b4ff2');
  gradient.addColorStop(1, '#21d4fd');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1280, 800);

  for (let i = 0; i < 140; i++) {
    const x = Math.random() * 1280;
    const y = Math.random() * 800;
    const r = Math.random() * 2.6 + 0.4;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255,255,255,${Math.random() * 0.7 + 0.15})`;
    ctx.fill();
  }

  ctx.fillStyle = 'rgba(255,255,255,.95)';
  ctx.font = '800 64px system-ui, sans-serif';
  ctx.fillText('帧库', 72, 150);
  ctx.font = '500 22px system-ui, sans-serif';
  ctx.fillStyle = 'rgba(255,255,255,.78)';
  ctx.fillText('原画质 · 无损分片 · 在线回看', 76, 192);
  ctx.fillStyle = 'rgba(255,255,255,.65)';
  ctx.font = '500 16px system-ui, sans-serif';
  ctx.fillText('DEMO IMAGE · 1280 × 800', 76, 742);

  const blob = await canvasToBlob(canvas, 'image/jpeg', 0.9);
  const stamp = new Date();
  const name = `演示图片_${stamp.getHours()}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}.jpg`;
  return new File([blob], name, { type: 'image/jpeg' });
}
