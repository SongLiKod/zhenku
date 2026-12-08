import { openPrivateMetadata } from '../core/private-meta.js';
import { requireMasterKey, securityState } from './security.js';

/** 锁定状态下显示的匿名名称，不包含任何源文件名信息。 */
export function maskedMediaName(media) {
  const id = String(media?.id || 'unknown')
    .replace(/[^a-z0-9]/gi, '')
    .slice(-10)
    .toLowerCase() || 'unknown';
  return `enc_${id}.bin`;
}

export function isMediaLocked(media) {
  return Boolean(media?.encrypted) && !securityState().unlocked;
}

/**
 * 同步显示名：锁定加密素材时返回匿名名；未锁定返回已解析的 displayName 或原始 fileName。
 * 云端加密素材在解锁后还需要 resolveMediaDisplayName() 解密 manifest.privateMeta。
 */
export function mediaDisplayName(media) {
  if (!media) return '';
  if (isMediaLocked(media)) return maskedMediaName(media);
  return media.displayName || media.fileName || maskedMediaName(media);
}

/** 异步解析显示名；解锁后从 privateMeta 还原原始文件名。 */
export async function resolveMediaDisplayName(media) {
  if (!media) return '';
  if (isMediaLocked(media)) return maskedMediaName(media);
  // 锁定状态下附加的 displayName 是匿名名；解锁后应继续尝试 privateMeta 还原。
  if (media.displayName && media.displayName !== maskedMediaName(media)) return media.displayName;
  if (media.encrypted && media.manifest?.privateMeta && securityState().unlocked) {
    try {
      const key = requireMasterKey();
      const meta = openPrivateMetadata(key, media.id, media.manifest.privateMeta);
      if (meta?.fileName) return meta.fileName;
    } catch {
      /* privateMeta 损坏或密钥不匹配时退回当前名称 */
    }
  }
  return media.fileName || maskedMediaName(media);
}

export async function attachDisplayName(media) {
  return { ...media, displayName: await resolveMediaDisplayName(media) };
}

/** 锁定状态下给详情页 / 索引弹窗使用的脱敏 manifest。 */
export function redactManifestForDisplay(media) {
  const manifest = media?.manifest;
  if (!manifest || !isMediaLocked(media)) return manifest;
  const clone = JSON.parse(JSON.stringify(manifest));
  clone.source = {
    ...(clone.source || {}),
    fileName: maskedMediaName(media)
  };
  if (clone.storageDirectory) clone.storageDirectory = null;
  delete clone.privateMeta;
  return clone;
}
