/**
 * MPEG-TS 浏览器端流式播放（mux.js Transmuxer + Media Source Extensions）。
 *
 * 浏览器 `<video>` 原生只支持 MP4/WebM 等容器，不支持 MPEG-TS（.ts，
 * 以及把 TS 内容改名为 .mp4 的文件）。这里在播放时按需从 SegmentLoader
 * 读取解密后的分片，按 188 字节 TS 包对齐后交给 mux.js 转封装为 fMP4，
 * 再逐步 append 到 MSE，实现边解密 / 边转封装 / 边播放。
 */

let muxPromise = null;

export async function ensureMuxJs() {
  if (typeof window === 'undefined') throw new Error('当前环境不支持 TS 转封装播放');
  if (window.muxjs?.mp4?.Transmuxer) return window.muxjs;
  if (muxPromise) return muxPromise;
  muxPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-zhenku-mux]');
    const script = existing || document.createElement('script');
    const finish = () => {
      if (window.muxjs?.mp4?.Transmuxer) resolve(window.muxjs);
      else {
        muxPromise = null;
        reject(new Error('MPEG-TS 转封装组件加载失败'));
      }
    };
    if (existing) {
      if (window.muxjs?.mp4?.Transmuxer) {
        resolve(window.muxjs);
        return;
      }
      script.addEventListener('load', finish, { once: true });
      script.addEventListener('error', () => {
        muxPromise = null;
        reject(new Error('MPEG-TS 转封装组件加载失败'));
      }, { once: true });
      return;
    }
    script.src = new URL('../vendor/mux.min.js', import.meta.url).href;
    script.async = true;
    script.dataset.zhenkuMux = '1';
    script.addEventListener('load', finish, { once: true });
    script.addEventListener('error', () => {
      muxPromise = null;
      reject(new Error('MPEG-TS 转封装组件加载失败'));
    }, { once: true });
    document.head.appendChild(script);
  });
  return muxPromise;
}

export function isMpegTsBytes(bytes) {
  if (!bytes || bytes.length < 188) return false;
  if (bytes[0] === 0x47 && (bytes.length < 376 || bytes[188] === 0x47)) return true;
  // 少数 TS 可能带少量前导字节；在前几个包范围内确认连续同步字节。
  const limit = Math.min(bytes.length - 376, 188 * 4);
  for (let offset = 0; offset < limit; offset++) {
    if (bytes[offset] === 0x47 && bytes[offset + 188] === 0x47 && bytes[offset + 376] === 0x47) {
      return true;
    }
  }
  return false;
}

/** 轻量解析 PAT / PMT，判断 TS 内的音视频编码类型。 */
export function probeMpegTs(bytes) {
  const streams = [];
  const seen = new Set();
  let pmtPid = null;
  const limit = Math.min(bytes.length, 2 * 1024 * 1024);
  for (let i = 0; i + 188 <= limit; i += 188) {
    if (bytes[i] !== 0x47) continue;
    const pusi = (bytes[i + 1] & 0x40) !== 0;
    const pid = ((bytes[i + 1] & 0x1f) << 8) | bytes[i + 2];
    const afc = (bytes[i + 3] >> 4) & 3;
    if (!pusi || afc === 2) continue;
    let off = i + 4;
    if (afc === 3) off += 1 + bytes[off];
    if (off >= bytes.length) continue;
    const pointer = bytes[off];
    let p = off + 1 + pointer;
    if (p >= bytes.length) continue;
    if (pid === 0) {
      if (bytes[p] !== 0x00) continue;
      const sectionLen = ((bytes[p + 1] & 0x0f) << 8) | bytes[p + 2];
      const end = Math.min(bytes.length, p + 3 + sectionLen - 4);
      let q = p + 8;
      while (q + 4 <= end) {
        const program = (bytes[q] << 8) | bytes[q + 1];
        const pid2 = ((bytes[q + 2] & 0x1f) << 8) | bytes[q + 3];
        if (program !== 0) pmtPid = pid2;
        q += 4;
      }
    } else if (pmtPid !== null && pid === pmtPid) {
      if (bytes[p] !== 0x02) continue;
      const sectionLen = ((bytes[p + 1] & 0x0f) << 8) | bytes[p + 2];
      const infoLen = ((bytes[p + 10] & 0x0f) << 8) | bytes[p + 11];
      const end = Math.min(bytes.length, p + 3 + sectionLen - 4);
      let q = p + 12 + infoLen;
      while (q + 5 <= end) {
        const streamType = bytes[q];
        const elemPid = ((bytes[q + 1] & 0x1f) << 8) | bytes[q + 2];
        const esInfoLen = ((bytes[q + 3] & 0x0f) << 8) | bytes[q + 4];
        const key = `${streamType}:${elemPid}`;
        if (!seen.has(key)) {
          seen.add(key);
          streams.push({ streamType, pid: elemPid });
        }
        q += 5 + esInfoLen;
      }
    }
  }
  const types = new Set(streams.map((entry) => entry.streamType));
  return {
    streams,
    hasH264: types.has(0x1b),
    hasHevc: types.has(0x24) || types.has(0x25),
    hasAac: types.has(0x0f),
    hasMp3: types.has(0x03) || types.has(0x04)
  };
}

