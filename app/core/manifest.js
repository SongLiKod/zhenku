/**
 * 帧库索引（manifest）模型。
 * 字段与 PRD 9.2 对齐，并增加 Web 端演示所需的少量扩展字段。
 */

import { randomBytes } from '../crypto/util.js';

export const SCHEMA_VERSION = '1.0';

export const MODE_LABELS = {
  custom: '模式 A · 自定义无损分片',
  hls: '模式 B · HLS 无损切片'
};

export function modeShort(mode) {
  return mode === 'hls' ? '模式 B' : '模式 A';
}

export function segmentFileName(index, mode) {
  const padded = String(index).padStart(4, '0');
  return mode === 'hls' ? `seg_${padded}.ts` : `${padded}.bin`;
}

function randomHex(bytes = 8) {
  return [...randomBytes(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** 新分片使用随机名，避免一眼看出序号和切片规律。 */
export function randomSegmentName(mode = 'custom') {
  return `${randomHex(8)}.${mode === 'hls' ? 'ts' : 'bin'}`;
}

/** 加密素材在未解锁时展示的匿名媒体名。 */
export function randomMediaName() {
  return `enc_${randomHex(10)}.bin`;
}

export function buildManifest(input) {
  const {
    mediaId,
    mode = 'custom',
    encrypted = false,
    cipher = null,
    privateMeta = null,
    source,
    segments,
    poster = null,
    storageDirectory = null,
    slice = {},
    backend = null,
    createdAt = new Date().toISOString()
  } = input;

  return {
    mediaId,
    schemaVersion: SCHEMA_VERSION,
    mode,
    encrypted,
    cipher: encrypted ? cipher : null,
    privateMeta: encrypted ? (privateMeta || null) : null,
    source,
    segments,
    poster,
    storageDirectory: storageDirectory || null,
    slice: {
      strategy: mode === 'hls' ? 'hls-byte-chunk' : 'byte-chunk',
      segmentSizeBytes: slice.segmentSizeBytes || 0,
      configuredSegmentSizeBytes: slice.configuredSegmentSizeBytes || slice.segmentSizeBytes || 0,
      segmentSizeRangeBytes: slice.segmentSizeRangeBytes || null,
      actualSegmentSizeRangeBytes: slice.actualSegmentSizeRangeBytes || null,
      segmentCount: segments.length,
      hlsDurationSec: slice.hlsDurationSec || null,
      hlsDurationRangeSec: slice.hlsDurationRangeSec || null,
      actualHlsDurationRangeSec: slice.actualHlsDurationRangeSec || null,
      randomized: Boolean(slice.randomized),
      // Web Demo 说明：浏览器端无法调用 ffmpeg 做真正的 TS 封装。
      // 切片仍是逐字节无损的，播放时按索引重组；桌面/移动端可替换为真实 HLS。
      engine: slice.engine || 'web-byte-chunk',
      lossless: true
    },
    backend,
    createdAt
  };
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('索引不是有效对象');
  if (!manifest.mediaId || typeof manifest.mediaId !== 'string') throw new Error('索引缺少 mediaId');
  if (!manifest.schemaVersion) throw new Error('索引缺少 schemaVersion');
  const major = String(manifest.schemaVersion).split('.')[0];
  if (major !== '1') throw new Error(`不兼容的索引版本：${manifest.schemaVersion}`);
  if (manifest.mode !== 'custom' && manifest.mode !== 'hls') throw new Error('索引 mode 非法');
  if (!manifest.source || !manifest.source.fileName) throw new Error('索引缺少源文件信息');
  if (!Array.isArray(manifest.segments) || manifest.segments.length === 0) throw new Error('索引缺少分片清单');
  if (typeof manifest.encrypted !== 'boolean') throw new Error('索引缺少 encrypted 标记');
  if (manifest.encrypted && (!manifest.cipher || !manifest.cipher.algorithm)) throw new Error('加密索引缺少 cipher 信息');

  manifest.segments.forEach((segment, position) => {
    if (!segment || typeof segment !== 'object') throw new Error('分片条目非法');
    if (segment.index !== position) throw new Error('分片序号不连续');
    if (!segment.fileName) throw new Error(`分片 ${position} 缺少文件名`);
    if (typeof segment.sizeBytes !== 'number' || segment.sizeBytes < 0) throw new Error(`分片 ${position} 大小非法`);
    if (!segment.sha256) throw new Error(`分片 ${position} 缺少 sha256`);
    if (manifest.encrypted && (!segment.nonce || !segment.tag)) throw new Error(`分片 ${position} 缺少加密字段`);
  });
  return true;
}

export function countSegments(sizeBytes, segmentSizeBytes) {
  if (!sizeBytes || !segmentSizeBytes) return 0;
  return Math.max(1, Math.ceil(sizeBytes / segmentSizeBytes));
}

export function estimateManifestSize(segmentCount) {
  return Math.max(1024, segmentCount * 260);
}

/** 仅用于导出给外部播放器参考；自定义加密层存在时不可直接播放。 */
export function buildHlsPlaylist(manifest) {
  const target = Math.max(1, Math.ceil(manifest.slice?.hlsDurationSec || 6));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    `#EXT-X-TARGETDURATION:${target}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `# 帧库索引 · schema ${manifest.schemaVersion} · ${manifest.encrypted ? '加密分片（需客户端解密）' : '未加密'}`
  ];
  for (const segment of manifest.segments) {
    const duration = Math.max(0.001, Number(segment.endSec - segment.startSec) || target);
    lines.push(`#EXTINF:${duration.toFixed(3)},`);
    if (manifest.encrypted) lines.push('# 分片为帧库自定义加密层，直接播放无效');
    lines.push(segment.fileName);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

export function manifestFileName(mode) {
  return mode === 'hls' ? 'index.m3u8' : 'manifest.json';
}
