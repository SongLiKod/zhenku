import { kvDelete, kvGet, kvSet } from '../db.js';
import { buildCloudMedia, buildRawCloudMedia, isMediaFileName } from '../core/cloud-media.js';
import { validateManifest } from '../core/manifest.js';
import { ensureFileExtension, sleep } from '../utils.js';
import { ensureOAuthToken, invalidateOAuthToken } from '../services/oauth-tokens.js';
import { decodeJson, remoteRequest } from './remote-http.js';
import {
  GOOGLE_DRIVE_SCOPE,
  refreshGoogleAccessToken
} from './google-drive-auth.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const ROOT_CACHE_MS = 5 * 60 * 1000;

export function sanitizeGoogleSegment(value, fallback = 'media') {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  return text.slice(0, 120) || fallback;
}

export function parseGoogleDriveKey(key) {
  const parts = String(key || '').split('::');
  return {
    backendId: parts[0] || '',
    mediaId: parts[1] || '',
    kind: parts[2] || '',
    index: parts[3] || '0'
  };
}

export function googleDriveFileName(key, meta = null) {
  if (meta?.remoteName) return meta.remoteName;
  const { kind, index } = parseGoogleDriveKey(key);
  if (kind === 'manifest') return 'manifest.json';
  if (kind === 'poster') return 'poster.jpg';
  if (kind === 'seg') return `seg_${String(index || 0).padStart(4, '0')}.bin`;
  return 'blob.bin';
}