/** 只有可能为 TS 的视频才需要先读取首个分片嗅探，避免影响普通 MP4 的起播速度。 */
export function shouldProbeTs(media) {
  if (!media || media.kind !== 'video') return false;
  const mime = String(media.mime || media.manifest?.source?.mime || '').toLowerCase();
  const fileName = String(media.fileName || media.displayName || media.manifest?.source?.fileName || '').toLowerCase();
  const container = String(media.manifest?.source?.container || '').toUpperCase();
  const probeNote = String(media.manifest?.source?.probeNote || '');
  const segments = media.manifest?.segments || [];
  const hasTimeline = segments.some((segment) => Number(segment.endSec) > Number(segment.startSec));
  if (mime.includes('mp2t') || mime.includes('mpegts') || mime.includes('m2ts')) return true;
  if (fileName.endsWith('.ts') || fileName.endsWith('.m2ts') || fileName.endsWith('.mts')) return true;
  if (container === 'TS' || container === 'M2TS' || container === 'MTS') return true;
  // 浏览器无法解析的 TS 上传后通常没有时长 / 分片时间轴，且 probeNote 提示无法解析。
  if (!hasTimeline || !media.durationSec) return true;
  return /无法解析/.test(probeNote);
}

export async function detectTsPlayback(loader, media) {
  if (!shouldProbeTs(media)) return { isTs: false };
  if (!loader?.loadPlain || !loader.table?.segments?.length) return { isTs: false };
  const firstSegment = await loader.loadPlain(0);
  if (!isMpegTsBytes(firstSegment)) return { isTs: false };
  return {
    isTs: true,
    firstSegment,
    probe: probeMpegTs(firstSegment)
  };
}

function selectMseMime(probe) {
  if (typeof MediaSource === 'undefined') {
    const error = new Error('当前浏览器不支持 MSE（Media Source Extensions），无法在线播放 MPEG-TS 视频');
    error.code = 'TS_UNSUPPORTED';
    throw error;
  }
  const hasH264 = probe?.hasH264;
  const hasHevc = probe?.hasHevc;
  const hasAac = probe?.hasAac;
  const hasMp3 = probe?.hasMp3;
  let videoCodec = 'avc1.42E01E';
  if (!hasH264 && hasHevc) {
    videoCodec = 'hvc1.1.6.L93.B0';
  }
  const audioCodec = hasAac ? 'mp4a.40.2' : (hasMp3 ? 'mp4a.6B' : null);
  const candidates = [];
  if (audioCodec) {
    candidates.push(`video/mp4; codecs="${videoCodec},${audioCodec}"`);
    candidates.push(`video/mp4; codecs="${videoCodec},mp4a.40.2"`);
  }
  candidates.push(`video/mp4; codecs="${videoCodec}"`);
  candidates.push('video/mp4');
  for (const candidate of candidates) {
    if (MediaSource.isTypeSupported(candidate)) return candidate;
  }
  if (hasHevc && !hasH264) {
    const error = new Error('该 MPEG-TS 视频是 H.265/HEVC 编码，当前浏览器不支持在线解码；可导出后用系统播放器打开');
    error.code = 'TS_CODEC_UNSUPPORTED';
    throw error;
  }
  const error = new Error('当前浏览器不支持该 MPEG-TS 视频的编码格式（需要 H.264/AAC）');
  error.code = 'TS_CODEC_UNSUPPORTED';
  throw error;
}

function alignTsBytes(bytes) {
  const sync = findTsSyncOffsetValue(bytes);
  const slice = sync > 0 ? bytes.subarray(sync) : bytes;
  const usable = slice.length - (slice.length % 188);
  return usable > 0 ? slice.subarray(0, usable) : new Uint8Array(0);
}

