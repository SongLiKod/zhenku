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
 * 创建 MSE 流式播放器。start() 在第一片转封装并写入 SourceBuffer 后 resolve，
 * 后续分片在后台按需读取 / 转封装 / 追加，不会等全部分片完成才起播。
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
  let destroyed = false;
  let started = false;
  let ended = false;
  let mediaSource = null;
  let sourceBuffer = null;
  let objectUrl = null;
  let transmuxer = null;
  let nextIndex = 0;
  let remainder = new Uint8Array(0);
  let initAppended = false;
  let pendingSegments = [];
  let seekTarget = 0;
  let errorNotified = false;
  let currentTimeBeforeSeek = 0;

  const totalSegments = loader.table.segments.length;
  const totalBytes = Number(loader.size) || Number(media?.sizeBytes) || 0;
  const eager = totalSegments <= 12 || totalBytes <= 96 * 1024 * 1024;
  const AHEAD_SECONDS = 35;

  const notifyError = (error) => {
    if (destroyed || errorNotified) return;
    errorNotified = true;
    try {
      onError(error);
    } catch {
      /* ignore */
    }
  };

  function readPesPts(bytes, off) {
    if (off + 14 > bytes.length - 0) return null;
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

  function findTsSyncOffset(bytes, limit = 188) {
    const end = Math.min(limit, bytes.length - 188);
    for (let offset = 0; offset < end; offset++) {
      if (bytes[offset] === 0x47 && (offset + 188 >= bytes.length || bytes[offset + 188] === 0x47)) {
        return offset;
      }
    }
    return 0;
  }

  function scanFirstPts(bytes) {
    const sync = findTsSyncOffset(bytes);
    const limit = Math.min(bytes.length, sync + 2 * 1024 * 1024);
    for (let i = sync; i + 188 <= limit; i += 188) {
      if (bytes[i] !== 0x47) continue;
      const pusi = (bytes[i + 1] & 0x40) !== 0;
      if (!pusi) continue;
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
    const sync = findTsSyncOffset(bytes);
    // 从尾部向前扫描最多约 4000 个 TS 包，找到最后一个 PES PTS。
    const packetTotal = Math.floor((bytes.length - sync) / 188);
    const startPacket = Math.max(0, packetTotal - 4000);
    for (let packetIndex = startPacket; packetIndex < packetTotal; packetIndex++) {
      const i = sync + packetIndex * 188;
      if (bytes[i] !== 0x47) continue;
      const pusi = (bytes[i + 1] & 0x40) !== 0;
      if (!pusi) continue;
      const afc = (bytes[i + 3] >> 4) & 3;
      let off = i + 4;
      if (afc === 3) off += 1 + bytes[off];
      if (afc === 2 || off + 14 > i + 188) continue;
      const pts = readPesPts(bytes, off);
      if (pts !== null && (last === null || pts >= last)) last = pts;
    }
    return last;
  }

  const estimateDuration = async () => {
    try {
      if (destroyed || !firstSegment || totalSegments <= 1) return;
      const firstPts = scanFirstPts(firstSegment);
      if (firstPts === null) return;
      const lastBytes = nextIndex >= totalSegments
        ? null
        : await loader.loadPlain(totalSegments - 1);
      if (destroyed) return;
      const lastPts = lastBytes ? scanLastPts(lastBytes) : null;
      if (lastPts === null) return;
      let diff = lastPts - firstPts;
      if (diff < 0) diff += 0x200000000;
      const seconds = diff / 90000;
      if (seconds > 0.5 && Number.isFinite(seconds) && mediaSource?.readyState === 'open') {
        try {
          mediaSource.duration = seconds;
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 时长估算失败不影响播放 */
    }
  };

  const bufferedEnd = () => {
    try {
      if (sourceBuffer?.buffered?.length) return sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
    } catch {
      /* ignore */
    }
    return 0;
  };

  const waitForUpdate = () => new Promise((resolve, reject) => {
    if (!sourceBuffer) {
      reject(new Error('MSE SourceBuffer 未就绪'));
      return;
    }
    if (!sourceBuffer.updating) {
      resolve();
      return;
    }
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('MSE 写入分片失败'));
    };
    const cleanup = () => {
      sourceBuffer.removeEventListener('updateend', onEnd);
      sourceBuffer.removeEventListener('error', onError);
    };
    sourceBuffer.addEventListener('updateend', onEnd);
    sourceBuffer.addEventListener('error', onError);
  });

  const trimBuffer = async () => {
    if (!sourceBuffer || destroyed) return;
    try {
      if (!sourceBuffer.buffered.length) return;
      const start = sourceBuffer.buffered.start(0);
      const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
      const removeEnd = Math.min(video.currentTime - 15, end - 1);
      if (removeEnd > start + 1 && !sourceBuffer.updating) {
        sourceBuffer.remove(start, removeEnd);
        await waitForUpdate();
      }
    } catch {
      /* 清理旧缓冲失败不影响播放 */
    }
  };

  const appendBuffer = async (data) => {
    if (destroyed) return;
    await waitForUpdate();
    if (destroyed) return;
    try {
      sourceBuffer.appendBuffer(data);
    } catch (error) {
      if (error?.name === 'QuotaExceededError') {
        await trimBuffer();
        if (destroyed) return;
        await waitForUpdate();
        sourceBuffer.appendBuffer(data);
      } else {
        throw error;
      }
    }
    await waitForUpdate();
  };

  const consumePendingSegments = async () => {
    const items = pendingSegments;
    pendingSegments = [];
    for (const segment of items) {
      if (destroyed) return;
      let data;
      if (!initAppended && segment.initSegment?.byteLength) {
        data = new Uint8Array(segment.initSegment.byteLength + segment.data.byteLength);
        data.set(segment.initSegment, 0);
        data.set(segment.data, segment.initSegment.byteLength);
        initAppended = true;
      } else {
        data = new Uint8Array(segment.data);
      }
      if (data.byteLength) await appendBuffer(data);
    }
  };

  const pushTsBytes = async (bytes, first = false) => {
    if (destroyed) return;
    const plain = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const combined = new Uint8Array(remainder.length + plain.length);
    combined.set(remainder, 0);
    combined.set(plain, remainder.length);
    const usable = combined.length - (combined.length % 188);
    remainder = combined.slice(usable);
    if (!usable) return;
    const chunk = combined.subarray(0, usable);
    pendingSegments = [];
    transmuxer.push(chunk);
    transmuxer.flush();
    // mux.js 的 data 事件在 push/flush 内同步触发；首片还没拿到 moof 时再等下一片。
    await consumePendingSegments();
    if (first && !initAppended) {
      // 极少数流首个 PES 不完整，继续由后续分片触发 data 事件。
      await Promise.resolve();
    }
  };

  const waitForBufferWindow = async () => {
    while (!destroyed) {
      const end = bufferedEnd();
      const current = Number(video.currentTime) || 0;
      const ahead = end - current;
      const pendingSeek = seekTarget > 0 && end < seekTarget + 1;
      if (ahead < AHEAD_SECONDS || pendingSeek || video.ended) return;
      await waitForEvent(video, ['timeupdate', 'seeking', 'play', 'pause'], 800);
      if (seekTarget > 0 && end >= seekTarget + 1) seekTarget = 0;
    }
  };

  const pumpRemaining = async () => {
    try {
      while (!destroyed && nextIndex < totalSegments) {
        if (started && !eager) await waitForBufferWindow();
        if (destroyed) break;
        const plain = await loader.loadPlain(nextIndex);
        if (destroyed) break;
        onProgress({ phase: 'loading', index: nextIndex, total: totalSegments });
        await pushTsBytes(plain);
        nextIndex += 1;
        onProgress({ phase: 'loaded', index: nextIndex - 1, total: totalSegments });
      }
      if (!destroyed && nextIndex >= totalSegments && !ended) {
        await consumePendingSegments();
        if (sourceBuffer) await waitForUpdate();
        if (mediaSource?.readyState === 'open') {
          ended = true;
          try {
            mediaSource.endOfStream();
          } catch {
            /* ignore */
          }
        }
      }
    } catch (error) {
      notifyError(error);
    }
  };

  const onSeeking = () => {
    const current = Number(video.currentTime) || 0;
    if (current > bufferedEnd() - 0.5) seekTarget = current;
    else if (seekTarget && current <= bufferedEnd()) seekTarget = 0;
    currentTimeBeforeSeek = current;
  };
  const onSeeked = () => {
    if (seekTarget && bufferedEnd() >= seekTarget) seekTarget = 0;
  };

  async function start() {
    const mux = await ensureMuxJs();
    if (destroyed) return;
    const mime = selectMseMime(probe);
    mediaSource = new MediaSource();
    objectUrl = URL.createObjectURL(mediaSource);
    video.src = objectUrl;
    video.preload = 'auto';
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        mediaSource?.removeEventListener('sourceopen', onOpen);
        clearTimeout(timer);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('建立 MSE 播放通道超时'));
      }, 8000);
      mediaSource.addEventListener('sourceopen', onOpen, { once: true });
      mediaSource.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('MSE 媒体源打开失败'));
      }, { once: true });
    });
    if (destroyed) return;
    sourceBuffer = mediaSource.addSourceBuffer(mime);
    try {
      sourceBuffer.mode = 'segments';
    } catch {
      /* 部分浏览器不支持设置 mode */
    }
    transmuxer = new mux.mp4.Transmuxer({ keepOriginalTimestamps: false });
    transmuxer.on('data', (segment) => {
      if (segment) pendingSegments.push(segment);
    });
    const manifestDuration = Number(media?.durationSec) || 0;
    if (manifestDuration > 0 && Number.isFinite(manifestDuration)) {
      try {
        mediaSource.duration = manifestDuration;
      } catch {
        /* duration 由追加数据自动推导 */
      }
    }
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('seeked', onSeeked);

    let firstBytes = firstSegment;
    if (!firstBytes) firstBytes = await loader.loadPlain(0);
    if (destroyed) return;
    firstSegment = firstBytes;
    onProgress({ phase: 'loading', index: 0, total: totalSegments });
    await pushTsBytes(firstBytes, true);
    nextIndex = 1;
    onProgress({ phase: 'loaded', index: 0, total: totalSegments });
    if (!initAppended) {
      // 等下一片一起产生 initSegment；pump 会继续处理。
    }
    started = true;
    pumpRemaining().catch(notifyError);
    if (manifestDuration <= 0 && totalSegments > 1) {
      estimateDuration().catch(() => {});
    }
    try {
      await video.play();
    } catch {
      /* 自动播放被拦截时等待用户点击原生控件 */
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('seeked', onSeeked);
    } catch {
      /* ignore */
    }
    try {
      transmuxer?.off?.('data');
    } catch {
      /* ignore */
    }
    if (objectUrl) {
      const url = objectUrl;
      objectUrl = null;
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    sourceBuffer = null;
    mediaSource = null;
    transmuxer = null;
    pendingSegments = [];
    remainder = new Uint8Array(0);
  }

  return {
    start,
    destroy,
    get destroyed() {
      return destroyed;
    },
    get mediaSource() {
      return mediaSource;
    }
  };
}
