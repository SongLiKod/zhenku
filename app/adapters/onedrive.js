import { kvDelete, kvGet, kvSet } from '../db.js';
import { buildCloudMedia, buildRawCloudMedia, isMediaFileName } from '../core/cloud-media.js';
import { validateManifest } from '../core/manifest.js';
import { ensureFileExtension, sleep } from '../utils.js';
import { ensureOAuthToken, invalidateOAuthToken } from '../services/oauth-tokens.js';
import { decodeJson, remoteRequest } from './remote-http.js';
import { ONEDRIVE_DEFAULT_SCOPE, refreshOneDriveAccessToken } from './onedrive-auth.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const ROOT_CACHE_MS = 5 * 60 * 1000;

export function sanitizeOneDriveSegment(value, fallback = 'media') {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  return text.slice(0, 120) || fallback;
}

export function sanitizeOneDrivePath(path) {
  return String(path || '')
    .split('/')
    .filter(Boolean)
    .map((part) => sanitizeOneDriveSegment(part))
    .join('/');
}

export function parseOneDriveKey(key) {
  const parts = String(key || '').split('::');
  return {
    backendId: parts[0] || '',
    mediaId: parts[1] || '',
    kind: parts[2] || '',
    index: parts[3] || '0'
  };
}

export function oneDriveFileName(key, meta = null) {
  if (meta?.remoteName) return meta.remoteName;
  const { kind, index } = parseOneDriveKey(key);
  if (kind === 'manifest') return 'manifest.json';
  if (kind === 'poster') return 'poster.jpg';
  if (kind === 'seg') return `seg_${String(index || 0).padStart(4, '0')}.bin`;
  return 'blob.bin';
}