function findTsSyncOffsetValue(bytes, limit = 188) {
  const end = Math.min(limit, bytes.length - 188);
  for (let offset = 0; offset < end; offset++) {
    if (bytes[offset] === 0x47 && (offset + 188 >= bytes.length || bytes[offset + 188] === 0x47)) {
      return offset;
    }
  }
  return 0;
}

/** 把一段连续 TS 字节转封装为可独立播放的 fMP4（initSegment + 所有 moof/mdat）。 */
export function transmuxTsToFmp4(bytes, mux, keepOriginalTimestamps = false) {
  const chunk = alignTsBytes(bytes);
  if (!chunk.length) return null;
  const transmuxer = new mux.mp4.Transmuxer({ keepOriginalTimestamps });
  const pending = [];
  transmuxer.on('data', (segment) => {
    if (segment) pending.push(segment);
  });
  transmuxer.push(chunk);
  transmuxer.flush();
  let init = null;
  const dataParts = [];
  for (const segment of pending) {
    if (!init && segment.initSegment?.byteLength) init = segment.initSegment;
    if (segment.data?.byteLength) dataParts.push(segment.data);
  }
  if (!init || !dataParts.length) return null;
  const total = init.byteLength + dataParts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  output.set(init, 0);
  let offset = init.byteLength;
  for (const part of dataParts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function canvasToJpegBlob(canvas, quality = 0.82) {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality));
}

async function captureFrameFromFmp4(fmp4Bytes, maxWidth = 720) {
  if (!fmp4Bytes?.byteLength || typeof document === 'undefined') return null;
  const blob = new Blob([fmp4Bytes], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  video.src = url;
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error('MPEG-TS 封面帧读取超时')), 8000);
      video.onloadeddata = () => finish();
      video.onerror = () => finish(new Error('MPEG-TS 封面帧读取失败'));
    });
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
    const target = Math.min(0.5, Math.max(0.05, duration * 0.05));
    try {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 1800);
        video.onseeked = finish;
        video.currentTime = target;
      });
    } catch {
      /* 定位失败直接使用当前帧 */
    }
    const width = video.videoWidth || 0;
    const height = video.videoHeight || 0;
    if (!width || !height) return null;
    const ratio = Math.min(1, maxWidth / width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return await canvasToJpegBlob(canvas, 0.82);
  } catch {
    return null;
  } finally {
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      /* ignore */
    }
    URL.revokeObjectURL(url);
  }
}

function concatBytesList(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 上传切片时：从 MPEG-TS 原始文件前段生成封面，解决浏览器无法直接截帧的问题。 */
export async function generateTsPoster(file, maxWidth = 720) {
  if (!file || !file.size) return null;
  const mux = await ensureMuxJs();
  const chunkSizes = [8, 24, 64].map((mb) => mb * 1024 * 1024);
  for (const size of chunkSizes) {
    const limit = Math.min(file.size, size);
    if (limit <= 0) break;
    const bytes = new Uint8Array(await file.slice(0, limit).arrayBuffer());
    if (!isMpegTsBytes(bytes)) return null;
    const aligned = alignTsBytes(bytes);
    if (!aligned.length) continue;
    const fmp4 = transmuxTsToFmp4(aligned, mux);
    if (fmp4) {
      const poster = await captureFrameFromFmp4(fmp4, maxWidth);
      if (poster) return poster;
    }
    if (limit >= file.size) break;
  }
  return null;
}

/** 已上传但 manifest 缺少 poster 的 TS 素材：用按需解密的第一个分片补生成临时封面。 */
export async function generatePosterFromSegmentLoader(loader, media, maxWidth = 720) {
  if (!loader?.loadPlain || !loader?.table?.segments?.length) return null;
  const mux = await ensureMuxJs();
  let combined = null;
  const maxSegments = Math.min(loader.table.segments.length, 2);
  for (let index = 0; index < maxSegments; index++) {
    const plain = await loader.loadPlain(index);
    if (!plain?.length) continue;
    combined = combined ? concatBytesList([combined, plain]) : plain;
    const aligned = alignTsBytes(combined);
    if (!aligned.length) continue;
    const fmp4 = transmuxTsToFmp4(aligned, mux);
    if (fmp4) {
      const poster = await captureFrameFromFmp4(fmp4, maxWidth);
      if (poster) return poster;
    }
  }
  return null;
}

function waitForEvent(target, eventNames, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const name of eventNames) target.removeEventListener(name, finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    for (const name of eventNames) target.addEventListener(name, finish, { once: true });
  });
}

