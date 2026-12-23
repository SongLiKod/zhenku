import { securityState } from './security.js';
import { createSegmentLoader } from './segment-loader.js';
import { detectTsPlayback, generatePosterFromSegmentLoader } from './ts-mse-player.js';

const posterCache = new Map();
const pendingTasks = new Map();

export function clearFallbackPosters() {
  for (const url of posterCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
  posterCache.clear();
  pendingTasks.clear();
}

/**
 * 给已上传但 manifest 没有 poster 的加密 MPEG-TS 视频生成临时封面。
 * 不修改原 manifest / 云端文件，仅在当前会话内存中缓存 object URL。
 */
export async function getFallbackPosterUrl(media) {
  if (!media?.id || media.kind !== 'video' || !media.encrypted) return null;
  if (!media.manifest || media.manifest.poster) return null;
  if (!securityState().unlocked) return null;
  if (posterCache.has(media.id)) return posterCache.get(media.id);
  if (pendingTasks.has(media.id)) return pendingTasks.get(media.id);

  const task = (async () => {
    let loader = null;
    try {
      const mediaForLoader = {
        ...media,
        fileName: media.displayName || media.fileName
      };
      loader = createSegmentLoader(mediaForLoader);
      const tsInfo = await detectTsPlayback(loader, mediaForLoader).catch(() => ({ isTs: false }));
      if (!tsInfo.isTs) return null;
      const blob = await generatePosterFromSegmentLoader(loader, mediaForLoader);
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      posterCache.set(media.id, url);
      return url;
    } catch {
      return null;
    } finally {
      if (loader) loader.dispose();
      pendingTasks.delete(media.id);
    }
  })();
  pendingTasks.set(media.id, task);
  return task;
}
