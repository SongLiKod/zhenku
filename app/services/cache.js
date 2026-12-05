import { dbAll, dbDelete, dbGet, dbPut } from '../db.js';
import { getSettings } from './settings.js';

// 只缓存加密后的分片，确保任何情况下缓存目录都不残留明文。
const STORE = 'cache';

function cacheKey(backendId, mediaId, index) {
  return `${backendId}::${mediaId}::seg::${index}`;
}

export async function getCachedSegment(backendId, mediaId, index) {
  const record = await dbGet(STORE, cacheKey(backendId, mediaId, index));
  if (!record) return null;
  return record.blob;
}

export async function putCachedSegment(backendId, mediaId, index, blob) {
  const limit = Number(getSettings().cacheLimitMB) || 0;
  if (limit <= 0) return;
  await dbPut(STORE, {
    key: cacheKey(backendId, mediaId, index),
    blob,
    size: blob.size || 0,
    createdAt: new Date().toISOString()
  });
  await enforceLimit(limit * 1024 * 1024);
}

/** 删除某个后端的单分片缓存（校验失败时清理错误缓存）。 */
export async function deleteCachedSegment(backendId, mediaId, index) {
  try {
    await dbDelete(STORE, cacheKey(backendId, mediaId, index));
  } catch {
    /* 缓存清理失败不影响播放回退 */
  }
}

async function enforceLimit(limitBytes) {
  const all = await dbAll(STORE);
  let total = all.reduce((sum, record) => sum + (record.size || 0), 0);
  if (total <= limitBytes) return;
  const sorted = all.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  for (const record of sorted) {
    if (total <= limitBytes) break;
    await dbDelete(STORE, record.key);
    total -= record.size || 0;
  }
}

export async function clearCache() {
  const all = await dbAll(STORE);
  const freed = all.reduce((sum, record) => sum + (record.size || 0), 0);
  await Promise.all(all.map((record) => dbDelete(STORE, record.key)));
  return { freed, count: all.length };
}

export async function cacheUsage() {
  const all = await dbAll(STORE);
  return {
    bytes: all.reduce((sum, record) => sum + (record.size || 0), 0),
    count: all.length
  };
}

export async function clearMediaCache(backendId, mediaId) {
  const all = await dbAll(STORE);
  const prefix = `${backendId}::${mediaId}::`;
  const matched = all.filter((record) => record.key.startsWith(prefix));
  await Promise.all(matched.map((record) => dbDelete(STORE, record.key)));
  return matched.length;
}
