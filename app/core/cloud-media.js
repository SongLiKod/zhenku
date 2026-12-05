import { kindFromMime } from '../utils.js';

export function buildCloudMedia(manifest, meta) {
  const source = manifest?.source || {};
  const segments = Array.isArray(manifest?.segments) ? manifest.segments : [];
  const sizeBytes = Number(source.sizeBytes) || segments.reduce((sum, segment) => sum + (Number(segment.sizeBytes) || 0), 0);
  return {
    id: manifest.mediaId,
    backendId: meta.backendId,
    backendType: meta.backendType,
    directoryName: meta.directoryName || manifest.storageDirectory || '',
    fileName: source.fileName || '未命名媒体',
    kind: source.kind || kindFromMime(source.mime, source.fileName),
    mime: source.mime || 'application/octet-stream',
    sizeBytes,
    durationSec: Number(source.durationSec) || 0,
    width: Number(source.width) || 0,
    height: Number(source.height) || 0,
    frameRate: source.frameRate || null,
    bitRate: Number(source.bitRate) || 0,
    mode: manifest.mode,
    encrypted: Boolean(manifest.encrypted),
    manifest,
    status: 'uploaded',
    segmentCount: segments.length,
    createdAt: manifest.createdAt || meta.createdAt || null,
    cloud: true,
    remote: true,
    raw: false
  };
}

export function buildRawCloudMedia(meta) {
  return {
    id: `raw_${meta.backendId}_${meta.rawKey || meta.fsid || Math.random().toString(36).slice(2)}`,
    backendId: meta.backendId,
    backendType: meta.backendType,
    directoryName: meta.directoryName || '',
    fileName: meta.fileName || '云端文件',
    kind: meta.kind || kindFromMime(meta.mime, meta.fileName),
    mime: meta.mime || 'application/octet-stream',
    sizeBytes: Number(meta.sizeBytes) || 0,
    durationSec: 0,
    width: 0,
    height: 0,
    frameRate: null,
    bitRate: 0,
    mode: 'raw',
    encrypted: false,
    manifest: null,
    status: 'uploaded',
    segmentCount: 0,
    createdAt: meta.createdAt || null,
    cloud: true,
    remote: true,
    raw: true,
    rawKey: meta.rawKey || null,
    rawUrl: meta.rawUrl || null,
    fsid: meta.fsid || null,
    thumbnailUrl: meta.thumbnailUrl || null
  };
}

export function isMediaFileName(name) {
  const kind = kindFromMime('', name);
  return kind === 'image' || kind === 'video' || kind === 'audio';
}