function encodeGraphPath(path) {
  return String(path || '')
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

export function oneDriveItemUrl(path) {
  return `${GRAPH}/me/drive/root:/${encodeGraphPath(path)}`;
}

export function oneDriveContentUrl(path) {
  return `${oneDriveItemUrl(path)}:/content`;
}

export function oneDriveChildrenUrl(path) {
  return `${oneDriveItemUrl(path)}:/children`;
}

function oneDriveItemByIdUrl(id) {
  return `${GRAPH}/me/drive/items/${encodeURIComponent(id)}`;
}

export class OneDriveAdapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = 'onedrive';
    this.folderPromises = new Map();
    this.lastListWarning = null;
  }

  get config() {
    if (!this.backend.config) this.backend.config = {};
    return this.backend.config;
  }

  get proxyUrl() {
    return this.config.proxyUrl || '/api/webdav-proxy';
  }

  rootPath() {
    return sanitizeOneDrivePath(this.config.rootPath || 'Zhenku') || 'Zhenku';
  }

  mediaPath(mediaId, folderName = null) {
    const folder = sanitizeOneDriveSegment(folderName || mediaId || 'media', 'media');
    return `${this.rootPath()}/${folder}`;
  }

  folderMetaName(mediaId, meta = null) {
    const explicit = String(
      meta?.remoteDirectory || meta?.storageDirectory || meta?.directoryName || ''
    ).trim();
    return sanitizeOneDriveSegment(explicit || mediaId || 'media', 'media');
  }

  folderCandidates(mediaId, meta = null) {
    const preferred = this.folderMetaName(mediaId, meta);
    const legacy = sanitizeOneDriveSegment(mediaId || 'media', 'media');
    return preferred === legacy ? [legacy] : [preferred, legacy];
  }

  async findExistingFolderPath(mediaId, meta = null) {
    for (const name of this.folderCandidates(mediaId, meta)) {
      const path = this.mediaPath(mediaId, name);
      const response = await this.request('GET', oneDriveItemUrl(path));
      if (response.status === 200) return path;
      if (response.status !== 404) {
        throw new Error(`OneDrive 查询目录失败：HTTP ${response.status}`);
      }
    }
    return null;
  }

  async token(force = false) {
    if (force) invalidateOAuthToken(this.backend);
    return ensureOAuthToken(
      this.backend,
      (config) => refreshOneDriveAccessToken({
        clientId: config.clientId,
        tenant: config.tenant || 'common',
        scope: config.scope || ONEDRIVE_DEFAULT_SCOPE,
        refreshToken: config.refreshToken,
        proxyUrl: this.proxyUrl
      })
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
    throw lastError || new Error('OneDrive 请求失败');
  }

  async ensureFolder(path) {
    const clean = sanitizeOneDrivePath(path);
    if (!clean) return null;
    if (this.folderPromises.has(clean)) return this.folderPromises.get(clean);
    const task = (async () => {
      const existing = await this.request('GET', oneDriveItemUrl(clean));
      if (existing.status === 200) return decodeJson(existing);
      if (existing.status !== 404) {
        throw new Error(`OneDrive 查询目录失败：HTTP ${existing.status}`);
      }
      const parts = clean.split('/');
      const name = parts[parts.length - 1];
      const parent = parts.slice(0, -1).join('/');
      if (parent) await this.ensureFolder(parent);
      const createUrl = parent ? oneDriveChildrenUrl(parent) : `${GRAPH}/me/drive/root/children`;
      const created = await this.request('POST', createUrl, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name,
          folder: {},
          '@microsoft.graph.conflictBehavior': 'fail'
        })
      });
      if ([200, 201].includes(created.status)) return decodeJson(created);
      if (created.status === 409) {
        const conflict = await this.request('GET', oneDriveItemUrl(clean));
        if (conflict.status === 200) return decodeJson(conflict);
      }
      throw new Error(`OneDrive 创建目录失败：HTTP ${created.status}`);
    })();
    this.folderPromises.set(clean, task);
    try {
      return await task;
    } catch (error) {
      this.folderPromises.delete(clean);
      throw error;
    }
  }

  async listChildrenById(id) {
    const items = [];
    let url = `${oneDriveItemByIdUrl(id)}/children`;
    for (let page = 0; page < 20 && url; page++) {
      const response = await this.request('GET', url);
      if (response.status === 404) return items;
      if (response.status !== 200) {
        throw new Error(`OneDrive 列举失败：HTTP ${response.status}`);
      }
      const data = decodeJson(response);
      if (Array.isArray(data?.value)) items.push(...data.value);
      url = data?.['@odata.nextLink'] || '';
    }
    return items;
  }

  async listRootChildren() {
    const items = [];
    let url = `${GRAPH}/me/drive/root/children`;
    for (let page = 0; page < 20 && url; page++) {
      const response = await this.request('GET', url);
      if (response.status !== 200) {
        throw new Error(`OneDrive 根目录列举失败：HTTP ${response.status}`);
      }
      const data = decodeJson(response);
      if (Array.isArray(data?.value)) items.push(...data.value);
      url = data?.['@odata.nextLink'] || '';
    }
    return items;
  }

  async cachedRootChildren(key, loader) {
    try {
      const cached = await kvGet(key, null);
      if (cached && Date.now() - Number(cached.time || 0) < ROOT_CACHE_MS && Array.isArray(cached.entries)) {
        return cached.entries;
      }
    } catch {
      /* 缓存失败时继续请求 */
    }
    const entries = await loader();
    try {
      await kvSet(key, { time: Date.now(), entries });
    } catch {
      /* ignore */
    }
    return entries;
  }

  async clearListCache() {
    await Promise.all([
      kvDelete(`onedrive-root:${this.id}`).catch(() => {}),
      kvDelete(`onedrive-raw:${this.id}`).catch(() => {})
    ]);
  }

  async readManifest(folderName) {
    const path = `${this.rootPath()}/${folderName}/manifest.json`;
    const response = await this.request('GET', oneDriveContentUrl(path));
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new Error(`OneDrive 读取索引失败：HTTP ${response.status}`);
    }
    const manifest = JSON.parse(new TextDecoder().decode(response.body));
    validateManifest(manifest);
    return manifest;
  }

  async auth() {
    await this.token();
    return { ok: true };
  }

  async testConnection() {
    const response = await this.request('GET', `${GRAPH}/me/drive`);
    if (response.status !== 200) {
      let detail = '';
      try {
        detail = decodeJson(response)?.error?.message || '';
      } catch {
        detail = '';
      }
      throw new Error(`OneDrive 连接失败：HTTP ${response.status}${detail ? `（${detail}）` : ''}`);
    }
    const drive = decodeJson(response);
    await this.ensureFolder(this.rootPath());
    const owner = drive?.owner?.user?.displayName || drive?.owner?.user?.email || '';
    return { ok: true, message: owner ? `OneDrive 已连接：${owner}` : 'OneDrive 目录可读写' };
  }

  async mkdir() {
    await this.ensureFolder(this.rootPath());
    return true;
  }

  async upload(key, blob, meta = null) {
    if (blob.size > 250 * 1024 * 1024) {
      throw new Error('OneDrive 单次简单上传上限为 250MB；请减小分片大小');
    }
    const { mediaId, kind } = parseOneDriveKey(key);
    const folder = (await this.findExistingFolderPath(mediaId, meta))
      || this.mediaPath(mediaId, this.folderMetaName(mediaId, meta));
    await this.ensureFolder(folder);
    const path = `${folder}/${oneDriveFileName(key, meta)}`;
    const response = await this.request('PUT', oneDriveContentUrl(path), {
      headers: { 'content-type': blob.type || 'application/octet-stream' },
      body: blob
    });
    if (![200, 201].includes(response.status)) {
      throw new Error(`OneDrive 上传失败：HTTP ${response.status}`);
    }
    // 只有索引上传完成后才刷新云端列表缓存，避免每个分片都写一次 IndexedDB。
    if (kind === 'manifest') await this.clearListCache();
    return { key, size: blob.size };
  }

  async download(key, meta = null) {
    const { mediaId } = parseOneDriveKey(key);
    const folder = (await this.findExistingFolderPath(mediaId, meta)) || this.mediaPath(mediaId);
    const path = `${folder}/${oneDriveFileName(key, meta)}`;
    const response = await this.request('GET', oneDriveContentUrl(path));
    if (response.status === 404) throw new Error(`OneDrive 文件不存在：${key}`);
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`OneDrive 下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers?.['content-type'] || 'application/octet-stream'
    });
  }

  async stat(key, meta = null) {
    const { mediaId } = parseOneDriveKey(key);
    const folder = (await this.findExistingFolderPath(mediaId, meta)) || this.mediaPath(mediaId);
    const path = `${folder}/${oneDriveFileName(key, meta)}`;
    const response = await this.request('GET', oneDriveItemUrl(path));
    if (response.status === 404) return null;
    if (response.status !== 200) throw new Error(`OneDrive 查询失败：HTTP ${response.status}`);
    const item = decodeJson(response);
    return {
      key,
      size: Number(item?.size) || 0,
      createdAt: item?.lastModifiedDateTime || null
    };
  }

  async remove(key) {
    const { mediaId } = parseOneDriveKey(key);
    const path = `${this.mediaPath(mediaId)}/${oneDriveFileName(key)}`;
    const response = await this.request('DELETE', oneDriveItemUrl(path));
    if (![200, 204, 404].includes(response.status)) {
      throw new Error(`OneDrive 删除失败：HTTP ${response.status}`);
    }
    await this.clearListCache();
  }

  async removePrefix(prefix, context = null) {
    const { mediaId } = parseOneDriveKey(prefix);
    if (!mediaId) return 0;
    const folder = (await this.findExistingFolderPath(mediaId, {
      remoteDirectory: context?.manifest?.storageDirectory || context?.remoteDirectory || '',
      directoryName: context?.directoryName || ''
    })) || this.mediaPath(mediaId);
    const response = await this.request('DELETE', oneDriveItemUrl(folder));
    await this.clearListCache();
    if ([200, 204].includes(response.status)) return 1;
    if (response.status === 404) return 0;
    throw new Error(`OneDrive 删除目录失败：HTTP ${response.status}`);
  }

  async list(prefix) {
    const { mediaId } = parseOneDriveKey(prefix);
    const response = await this.request('GET', oneDriveChildrenUrl(this.mediaPath(mediaId)));
    if (response.status === 404) return [];
    if (response.status !== 200) throw new Error(`OneDrive 列举失败：HTTP ${response.status}`);
    const data = decodeJson(response);
    return (data?.value || []).map((entry) => ({
      key: entry.name,
      size: Number(entry.size) || 0,
      createdAt: entry.lastModifiedDateTime || null
    }));
  }

  async getResolvedUrl(key) {
    const { mediaId } = parseOneDriveKey(key);
    const folder = (await this.findExistingFolderPath(mediaId)) || this.mediaPath(mediaId);
    const path = `${folder}/${oneDriveFileName(key)}`;
    const response = await this.request('GET', oneDriveItemUrl(path));
    if (response.status !== 200) return null;
    const item = decodeJson(response);
    return item?.['@microsoft.graph.downloadUrl'] || oneDriveContentUrl(path);
  }

  async listRemoteMedia(options = {}) {
    const appOnly = Boolean(options.appOnly);
    this.lastListWarning = null;
    let warning = null;
    const items = [];

    const root = await this.ensureFolder(this.rootPath());
    const rootEntries = await this.cachedRootChildren(
      `onedrive-root:${this.id}`,
      () => this.listChildrenById(root.id)
    );
    const folders = rootEntries.filter((entry) => entry.folder).slice(0, 80);
    for (const folder of folders) {
      try {
        const manifest = await this.readManifest(folder.name);
        if (!manifest) continue;
        items.push(buildCloudMedia(manifest, {
          backendId: this.id,
          backendType: 'onedrive',
          directoryName: folder.name,
          createdAt: folder.lastModifiedDateTime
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
        const rootChildren = await this.cachedRootChildren(
          `onedrive-raw:${this.id}`,
          () => this.listRootChildren()
        );
        for (const entry of rootChildren) {
          if (entry.folder || !entry.file || !isMediaFileName(entry.name)) continue;
          items.push(buildRawCloudMedia({
            backendId: this.id,
            backendType: 'onedrive',
            fileName: entry.name,
            sizeBytes: entry.size,
            createdAt: entry.lastModifiedDateTime,
            rawKey: entry.id,
            rawUrl: entry['@microsoft.graph.downloadUrl'] || null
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
    const rootChildren = await this.cachedRootChildren(
      `onedrive-raw:${this.id}`,
      () => this.listRootChildren()
    );
    const raw = rootChildren
      .filter((entry) => entry.file && !entry.folder && isMediaFileName(entry.name))
      .map((entry) => buildRawCloudMedia({
        backendId: this.id,
        backendType: 'onedrive',
        fileName: entry.name,
        sizeBytes: entry.size,
        createdAt: entry.lastModifiedDateTime,
        rawKey: entry.id,
        rawUrl: entry['@microsoft.graph.downloadUrl'] || null
      }));
    const start = Math.max(0, Number(cursor) || 0);
    const end = start + Math.max(1, Number(limit) || 10);
    const next = end < raw.length ? String(end) : null;
    return { items: raw.slice(start, end), cursor: next, hasMore: Boolean(next), warning: this.lastListWarning };
  }

  async downloadRaw(item) {
    if (!item?.rawKey) throw new Error('缺少 OneDrive 文件 ID');
    const response = await this.request('GET', `${oneDriveItemByIdUrl(item.rawKey)}/content`);
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`OneDrive 下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers?.['content-type'] || item.mime || 'application/octet-stream'
    });
  }

  async deleteCloudItem(item) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少 OneDrive 文件 ID');
      const response = await this.request('DELETE', oneDriveItemByIdUrl(item.rawKey));
      if (![200, 204, 404].includes(response.status)) {
        throw new Error(`OneDrive 删除失败：HTTP ${response.status}`);
      }
      await this.clearListCache();
      return { deleted: 1 };
    }
    const removed = await this.removePrefix(`${this.id}::${item.id}::`, item);
    return { deleted: removed };
  }

  async renameCloudItem(item, newName) {
    if (!item) throw new Error('缺少云端媒体信息');
    const name = ensureFileExtension(newName, item.fileName);
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少 OneDrive 文件 ID');
      const response = await this.request('PATCH', oneDriveItemByIdUrl(item.rawKey), {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name })
      });
      if (response.status !== 200) {
        throw new Error(`OneDrive 重命名失败：HTTP ${response.status}`);
      }
      await this.clearListCache();
      return { name };
    }
    if (!item.manifest) throw new Error('该云端媒体缺少索引，无法重命名');
    const updated = {
      ...item.manifest,
      source: { ...item.manifest.source, fileName: name }
    };
    const blob = new Blob([JSON.stringify(updated, null, 2)], { type: 'application/json' });
    const meta = {
      remoteDirectory: item.manifest.storageDirectory || '',
      directoryName: item.directoryName || ''
    };
    const folder = (await this.findExistingFolderPath(item.id, meta))
      || this.mediaPath(item.id, this.folderMetaName(item.id, meta));
    const response = await this.request(
      'PUT',
      oneDriveContentUrl(`${folder}/manifest.json`),
      { headers: { 'content-type': 'application/json' }, body: blob }
    );
    if (![200, 201].includes(response.status)) {
      throw new Error(`OneDrive 更新索引失败：HTTP ${response.status}`);
    }
    await this.clearListCache();
    return { name };
  }

  /** 惰性解析单个分片下载地址：起播时只解析第一个需要的分片。 */
  async createStreamResolver(media) {
    if (!media?.manifest) return null;
    const accessToken = await this.token();
    const headers = { authorization: `Bearer ${accessToken}` };
    const meta = {
      remoteDirectory: media.manifest.storageDirectory || '',
      directoryName: media.directoryName || ''
    };
    let folderPromise = null;
    const getFolder = () => {
      if (!folderPromise) {
        folderPromise = this.findExistingFolderPath(media.id, meta)
          .then((path) => path || this.mediaPath(media.id, this.folderMetaName(media.id, meta)));
      }
      return folderPromise;
    };
    const proxyUrl = this.proxyUrl;
    const segments = new Map((media.manifest.segments || []).map((segment) => [segment.index, segment]));
    return {
      resolveSegment: async (index) => {
        const segment = segments.get(index);
        if (!segment) throw new Error(`OneDrive 分片 ${index} 不存在`);
        const folder = await getFolder();
        const fileName = segment.remoteName
          || oneDriveFileName(`${this.id}::${media.id}::seg::${segment.index}`);
        return {
          url: oneDriveContentUrl(`${folder}/${fileName}`),
          headers,
          proxyUrl
        };
      }
    };
  }

  async buildStreamSpec(media, options = {}) {
    if (!media?.manifest || (media.encrypted && !options.allowEncrypted)) return null;
    const accessToken = await this.token();
    const headers = { authorization: `Bearer ${accessToken}` };
    const meta = {
      remoteDirectory: media.manifest.storageDirectory || '',
      directoryName: media.directoryName || ''
    };
    const folder = (await this.findExistingFolderPath(media.id, meta))
      || this.mediaPath(media.id, this.folderMetaName(media.id, meta));
    const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
    const specs = [];
    let offset = 0;
    for (const segment of segments) {
      const fileName = segment.remoteName
        || oneDriveFileName(`${this.id}::${media.id}::seg::${segment.index}`);
      const start = offset;
      const end = start + Number(segment.sizeBytes || 0);
      specs.push({
        start,
        end,
        url: oneDriveContentUrl(`${folder}/${fileName}`),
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
        url: `${oneDriveItemByIdUrl(item.rawKey)}/content`,
        headers: { authorization: `Bearer ${accessToken}` }
      }]
    };
  }
}