/**
 * 创建 MSE 流式播放器。
 *
 * - 正常播放：从首片开始，按需顺序解密、转封装并追加到 MSE；
 * - 进度条 seek：优先使用 MSE 已缓冲范围直接跳转；目标不在缓冲中时，
 *   丢弃旧 MediaSource，按目标时间定位到大致分片，从该分片附近重新
 *   transmux，并映射到与原始 TS PTS 一致的全局时间轴，再跳到目标时间。
 *   这样远距离拖动只加载目标附近 1~2 个分片，而不是顺序处理中间全部分片。
 */
export function createTsMsePlayer({
  video,
  loader,
  media,
  probe,
  firstSegment = null,
  onProgress = () => {},
  onError = () => {}
}) {
  if (!video) throw new Error('缺少视频元素');
  if (!loader?.loadPlain || !loader?.table) throw new Error('缺少按需分片加载器');
  // 切 MediaSource 时不让浏览器因 autoplay 属性自动恢复播放；是否播放由播放器显式控制。
  try {
    video.autoplay = false;
  } catch {
    /* ignore */
  }

  const totalSegments = loader.table.segments.length;
  const offsets = loader.table.offsets || [];
  const sizes = loader.table.sizes || [];
  const totalBytes = Number(loader.size) || Number(media?.sizeBytes) || 0;
  const eager = totalSegments <= 12 || totalBytes <= 96 * 1024 * 1024;
  const AHEAD_SECONDS = 35;

  let destroyed = false;
  let errorNotified = false;
  let mux = null;
  let mime = '';
  let activeSession = null;
  let restartToken = 0;
  let suppressSeek = false;
  let switchingSource = false;
  let seekTimer = null;
  let pendingSeekTime = null;
  let firstPts = null;
  let keepOriginalTimestamps = true;
  let durationSec = Number(media?.durationSec) || 0;
  let durationPromise = null;
  let timelineReady = false;
  let firstBytesRef = firstSegment || null;

  const notifyError = (error) => {
    if (destroyed || errorNotified) return;
    errorNotified = true;
    try {
      onError(error);
    } catch {
      /* ignore */
    }
  };

  const abortError = () => {
    const error = new Error('TS 播放会话已切换');
    error.code = 'TS_SESSION_ABORT';
    return error;
  };
  const isAbort = (error) => error?.code === 'TS_SESSION_ABORT';

  function readPesPts(bytes, off) {
    if (off + 14 > bytes.length) return null;
    if (bytes[off] !== 0 || bytes[off + 1] !== 0 || bytes[off + 2] !== 1) return null;
    if ((bytes[off + 7] & 0x80) === 0) return null;
    const b9 = bytes[off + 9];
    const b10 = bytes[off + 10];
    const b11 = bytes[off + 11];
    const b12 = bytes[off + 12];
    const b13 = bytes[off + 13];
    return (((b9 >> 1) & 0x07) * 0x40000000)
      + (b10 << 22)
      + (((b11 >> 1) & 0x7f) * 0x8000)
      + (b12 << 7)
      + ((b13 >> 1) & 0x7f);
  }

  function scanFirstPts(bytes) {
    const sync = findTsSyncOffsetValue(bytes);
    const limit = Math.min(bytes.length, sync + 2 * 1024 * 1024);
    for (let i = sync; i + 188 <= limit; i += 188) {
      if (bytes[i] !== 0x47) continue;
      if ((bytes[i + 1] & 0x40) === 0) continue;
      const afc = (bytes[i + 3] >> 4) & 3;
      let off = i + 4;
      if (afc === 3) off += 1 + bytes[off];
      if (afc === 2 || off + 14 > i + 188) continue;
      const pts = readPesPts(bytes, off);
      if (pts !== null) return pts;
    }
    return null;
  }

  function scanLastPts(bytes) {
    let last = null;
    const sync = findTsSyncOffsetValue(bytes);
    const packetTotal = Math.floor((bytes.length - sync) / 188);
    const startPacket = Math.max(0, packetTotal - 4000);
    for (let packetIndex = startPacket; packetIndex < packetTotal; packetIndex++) {
      const i = sync + packetIndex * 188;
      if (bytes[i] !== 0x47) continue;
      if ((bytes[i + 1] & 0x40) === 0) continue;
      const afc = (bytes[i + 3] >> 4) & 3;
      let off = i + 4;
      if (afc === 3) off += 1 + bytes[off];
      if (afc === 2 || off + 14 > i + 188) continue;
      const pts = readPesPts(bytes, off);
      if (pts !== null && (last === null || pts >= last)) last = pts;
    }
    return last;
  }

  function primeTimeline(bytes) {
    if (firstPts !== null) return;
    const pts = scanFirstPts(bytes);
    if (pts === null) {
      firstPts = 0;
      keepOriginalTimestamps = false;
    } else {
      firstPts = pts;
      keepOriginalTimestamps = true;
    }
  }

  function findTsSyncOffsetLocal(bytes) {
    return findTsSyncOffsetValue(bytes);
  }

  function applyDurationToActiveSession() {
    const ms = activeSession?.mediaSource;
    if (!ms || !(durationSec > 0)) return;
    try {
      if (ms.readyState === 'open') ms.duration = durationSec;
    } catch {
      /* duration 由追加数据自动推导 */
    }
  }

  function ensureDuration() {
    if (timelineReady) return Promise.resolve(durationSec);
    if (durationPromise) return durationPromise;
    durationPromise = (async () => {
      let first = firstBytesRef;
      if (!first) {
        first = await loader.loadPlain(0);
        firstBytesRef = first;
      }
      primeTimeline(first);
      let duration = Number(media?.durationSec) || 0;
      if (!(duration > 0)) {
        try {
          const last = totalSegments > 1
            ? await loader.loadPlain(totalSegments - 1)
            : first;
          if (last) {
            const lastPts = scanLastPts(last);
            if (lastPts !== null) {
              let diff = lastPts - firstPts;
              if (diff < 0) diff += 0x200000000;
              if (diff > 0) duration = diff / 90000;
            }
          }
        } catch {
          /* 时长估算失败不影响播放 */
        }
      }
      if (duration > 0 && Number.isFinite(duration)) durationSec = duration;
      timelineReady = true;
      applyDurationToActiveSession();
      return durationSec;
    })().catch(() => {
      timelineReady = true;
      return durationSec;
    });
    return durationPromise;
  }

  function segmentAtByteOffset(byteOffset) {
    if (!offsets.length) return 0;
    const limit = Math.max(0, totalBytes - 1);
    const target = Math.max(0, Math.min(limit, Number(byteOffset) || 0));
    let low = 0;
    let high = offsets.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const start = offsets[mid];
      const size = Number(sizes[mid]) || 0;
      const next = mid + 1 < offsets.length ? offsets[mid + 1] : (totalBytes || start + size);
      if (target < start) high = mid - 1;
      else if (size <= 0 || target >= next) low = mid + 1;
      else return mid;
    }
    return Math.max(0, Math.min(offsets.length - 1, low));
  }

  function segmentIndexForTime(time) {
    const segments = loader.table.segments || [];
    const hasTimeline = segments.some((segment) => Number(segment.endSec) > Number(segment.startSec));
    if (hasTimeline) {
      const value = Number(time) || 0;
      let low = 0;
      let high = segments.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const segment = segments[mid];
        if (value < Number(segment.startSec)) high = mid - 1;
        else if (value >= Number(segment.endSec) && mid < segments.length - 1) low = mid + 1;
        else return mid;
      }
      return Math.max(0, Math.min(segments.length - 1, low));
    }
    if (!(durationSec > 0) || !(totalBytes > 0)) return 0;
    const ratio = Math.max(0, Math.min(1, (Number(time) || 0) / durationSec));
    return segmentAtByteOffset(ratio * totalBytes);
  }

  function isActive(session) {
    return !destroyed && Boolean(session) && activeSession === session;
  }

  function closeSessionObject(session) {
    if (!session) return;
    try {
      session.transmuxer?.off?.('data');
    } catch {
      /* ignore */
    }
    if (session.cancelOpen) {
      const cancel = session.cancelOpen;
      session.cancelOpen = null;
      try {
        cancel(abortError());
      } catch {
        /* ignore */
      }
    }
    if (session.pendingWaits?.size) {
      for (const finish of [...session.pendingWaits]) {
        try {
          finish(abortError());
        } catch {
          /* ignore */
        }
      }
      session.pendingWaits.clear();
    }
    if (session.objectUrl) {
      const url = session.objectUrl;
      session.objectUrl = null;
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    session.pendingSegments = [];
    session.remainder = new Uint8Array(0);
    session.sourceBuffer = null;
    session.mediaSource = null;
  }

  function closeActiveSession() {
    const old = activeSession;
    activeSession = null;
    if (old) closeSessionObject(old);
  }

  async function openSession() {
    const old = activeSession;
    const session = {
      token: Date.now() + Math.random(),
      mediaSource: new MediaSource(),
      sourceBuffer: null,
      objectUrl: null,
      transmuxer: null,
      pendingSegments: [],
      pendingWaits: new Set(),
      remainder: new Uint8Array(0),
      initAppended: false,
      nextIndex: 0,
      firstPush: true,
      started: false,
      ended: false,
      cancelOpen: null
    };
    activeSession = session;
    session.objectUrl = URL.createObjectURL(session.mediaSource);
    switchingSource = true;
    video.src = session.objectUrl;
    video.preload = 'auto';
    if (old && old !== session) closeSessionObject(old);
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          session.mediaSource?.removeEventListener('sourceopen', onOpen);
        };
        const onOpen = () => {
          if (settled) return;
          settled = true;
          cleanup();
          session.cancelOpen = null;
          resolve();
        };
        session.cancelOpen = (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          session.cancelOpen = null;
          reject(new Error('建立 MSE 播放通道超时'));
        }, 8000);
        session.mediaSource.addEventListener('sourceopen', onOpen, { once: true });
        session.mediaSource.addEventListener('error', () => {
          if (settled) return;
          settled = true;
          cleanup();
          session.cancelOpen = null;
          reject(new Error('MSE 媒体源打开失败'));
        }, { once: true });
      });
    } finally {
      switchingSource = false;
      session.cancelOpen = null;
    }
    if (!isActive(session)) {
      closeSessionObject(session);
      throw abortError();
    }
    session.sourceBuffer = session.mediaSource.addSourceBuffer(mime);
    try {
      session.sourceBuffer.mode = 'segments';
    } catch {
      /* 部分浏览器不支持设置 mode */
    }
    if (keepOriginalTimestamps) {
      try {
        session.sourceBuffer.timestampOffset = -(Number(firstPts) || 0) / 90000;
      } catch {
        /* ignore */
      }
    }
    if (durationSec > 0) {
      try {
        session.mediaSource.duration = durationSec;
      } catch {
        /* ignore */
      }
    }
    session.transmuxer = new mux.mp4.Transmuxer({ keepOriginalTimestamps });
    session.transmuxer.on('data', (segment) => {
      if (isActive(session) && segment) session.pendingSegments.push(segment);
    });
    return session;
  }

  function waitForUpdate(session) {
    return new Promise((resolve, reject) => {
      const sb = session?.sourceBuffer;
      if (!isActive(session) || !sb) {
        reject(abortError());
        return;
      }
      if (!sb.updating) {
        resolve();
        return;
      }
      let done = false;
      const finish = (error) => {
        if (done) return;
        done = true;
        try {
          sb.removeEventListener('updateend', onEnd);
          sb.removeEventListener('error', onErr);
        } catch {
          /* ignore */
        }
        session.pendingWaits.delete(finish);
        if (error) reject(error);
        else resolve();
      };
      const onEnd = () => finish();
      const onErr = () => finish(new Error('MSE 写入分片失败'));
      session.pendingWaits.add(finish);
      sb.addEventListener('updateend', onEnd);
      sb.addEventListener('error', onErr);
    });
  }

  function bufferedBounds(session) {
    const sb = session?.sourceBuffer;
    if (!sb) return null;
    try {
      const ranges = sb.buffered;
      if (!ranges?.length) return null;
      return { start: ranges.start(0), end: ranges.end(ranges.length - 1) };
    } catch {
      return null;
    }
  }

  function bufferedCovers(session, time) {
    const sb = session?.sourceBuffer;
    if (!sb) return false;
    try {
      const ranges = sb.buffered;
      for (let i = 0; i < ranges.length; i++) {
        const start = ranges.start(i);
        const end = ranges.end(i);
        if (time < start - 0.05 || time > end + 0.01) continue;
        if (time <= end - 0.12) return true;
        if (durationSec > 0 && end >= durationSec - 0.35) return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  async function trimBuffer(session) {
    const sb = session?.sourceBuffer;
    if (!sb || !isActive(session)) return;
    try {
      const ranges = sb.buffered;
      if (!ranges?.length) return;
      const start = ranges.start(0);
      const end = ranges.end(ranges.length - 1);
      const removeEnd = Math.min(video.currentTime - 15, end - 1);
      if (removeEnd > start + 1 && !sb.updating) {
        sb.remove(start, removeEnd);
        await waitForUpdate(session);
      }
    } catch {
      /* 清理旧缓冲失败不影响播放 */
    }
  }

  async function appendBuffer(session, data) {
    if (!isActive(session)) throw abortError();
    await waitForUpdate(session);
    if (!isActive(session)) throw abortError();
    try {
      session.sourceBuffer.appendBuffer(data);
    } catch (error) {
      if (error?.name === 'QuotaExceededError') {
        await trimBuffer(session);
        if (!isActive(session)) throw abortError();
        await waitForUpdate(session);
        session.sourceBuffer.appendBuffer(data);
      } else {
        throw error;
      }
    }
    await waitForUpdate(session);
  }

  async function consumePendingSegments(session) {
    const items = session.pendingSegments;
    session.pendingSegments = [];
    for (const segment of items) {
      if (!isActive(session)) throw abortError();
      let data;
      if (!session.initAppended && segment.initSegment?.byteLength) {
        data = new Uint8Array(segment.initSegment.byteLength + segment.data.byteLength);
        data.set(segment.initSegment, 0);
        data.set(segment.data, segment.initSegment.byteLength);
        session.initAppended = true;
      } else {
        data = new Uint8Array(segment.data);
      }
      if (data.byteLength) await appendBuffer(session, data);
    }
  }

  async function pushTsBytes(session, bytes) {
    if (!isActive(session)) throw abortError();
    let plain = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (session.firstPush) {
      const sync = findTsSyncOffsetLocal(plain);
      if (sync > 0) plain = plain.subarray(sync);
    }
    const combined = new Uint8Array(session.remainder.length + plain.length);
    combined.set(session.remainder, 0);
    combined.set(plain, session.remainder.length);
    const usable = combined.length - (combined.length % 188);
    session.remainder = combined.slice(usable);
    session.firstPush = false;
    if (!usable) return;
    session.pendingSegments = [];
    session.transmuxer.push(combined.subarray(0, usable));
    session.transmuxer.flush();
    await consumePendingSegments(session);
  }

  async function appendNextSegment(session) {
    if (!isActive(session)) throw abortError();
    const index = session.nextIndex;
    if (index >= totalSegments) return false;
    onProgress({ phase: 'loading', index, total: totalSegments });
    const plain = await loader.loadPlain(index);
    if (!isActive(session)) throw abortError();
    await pushTsBytes(session, plain);
    session.nextIndex = index + 1;
    onProgress({ phase: 'loaded', index, total: totalSegments });
    loader.prefetch(index + 1);
    return true;
  }

  async function waitForBufferWindow(session) {
    while (isActive(session)) {
      const bounds = bufferedBounds(session);
      const end = bounds?.end ?? 0;
      const current = Number(video.currentTime) || 0;
      const ahead = end - current;
      if (ahead < AHEAD_SECONDS || video.ended) return;
      await waitForEvent(video, ['timeupdate', 'seeking', 'play', 'pause'], 800);
    }
  }

  async function pumpSession(session) {
    try {
      while (isActive(session)) {
        if (session.started && !eager) {
          await waitForBufferWindow(session);
          if (!isActive(session)) return;
        }
        if (session.nextIndex >= totalSegments) break;
        await appendNextSegment(session);
        session.started = true;
      }
      if (isActive(session) && session.nextIndex >= totalSegments && !session.ended) {
        if (session.pendingSegments.length) await consumePendingSegments(session);
        if (isActive(session) && session.sourceBuffer) await waitForUpdate(session);
        if (isActive(session) && session.mediaSource?.readyState === 'open') {
          session.ended = true;
          try {
            session.mediaSource.endOfStream();
          } catch {
            /* ignore */
          }
        }
      }
    } catch (error) {
      if (isAbort(error)) return;
      if (isActive(session)) notifyError(error);
    }
  }

  function scheduleSeekRestart(time) {
    if (destroyed) return;
    pendingSeekTime = Math.max(0, Number(time) || 0);
    if (seekTimer) clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      seekTimer = null;
      const target = pendingSeekTime;
      pendingSeekTime = null;
      if (target === null || destroyed) return;
      restartForSeek(target).catch((error) => {
        if (isAbort(error)) return;
        notifyError(error);
      });
    }, 80);
  }

  function onSeeking() {
    if (destroyed || suppressSeek || switchingSource) return;
    const session = activeSession;
    if (!session || !isActive(session)) return;
    const time = Number(video.currentTime) || 0;
    if (bufferedCovers(session, time)) {
      if (seekTimer) {
        clearTimeout(seekTimer);
        seekTimer = null;
      }
      pendingSeekTime = null;
      return;
    }
    scheduleSeekRestart(time);
  }

  async function restartForSeek(requestedTime) {
    if (destroyed) return;
    const myToken = ++restartToken;
    const wasPlaying = !video.paused && !video.ended;
    const originalTarget = Math.max(0, Number(requestedTime) || 0);
    let session = null;
    try {
      await ensureDuration();
      if (destroyed || myToken !== restartToken) return;
      const target = durationSec > 0
        ? Math.min(originalTarget, Math.max(0, durationSec - 0.1))
        : originalTarget;
      let startIndex = segmentIndexForTime(target);
      let attempts = 0;
      let covered = false;
      let reopen = false;
      while (attempts < 4 && !destroyed && myToken === restartToken) {
        attempts += 1;
        reopen = false;
        session = await openSession();
        if (!isActive(session) || myToken !== restartToken) return;
        session.nextIndex = startIndex;
        let appended = 0;
        while (isActive(session) && myToken === restartToken) {
          if (bufferedCovers(session, target)) {
            covered = true;
            break;
          }
          if (session.nextIndex >= totalSegments) break;
          const index = session.nextIndex;
          await appendNextSegment(session);
          if (!isActive(session) || myToken !== restartToken) return;
          appended += 1;
          const bounds = bufferedBounds(session);
          if (!bounds) continue;
          if (index === startIndex) {
            if (bounds.start > target + 0.25 && startIndex > 0) {
              startIndex = Math.max(0, startIndex - 1);
              reopen = true;
              break;
            }
            if (bounds.end < target - 1.5 && bounds.end > 0.5 && attempts <= 2) {
              const processedBytes = (offsets[startIndex] || 0) + (sizes[startIndex] || 0);
              const ratio = target / Math.max(0.5, bounds.end);
              const estimatedOffset = Math.max(0, Math.min(Math.max(0, totalBytes - 1), ratio * processedBytes));
              const newStart = segmentAtByteOffset(estimatedOffset);
              if (newStart > startIndex && newStart < totalSegments) {
                startIndex = newStart;
                reopen = true;
                break;
              }
            }
          }
          if (bufferedCovers(session, target)) {
            covered = true;
            break;
          }
          if (appended >= 4 && bounds.end < target - 1.5 && attempts <= 2) {
            const lastLoaded = Math.min(totalSegments - 1, session.nextIndex - 1);
            const processedBytes = (offsets[lastLoaded] || 0) + (sizes[lastLoaded] || 0);
            const ratio = target / Math.max(0.5, bounds.end);
            const estimatedOffset = Math.max(0, Math.min(Math.max(0, totalBytes - 1), ratio * processedBytes));
            const newStart = segmentAtByteOffset(estimatedOffset);
            if (newStart > startIndex && newStart < totalSegments) {
              startIndex = newStart;
              reopen = true;
              break;
            }
          }
        }
        if (covered || !reopen) break;
      }
      if (destroyed || myToken !== restartToken) return;
      if (!isActive(session)) return;
      const bounds = bufferedBounds(session);
      let actualTarget = target;
      if (bounds) {
        if (actualTarget < bounds.start) actualTarget = bounds.start + 0.02;
        if (actualTarget > bounds.end) actualTarget = Math.max(bounds.start, bounds.end - 0.05);
      }
      suppressSeek = true;
      try {
        video.currentTime = Math.max(0, actualTarget);
      } catch {
        /* ignore */
      }
      suppressSeek = false;
      if (wasPlaying) {
        try {
          await video.play();
        } catch {
          /* 自动播放被拦截时等待用户点击 */
        }
      }
      if (isActive(session) && myToken === restartToken) {
        session.started = true;
        pumpSession(session).catch(() => {});
      }
    } catch (error) {
      if (!isAbort(error)) throw error;
    }
  }

  async function start() {
    mux = await ensureMuxJs();
    if (destroyed) return;
    mime = selectMseMime(probe);
    let first = firstBytesRef;
    if (!first) {
      first = await loader.loadPlain(0);
      firstBytesRef = first;
    }
    if (destroyed) return;
    primeTimeline(first);
    ensureDuration().catch(() => {});
    video.addEventListener('seeking', onSeeking);
    const session = await openSession();
    if (!isActive(session)) return;
    session.nextIndex = 0;
    await appendNextSegment(session);
    if (!isActive(session)) return;
    session.started = true;
    pumpSession(session).catch(() => {});
    try {
      await video.play();
    } catch {
      /* 自动播放被拦截时等待用户点击原生控件 */
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    restartToken += 1;
    if (seekTimer) {
      clearTimeout(seekTimer);
      seekTimer = null;
    }
    pendingSeekTime = null;
    try {
      video.removeEventListener('seeking', onSeeking);
    } catch {
      /* ignore */
    }
    closeActiveSession();
  }

  return {
    start,
    destroy,
    get destroyed() {
      return destroyed;
    },
    get mediaSource() {
      return activeSession?.mediaSource || null;
    }
  };
}