function escapeDriveQuery(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function googleDriveFileUrl(id) {
  return `${DRIVE}/files/${encodeURIComponent(id)}`;
}

export function googleDriveContentUrl(id) {
  return `${googleDriveFileUrl(id)}?alt=media`;
}

export class GoogleDriveAdapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = 'google-drive';
    this.fileCache = new Map();
    this.rootFolder = null;
    this.lastListWarning = null;
  }

  get config() {
    if (!this.backend.config) this.backend.config = {};
    return this.backend.config;
  }

  get proxyUrl() {
    return this.config.proxyUrl || '/api/webdav-proxy';
  }

  rootFolderName() {
    return sanitizeGoogleSegment(this.config.rootFolderName || 'Zhenku', 'Zhenku');
  }

  async token(force = false) {
    if (force) invalidateOAuthToken(this.backend);
    return ensureOAuthToken(
      this.backend,
      (config) => refreshGoogleAccessToken({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        refreshToken: config.refreshToken,
        proxyUrl: this.proxyUrl
      }),
      { missingMessage: 'Google Drive 授权已过期，请重新授权' }
    );
  }

  async request(method, url, { headers = {}, body = null, attempts = 3 } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const accessToken = await this.token(attempt > 0);
        const response = await remoteRequest({
          method,
          url,
          headers: { authorization: `Bearer ${accessToken}`, ...headers },
          body,
          proxyUrl: this.proxyUrl
        });
        if (response.status === 401 && attempt < attempts - 1) {
          invalidateOAuthToken(this.backend);
          continue;
        }
        if ([429, 502, 503, 504].includes(response.status) && attempt < attempts - 1) {
          const retryAfter = Number(response.headers?.['retry-after'] || 0);
          await sleep(retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 600 * 2 ** attempt);
          continue;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (attempt < attempts - 1) {
          await sleep(600 * 2 ** attempt);
          continue;
        }
        throw error;
      }
    }
    throw lastError || new Error('Google Drive 请求失败');
  }

  async listChildren(folderId, { useCache = true } = {}) {
    if (useCache && this.fileCache.has(folderId)) return this.fileCache.get(folderId);
    const files = [];
    let pageToken = '';
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({
        q: `'${escapeDriveQuery(folderId)}' in parents and trashed=false`,
        fields: 'files(id,name,size,mimeType,modifiedTime),nextPageToken',
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      });
      if (pageToken) params.set('pageToken', pageToken);
      const response = await this.request('GET', `${DRIVE}/files?${params.toString()}`);
      if (response.status !== 200) {
        throw new Error(`Google Drive 列举失败：HTTP ${response.status}`);
      }
      const data = decodeJson(response);
      if (Array.isArray(data?.files)) files.push(...data.files);
      pageToken = data?.nextPageToken || '';
      if (!pageToken) break;
    }
    if (useCache) this.fileCache.set(folderId, files);
    return files;
  }

  clearFolderCache(folderId) {
    if (folderId) this.fileCache.delete(folderId);
    else this.fileCache.clear();
  }

  async findFolder(name, parentId) {
    const children = await this.listChildren(parentId);
    return children.find((entry) => entry.mimeType === FOLDER_MIME && entry.name === name) || null;
  }

  async createFolder(name, parentId) {
    const response = await this.request('POST', `${DRIVE}/files?fields=id,name,mimeType`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] })
    });
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`Google Drive 创建目录失败：HTTP ${response.status}`);
    }
    this.clearFolderCache(parentId);
    return decodeJson(response);
  }

  async ensureRoot() {
    if (this.rootFolder) return this.rootFolder;
    const name = this.rootFolderName();
    let folder = await this.findFolder(name, 'root');
    if (!folder) folder = await this.createFolder(name, 'root');
    this.rootFolder = folder;
    return folder;
  }

  async ensureFolder(name, parentId) {
    const clean = sanitizeGoogleSegment(name);
    let folder = await this.findFolder(clean, parentId);
    if (!folder) folder = await this.createFolder(clean, parentId);
    return folder;
  }

  async resolveMediaFolder(mediaId, { create = false, folderName = '' } = {}) {
    const root = await this.ensureRoot();
    const legacy = sanitizeGoogleSegment(mediaId);
    const preferred = folderName ? sanitizeGoogleSegment(folderName) : legacy;
    let folder = await this.findFolder(preferred, root.id);
    if (!folder && preferred !== legacy) {
      folder = await this.findFolder(legacy, root.id);
    }
    if (!folder && create) folder = await this.createFolder(preferred, root.id);
    return { root, folder, name: folder?.name || preferred };
  }

  async findFile(mediaId, fileName, { createFolder = false, folderName = '' } = {}) {
    const { folder } = await this.resolveMediaFolder(mediaId, { create: createFolder, folderName });
    if (!folder) return null;
    const files = await this.listChildren(folder.id);
    return files.find((entry) => entry.name === fileName && entry.mimeType !== FOLDER_MIME) || null;
  }

  async auth() {
    await this.token();
    return { ok: true };
  }

  async testConnection() {
    const response = await this.request('GET', `${DRIVE}/about?fields=user(displayName,emailAddress),storageQuota`);
    if (response.status !== 200) {
      throw new Error(`Google Drive 连接失败：HTTP ${response.status}`);
    }
    const data = decodeJson(response);
    await this.ensureRoot();
    const user = data?.user?.displayName || data?.user?.emailAddress || '';
    return { ok: true, message: user ? `Google Drive 已连接：${user}` : 'Google Drive 目录可读写' };
  }

  async mkdir() {
    await this.ensureRoot();
    return true;
  }

  async upload(key, blob, meta = null) {
    const { mediaId, kind } = parseGoogleDriveKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const { folder } = await this.resolveMediaFolder(mediaId, { create: true, folderName });
    if (!folder) throw new Error('Google Drive 媒体目录创建失败');
    const name = googleDriveFileName(key, meta);
    const metadata = {
      name,
      parents: [folder.id],
      appProperties: { zhenkuKey: key }
    };
    const init = await this.request(
      'POST',
      `${UPLOAD}/files?uploadType=resumable&fields=id,name,size`,
      {
        headers: {
          'content-type': 'application/json; charset=UTF-8',
          'x-upload-content-type': blob.type || 'application/octet-stream',
          'x-upload-content-length': String(blob.size)
        },
        body: JSON.stringify(metadata)
      }
    );
    const location = init.headers?.location;
    if ((init.status !== 200 && init.status !== 201) || !location) {
      throw new Error(`Google Drive 初始化上传失败：HTTP ${init.status}`);
    }
    const uploaded = await remoteRequest({
      method: 'PUT',
      url: location,
      headers: { 'content-type': blob.type || 'application/octet-stream' },
      body: blob,
      proxyUrl: this.proxyUrl
    });
    if (uploaded.status !== 200 && uploaded.status !== 201) {
      throw new Error(`Google Drive 上传失败：HTTP ${uploaded.status}`);
    }
    // 只有索引上传完成后才刷新列表缓存，避免每个分片都清空目录缓存。
    if (kind === 'manifest') this.clearFolderCache(folder.id);
    return { key, size: blob.size };
  }

  async download(key, meta = null) {
    const { mediaId } = parseGoogleDriveKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const file = await this.findFile(mediaId, googleDriveFileName(key, meta), { folderName });
    if (!file) throw new Error(`Google Drive 文件不存在：${key}`);
    const response = await this.request('GET', googleDriveContentUrl(file.id));
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`Google Drive 下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers?.['content-type'] || 'application/octet-stream'
    });
  }

  async stat(key, meta = null) {
    const { mediaId } = parseGoogleDriveKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const file = await this.findFile(mediaId, googleDriveFileName(key, meta), { folderName });
    if (!file) return null;
    return {
      key,
      size: Number(file.size) || 0,
      createdAt: file.modifiedTime || null
    };
  }

  async remove(key) {
    const { mediaId } = parseGoogleDriveKey(key);
    const file = await this.findFile(mediaId, googleDriveFileName(key));
    if (!file) return;
    const response = await this.request('DELETE', googleDriveFileUrl(file.id));
    if (![200, 204, 404].includes(response.status)) {
      throw new Error(`Google Drive 删除失败：HTTP ${response.status}`);
    }
    this.clearFolderCache(file.parents?.[0]);
  }

  async removePrefix(prefix, context = null) {
    const { mediaId } = parseGoogleDriveKey(prefix);
    if (!mediaId) return 0;
    const folderName = String(
      context?.manifest?.storageDirectory || context?.remoteDirectory || context?.directoryName || ''
    ).trim();
    const { root, folder, name } = await this.resolveMediaFolder(mediaId, { folderName });
    if (!folder) return 0;
    const response = await this.request('DELETE', googleDriveFileUrl(folder.id));
    this.clearFolderCache(folder.id);
    this.clearFolderCache(root.id);
    if ([200, 204].includes(response.status)) return 1;
    if (response.status === 404) return 0;
    throw new Error(`Google Drive 删除目录失败：HTTP ${response.status}（${name}）`);
  }

  async list(prefix) {
    const { mediaId } = parseGoogleDriveKey(prefix);
    const { folder } = await this.resolveMediaFolder(mediaId);
    if (!folder) return [];
    const files = await this.listChildren(folder.id);
    return files.map((entry) => ({
      key: entry.name,
      size: Number(entry.size) || 0,
      createdAt: entry.modifiedTime || null
    }));
  }

  async getResolvedUrl(key) {
    const { mediaId } = parseGoogleDriveKey(key);
    const file = await this.findFile(mediaId, googleDriveFileName(key));
    return file ? googleDriveContentUrl(file.id) : null;
  }

  async readRootChildren() {
    try {
      const cached = await kvGet(`gdrive-root:${this.id}`, null);
      if (cached && Date.now() - Number(cached.time || 0) < ROOT_CACHE_MS && Array.isArray(cached.entries)) {
        return cached.entries;
      }
    } catch {
      /* ignore */
    }
    const entries = await this.listChildren('root', { useCache: false });
    try {
      await kvSet(`gdrive-root:${this.id}`, { time: Date.now(), entries });
    } catch {
      /* ignore */
    }
    return entries;
  }

  async clearRootCache() {
    await kvDelete(`gdrive-root:${this.id}`).catch(() => {});
  }

  async listRemoteMedia(options = {}) {
    const appOnly = Boolean(options.appOnly);
    this.lastListWarning = null;
    let warning = null;
    const items = [];
    const root = await this.ensureRoot();
    const rootEntries = await this.listChildren(root.id);
    const folders = rootEntries.filter((entry) => entry.mimeType === FOLDER_MIME).slice(0, 80);
    for (const folder of folders) {
      try {
        const files = await this.listChildren(folder.id);
        const manifestEntry = files.find((entry) => entry.name === 'manifest.json');
        if (!manifestEntry) continue;
        const response = await this.request('GET', googleDriveContentUrl(manifestEntry.id));
        if (response.status !== 200) continue;
        const manifest = JSON.parse(new TextDecoder().decode(response.body));
        validateManifest(manifest);
        items.push(buildCloudMedia(manifest, {
          backendId: this.id,
          backendType: 'google-drive',
          directoryName: folder.name,
          createdAt: folder.modifiedTime
        }));
      } catch (error) {
        if (/HTTP (429|502|503|504)/.test(error.message)) {
          warning = error.message;
          break;
        }
        /* 单个目录失败不影响其它目录 */
      }
    }

    if (!appOnly) {
      try {
        const rootFiles = await this.readRootChildren();
        for (const entry of rootFiles) {
          if (entry.mimeType === FOLDER_MIME || !isMediaFileName(entry.name)) continue;
          items.push(buildRawCloudMedia({
            backendId: this.id,
            backendType: 'google-drive',
            fileName: entry.name,
            sizeBytes: entry.size,
            createdAt: entry.modifiedTime,
            rawKey: entry.id,
            rawUrl: googleDriveContentUrl(entry.id)
          }));
        }
      } catch (error) {
        if (!items.length) throw error;
        warning = warning || error.message;
      }
    }

    this.lastListWarning = warning;
    return items;
  }

  async listRawMediaPage(cursor = '', limit = 10) {
    const rootFiles = await this.readRootChildren();
    const raw = rootFiles
      .filter((entry) => entry.mimeType !== FOLDER_MIME && isMediaFileName(entry.name))
      .map((entry) => buildRawCloudMedia({
        backendId: this.id,
        backendType: 'google-drive',
        fileName: entry.name,
        sizeBytes: entry.size,
        createdAt: entry.modifiedTime,
        rawKey: entry.id,
        rawUrl: googleDriveContentUrl(entry.id)
      }));
    const start = Math.max(0, Number(cursor) || 0);
    const end = start + Math.max(1, Number(limit) || 10);
    const next = end < raw.length ? String(end) : null;
    return { items: raw.slice(start, end), cursor: next, hasMore: Boolean(next), warning: this.lastListWarning };
  }

  async downloadRaw(item) {
    if (!item?.rawKey) throw new Error('缺少 Google Drive 文件 ID');
    const response = await this.request('GET', googleDriveContentUrl(item.rawKey));
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`Google Drive 下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers?.['content-type'] || item.mime || 'application/octet-stream'
    });
  }

  async deleteCloudItem(item) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少 Google Drive 文件 ID');
      const response = await this.request('DELETE', googleDriveFileUrl(item.rawKey));
      if (![200, 204, 404].includes(response.status)) {
        throw new Error(`Google Drive 删除失败：HTTP ${response.status}`);
      }
      await this.clearRootCache();
      return { deleted: 1 };
    }
    const removed = await this.removePrefix(`${this.id}::${item.id}::`, item);
    return { deleted: removed };
  }

  async renameCloudItem(item, newName) {
    if (!item) throw new Error('缺少云端媒体信息');
    const name = ensureFileExtension(newName, item.fileName);
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少 Google Drive 文件 ID');
      const response = await this.request('PATCH', googleDriveFileUrl(item.rawKey), {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name })
      });
      if (response.status !== 200) {
        throw new Error(`Google Drive 重命名失败：HTTP ${response.status}`);
      }
      await this.clearRootCache();
      return { name };
    }
    if (!item.manifest) throw new Error('该云端媒体缺少索引，无法重命名');
    const folderName = String(item.manifest.storageDirectory || item.directoryName || '').trim();
    const { folder } = await this.resolveMediaFolder(item.id, { folderName });
    if (!folder) throw new Error('Google Drive 媒体目录不存在');
    const files = await this.listChildren(folder.id);
    const manifestEntry = files.find((entry) => entry.name === 'manifest.json');
    if (!manifestEntry) throw new Error('Google Drive 索引文件不存在');
    const updated = {
      ...item.manifest,
      source: { ...item.manifest.source, fileName: name }
    };
    const response = await this.request(
      'PATCH',
      `${UPLOAD}/files/${encodeURIComponent(manifestEntry.id)}?uploadType=media`,
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(updated, null, 2)
      }
    );
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`Google Drive 更新索引失败：HTTP ${response.status}`);
    }
    this.clearFolderCache(folder.id);
    return { name };
  }

  /** 惰性解析单个分片：目录列表只取一次，分片文件 id 按需查找。 */
  async createStreamResolver(media) {
    if (!media?.manifest) return null;
    const proxyUrl = this.proxyUrl;
    const segments = new Map((media.manifest.segments || []).map((segment) => [segment.index, segment]));
    let prepared = null;
    const prepare = async () => {
      const accessToken = await this.token();
      const headers = { authorization: `Bearer ${accessToken}` };
      const folderName = String(media.manifest?.storageDirectory || media.directoryName || '').trim();
      const { folder } = await this.resolveMediaFolder(media.id, { folderName });
      if (!folder) throw new Error('Google Drive 媒体目录不存在');
      const files = await this.listChildren(folder.id);
      return { headers, byName: new Map(files.map((entry) => [entry.name, entry])) };
    };
    return {
      resolveSegment: async (index) => {
        const segment = segments.get(index);
        if (!segment) throw new Error(`Google Drive 分片 ${index} 不存在`);
        if (!prepared) {
          prepared = prepare().catch((error) => {
            prepared = null;
            throw error;
          });
        }
        const context = await prepared;
        const name = segment.remoteName
          || googleDriveFileName(`${this.id}::${media.id}::seg::${segment.index}`);
        const file = context.byName.get(name);
        if (!file) throw new Error(`Google Drive 分片不存在：${name}`);
        return {
          url: googleDriveContentUrl(file.id),
          headers: context.headers,
          proxyUrl
        };
      }
    };
  }

  async buildStreamSpec(media, options = {}) {
    if (!media?.manifest || (media.encrypted && !options.allowEncrypted)) return null;
    const accessToken = await this.token();
    const headers = { authorization: `Bearer ${accessToken}` };
    const folderName = String(media.manifest?.storageDirectory || media.directoryName || '').trim();
    const { folder } = await this.resolveMediaFolder(media.id, { folderName });
    if (!folder) return null;
    const files = await this.listChildren(folder.id);
    const byName = new Map(files.map((entry) => [entry.name, entry]));
    const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
    const specs = [];
    let offset = 0;
    for (const segment of segments) {
      const name = segment.remoteName
        || googleDriveFileName(`${this.id}::${media.id}::seg::${segment.index}`);
      const file = byName.get(name);
      if (!file) throw new Error(`Google Drive 分片不存在：${name}`);
      const start = offset;
      const end = start + Number(segment.sizeBytes || 0);
      specs.push({
        start,
        end,
        url: googleDriveContentUrl(file.id),
        headers,
        ...(media.encrypted ? {
          nonce: segment.nonce,
          tag: segment.tag,
          sha256: segment.sha256
        } : {})
      });
      offset = end;
    }
    return {
      size: offset || media.sizeBytes,
      contentType: media.mime || 'application/octet-stream',
      segments: specs
    };
  }

  async buildRawStreamSpec(item) {
    if (!item?.rawKey) return null;
    const accessToken = await this.token();
    return {
      size: Number(item.sizeBytes) || 0,
      contentType: item.mime || 'application/octet-stream',
      segments: [{
        start: 0,
        end: Number(item.sizeBytes) || 0,
        url: googleDriveContentUrl(item.rawKey),
        headers: { authorization: `Bearer ${accessToken}` }
      }]
    };
  }
}
