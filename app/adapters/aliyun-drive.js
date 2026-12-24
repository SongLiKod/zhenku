import { buildCloudMedia, buildRawCloudMedia, isMediaFileName } from '../core/cloud-media.js';
import { validateManifest } from '../core/manifest.js';
import { ensureFileExtension, mapLimit, sleep } from '../utils.js';
import { ensureOAuthToken, invalidateOAuthToken } from '../services/oauth-tokens.js';
import { decodeJson, remoteRequest } from './remote-http.js';
import {
  ALIYUN_DRIVE_SCOPE,
  refreshAliyunAccessToken
} from './aliyun-drive-auth.js';

const API_BASE = 'https://openapi.alipan.com';
const FOLDER_TYPE = 'folder';
const PART_SIZE = 20 * 1024 * 1024;

export function sanitizeAliyunSegment(value, fallback = 'media') {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  return text.slice(0, 120) || fallback;
}

export function parseAliyunKey(key) {
  const parts = String(key || '').split('::');
  return {
    backendId: parts[0] || '',
    mediaId: parts[1] || '',
    kind: parts[2] || '',
    index: parts[3] || '0'
  };
}

export function aliyunFileName(key, meta = null) {
  if (meta?.remoteName) return meta.remoteName;
  const { kind, index } = parseAliyunKey(key);
  if (kind === 'manifest') return 'manifest.json';
  if (kind === 'poster') return 'poster.jpg';
  if (kind === 'seg') return `seg_${String(index || 0).padStart(4, '0')}.bin`;
  return 'blob.bin';
}

export class AliyunDriveAdapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = 'aliyun-drive';
    this.folderCache = new Map();
    this.fileCache = new Map();
    this.rootFolderId = null;
    this.driveId = null;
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
    return sanitizeAliyunSegment(this.config.rootFolderName || 'Zhenku', 'Zhenku');
  }

  async token(force = false) {
    if (force) invalidateOAuthToken(this.backend);
    return ensureOAuthToken(
      this.backend,
      (config) => refreshAliyunAccessToken({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        refreshToken: config.refreshToken,
        proxyUrl: this.proxyUrl
      }),
      { missingMessage: '阿里云盘授权已过期，请重新授权' }
    );
  }

  async apiData(path, body = null) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const token = await this.token(attempt > 0);
        const response = await remoteRequest({
          method: 'POST',
          url: `${API_BASE}${path}`,
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json'
          },
          body: body ? JSON.stringify(body) : null,
          proxyUrl: this.proxyUrl
        });
        let data = null;
        try {
          data = decodeJson(response);
        } catch {
          data = null;
        }
        const code = String(data?.code || '');
        if (attempt === 0 && (
          response.status === 401
          || code === 'AccessTokenInvalid'
          || code === 'AccessTokenExpired'
          || code === 'I400JD'
        )) {
          invalidateOAuthToken(this.backend);
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`阿里云盘请求失败：HTTP ${response.status}${data?.message ? `（${data.message}）` : ''}`);
        }
        if (code && data?.message) {
          throw new Error(`阿里云盘接口错误：${code} ${data.message}`);
        }
        return data;
      } catch (error) {
        lastError = error;
        throw error;
      }
    }
    throw lastError || new Error('阿里云盘请求失败');
  }

  async ensureDriveId() {
    if (this.driveId) return this.driveId;
    if (this.config.driveId) {
      this.driveId = this.config.driveId;
      return this.driveId;
    }
    const data = await this.apiData('/adrive/v1.0/user/getDriveInfo');
    const id = data?.default_drive_id || data?.resource_drive_id || data?.backup_drive_id;
    if (!id) throw new Error('阿里云盘未返回 drive_id');
    this.driveId = id;
    this.config.driveId = id;
    try {
      const { updateBackend } = await import('../services/backends.js');
      await updateBackend(this.backend.id, { config: { ...this.config } });
    } catch {
      /* ignore */
    }
    return id;
  }

  async listFolder(parentId, { useCache = true } = {}) {
    if (useCache && this.fileCache.has(parentId)) return this.fileCache.get(parentId);
    const driveId = await this.ensureDriveId();
    const items = [];
    let marker = '';
    for (let page = 0; page < 20; page++) {
      const data = await this.apiData('/adrive/v1.0/openFile/list', {
        drive_id: driveId,
        parent_file_id: parentId,
        limit: 100,
        marker,
        order_by: 'name',
        order_direction: 'ASC',
        fields: '*'
      });
      if (Array.isArray(data?.items)) items.push(...data.items);
      marker = data?.next_marker || '';
      if (!marker) break;
    }
    if (useCache) this.fileCache.set(parentId, items);
    return items;
  }

  clearFolderCache(folderId) {
    if (folderId === undefined || folderId === null) this.fileCache.clear();
    else this.fileCache.delete(folderId);
  }

  async createFolder(name, parentId) {
    const driveId = await this.ensureDriveId();
    const data = await this.apiData('/adrive/v1.0/openFile/create', {
      drive_id: driveId,
      parent_file_id: parentId,
      name,
      type: FOLDER_TYPE,
      check_name_mode: 'refuse'
    });
    const id = data?.file_id;
    if (!id) throw new Error('阿里云盘创建目录响应缺少 file_id');
    this.clearFolderCache(parentId);
    return id;
  }

  async ensureRoot() {
    if (this.rootFolderId) return this.rootFolderId;
    const name = this.rootFolderName();
    const children = await this.listFolder('root');
    let folder = children.find((entry) => entry.type === FOLDER_TYPE && entry.name === name);
    if (!folder) {
      folder = {
        file_id: await this.createFolder(name, 'root'),
        name,
        type: FOLDER_TYPE
      };
    }
    this.rootFolderId = folder.file_id;
    return this.rootFolderId;
  }

  async findFolder(parentId, name) {
    const children = await this.listFolder(parentId);
    return children.find((entry) => entry.type === FOLDER_TYPE && entry.name === name) || null;
  }

  async resolveMediaFolder(mediaId, { create = false, folderName = '' } = {}) {
    const rootId = await this.ensureRoot();
    const legacy = sanitizeAliyunSegment(mediaId);
    const preferred = folderName ? sanitizeAliyunSegment(folderName) : legacy;
    let folder = await this.findFolder(rootId, preferred);
    if (!folder && preferred !== legacy) {
      folder = await this.findFolder(rootId, legacy);
    }
    if (!folder && create) {
      folder = {
        file_id: await this.createFolder(preferred, rootId),
        name: preferred,
        type: FOLDER_TYPE
      };
    }
    return { rootId, folder, name: folder?.name || preferred };
  }

  async findFile(mediaId, fileName, { createFolder = false, folderName = '' } = {}) {
    const { folder } = await this.resolveMediaFolder(mediaId, { create: createFolder, folderName });
    if (!folder) return null;
    const files = await this.listFolder(folder.file_id);
    return files.find((entry) => entry.type !== FOLDER_TYPE && entry.name === fileName) || null;
  }

  async recycle(fileId) {
    const driveId = await this.ensureDriveId();
    await this.apiData('/adrive/v1.0/openFile/recyclebin/trash', {
      drive_id: driveId,
      file_id: fileId
    });
    this.clearFolderCache();
  }

  async downloadInfo(fileId) {
    const driveId = await this.ensureDriveId();
    const data = await this.apiData('/adrive/v1.0/openFile/getDownloadUrl', {
      drive_id: driveId,
      file_id: fileId,
      expire_sec: 14400
    });
    if (!data?.url) throw new Error('阿里云盘未返回下载地址');
    return data.url;
  }

  async downloadUrl(url) {
    const response = await remoteRequest({
      method: 'GET',
      url,
      proxyUrl: this.proxyUrl
    });
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`阿里云盘下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers?.['content-type'] || 'application/octet-stream'
    });
  }

  async auth() {
    await this.token();
    return { ok: true };
  }

  async testConnection() {
    await this.ensureDriveId();
    await this.listFolder('root');
    await this.ensureRoot();
    return { ok: true, message: '阿里云盘目录可访问' };
  }

  async mkdir() {
    await this.ensureRoot();
    return true;
  }

  async upload(key, blob, meta = null) {
    const { mediaId } = parseAliyunKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const { folder } = await this.resolveMediaFolder(mediaId, { create: true, folderName });
    if (!folder) throw new Error('阿里云盘媒体目录创建失败');
    const driveId = await this.ensureDriveId();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const filename = aliyunFileName(key, meta);

    const existingFiles = (await this.listFolder(folder.file_id))
      .filter((entry) => entry.type !== FOLDER_TYPE && entry.name === filename);
    for (const existing of existingFiles) {
      await this.recycle(existing.file_id);
    }

    const partCount = Math.max(1, Math.ceil(bytes.length / PART_SIZE));
    const created = await this.apiData('/adrive/v1.0/openFile/create', {
      drive_id: driveId,
      parent_file_id: folder.file_id,
      name: filename,
      type: 'file',
      size: bytes.length,
      check_name_mode: 'refuse',
      part_info_list: Array.from({ length: partCount }, (_, index) => ({
        part_number: index + 1
      }))
    });
    const fileId = created?.file_id;
    const uploadId = created?.upload_id;
    if (!fileId) throw new Error('阿里云盘创建文件响应缺少 file_id');
    if (!created?.rapid_upload) {
      const parts = (created?.part_info_list || []).slice()
        .sort((a, b) => Number(a.part_number) - Number(b.part_number));
      if (!parts.length) throw new Error('阿里云盘未返回上传分片地址');
      for (const part of parts) {
        const number = Number(part.part_number) || 1;
        const start = (number - 1) * PART_SIZE;
        const slice = bytes.subarray(start, Math.min(start + PART_SIZE, bytes.length));
        const response = await remoteRequest({
          method: 'PUT',
          url: part.upload_url,
          headers: { 'content-type': 'application/octet-stream' },
          body: new Blob([slice]),
          proxyUrl: this.proxyUrl
        });
        if (response.status !== 200 && response.status !== 409) {
          throw new Error(`阿里云盘分片上传失败：HTTP ${response.status}`);
        }
      }
    }
    if (uploadId) {
      await this.apiData('/adrive/v1.0/openFile/complete', {
        drive_id: driveId,
        file_id: fileId,
        upload_id: uploadId
      });
    }
    this.clearFolderCache(folder.file_id);
    return { key, size: bytes.length, fileId };
  }

  async download(key, meta = null) {
    const { mediaId } = parseAliyunKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const file = await this.findFile(mediaId, aliyunFileName(key, meta), { folderName });
    if (!file) throw new Error(`阿里云盘文件不存在：${key}`);
    return this.downloadUrl(await this.downloadInfo(file.file_id));
  }

  async stat(key, meta = null) {
    const { mediaId } = parseAliyunKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const file = await this.findFile(mediaId, aliyunFileName(key, meta), { folderName });
    if (!file) return null;
    return {
      key,
      size: Number(file.size) || 0,
      createdAt: file.updated_at || file.created_at || null
    };
  }

  async remove(key) {
    const { mediaId } = parseAliyunKey(key);
    const file = await this.findFile(mediaId, aliyunFileName(key));
    if (!file) return;
    await this.recycle(file.file_id);
  }

  async removePrefix(prefix, context = null) {
    const { mediaId } = parseAliyunKey(prefix);
    if (!mediaId) return 0;
    const folderName = String(
      context?.manifest?.storageDirectory || context?.remoteDirectory || context?.directoryName || ''
    ).trim();
    const { folder } = await this.resolveMediaFolder(mediaId, { folderName });
    if (!folder) return 0;
    await this.recycle(folder.file_id);
    this.folderCache.delete(mediaId);
    return 1;
  }

  async list(prefix) {
    const { mediaId } = parseAliyunKey(prefix);
    const { folder } = await this.resolveMediaFolder(mediaId);
    if (!folder) return [];
    const files = await this.listFolder(folder.file_id);
    return files.map((entry) => ({
      key: entry.name,
      size: Number(entry.size) || 0,
      createdAt: entry.updated_at || entry.created_at || null
    }));
  }

  async getResolvedUrl(key) {
    const { mediaId } = parseAliyunKey(key);
    const file = await this.findFile(mediaId, aliyunFileName(key));
    return file ? this.downloadInfo(file.file_id) : null;
  }

  async readManifest(folderId) {
    const files = await this.listFolder(folderId);
    const manifest = files.find((entry) => entry.type !== FOLDER_TYPE && entry.name === 'manifest.json');
    if (!manifest) return null;
    const blob = await this.downloadUrl(await this.downloadInfo(manifest.file_id));
    const data = JSON.parse(await blob.text());
    validateManifest(data);
    return data;
  }

  async listRemoteMedia(options = {}) {
    const appOnly = Boolean(options.appOnly);
    this.lastListWarning = null;
    let warning = null;
    const items = [];
    const rootId = await this.ensureRoot();
    const folders = (await this.listFolder(rootId))
      .filter((entry) => entry.type === FOLDER_TYPE)
      .slice(0, 80);
    for (const folder of folders) {
      try {
        const manifest = await this.readManifest(folder.file_id);
        if (!manifest) continue;
        items.push(buildCloudMedia(manifest, {
          backendId: this.id,
          backendType: 'aliyun-drive',
          directoryName: folder.name,
          createdAt: folder.updated_at || folder.created_at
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
        const rootFiles = await this.listFolder('root');
        for (const entry of rootFiles) {
          if (entry.type === FOLDER_TYPE || !isMediaFileName(entry.name)) continue;
          items.push(buildRawCloudMedia({
            backendId: this.id,
            backendType: 'aliyun-drive',
            fileName: entry.name,
            sizeBytes: entry.size,
            createdAt: entry.updated_at || entry.created_at,
            rawKey: entry.file_id,
            rawUrl: null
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
    const rootFiles = await this.listFolder('root');
    const raw = rootFiles
      .filter((entry) => entry.type !== FOLDER_TYPE && isMediaFileName(entry.name))
      .map((entry) => buildRawCloudMedia({
        backendId: this.id,
        backendType: 'aliyun-drive',
        fileName: entry.name,
        sizeBytes: entry.size,
        createdAt: entry.updated_at || entry.created_at,
        rawKey: entry.file_id,
        rawUrl: null
      }));
    const start = Math.max(0, Number(cursor) || 0);
    const end = start + Math.max(1, Number(limit) || 10);
    const next = end < raw.length ? String(end) : null;
    return { items: raw.slice(start, end), cursor: next, hasMore: Boolean(next), warning: this.lastListWarning };
  }

  async downloadRaw(item) {
    if (!item?.rawKey) throw new Error('缺少阿里云盘文件 ID');
    return this.downloadUrl(await this.downloadInfo(item.rawKey));
  }

  async deleteCloudItem(item) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少阿里云盘文件 ID');
      await this.recycle(item.rawKey);
      return { deleted: 1 };
    }
    const removed = await this.removePrefix(`${this.id}::${item.id}::`, item);
    return { deleted: removed };
  }

  async renameCloudItem(item, newName) {
    if (!item) throw new Error('缺少云端媒体信息');
    const name = ensureFileExtension(newName, item.fileName);
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少阿里云盘文件 ID');
      const driveId = await this.ensureDriveId();
      await this.apiData('/adrive/v1.0/openFile/update', {
        drive_id: driveId,
        file_id: item.rawKey,
        name
      });
      this.clearFolderCache();
      return { name };
    }
    if (!item.manifest) throw new Error('该云端媒体缺少索引，无法重命名');
    const updated = {
      ...item.manifest,
      source: { ...item.manifest.source, fileName: name }
    };
    const folderName = String(item.manifest.storageDirectory || item.directoryName || '').trim();
    const { folder } = await this.resolveMediaFolder(item.id, { create: true, folderName });
    if (!folder) throw new Error('阿里云盘媒体目录不存在');
    await this.upload(
      `${this.id}::${item.id}::manifest::0`,
      new Blob([JSON.stringify(updated, null, 2)], { type: 'application/json' }),
      {
        fileName: item.fileName,
        directoryName: folderName,
        remoteDirectory: folderName,
        mediaId: item.id,
        role: 'manifest'
      }
    );
    this.clearFolderCache(folder.file_id);
    return { name };
  }

  /** 惰性解析单个分片签名下载地址：只对实际播放到的分片请求 getDownloadUrl。 */
  async createStreamResolver(media) {
    if (!media?.manifest) return null;
    const proxyUrl = this.proxyUrl;
    const segments = new Map((media.manifest.segments || []).map((segment) => [segment.index, segment]));
    const urlCache = new Map();
    let prepared = null;
    const prepare = async () => {
      const folderName = String(media.manifest?.storageDirectory || media.directoryName || '').trim();
      const { folder } = await this.resolveMediaFolder(media.id, { folderName });
      if (!folder) throw new Error('阿里云盘媒体目录不存在');
      const files = await this.listFolder(folder.file_id);
      return new Map(files.map((entry) => [entry.name, entry]));
    };
    return {
      resolveSegment: async (index) => {
        if (urlCache.has(index)) {
          return { url: urlCache.get(index), headers: {}, proxyUrl };
        }
        const segment = segments.get(index);
        if (!segment) throw new Error(`阿里云盘分片 ${index} 不存在`);
        if (!prepared) {
          prepared = prepare().catch((error) => {
            prepared = null;
            throw error;
          });
        }
        const byName = await prepared;
        const name = segment.remoteName
          || aliyunFileName(`${this.id}::${media.id}::seg::${segment.index}`);
        const file = byName.get(name);
        if (!file) throw new Error(`阿里云盘分片不存在：${name}`);
        const url = await this.downloadInfo(file.file_id);
        urlCache.set(index, url);
        return { url, headers: {}, proxyUrl };
      }
    };
  }

  async buildStreamSpec(media, options = {}) {
    if (!media?.manifest || (media.encrypted && !options.allowEncrypted)) return null;
    const folderName = String(media.manifest?.storageDirectory || media.directoryName || '').trim();
    const { folder } = await this.resolveMediaFolder(media.id, { folderName });
    if (!folder) return null;
    const files = await this.listFolder(folder.file_id);
    const byName = new Map(files.map((entry) => [entry.name, entry]));
    const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
    let offset = 0;
    const planned = segments.map((segment) => {
      const name = segment.remoteName
        || aliyunFileName(`${this.id}::${media.id}::seg::${segment.index}`);
      const file = byName.get(name);
      if (!file) throw new Error(`阿里云盘分片不存在：${name}`);
      const start = offset;
      const end = start + Number(segment.sizeBytes || 0);
      offset = end;
      return { file, segment, start, end };
    });
    const specs = await mapLimit(planned, 6, async (entry) => ({
      start: entry.start,
      end: entry.end,
      url: await this.downloadInfo(entry.file.file_id),
      headers: {},
      ...(media.encrypted ? {
        nonce: entry.segment.nonce,
        tag: entry.segment.tag,
        sha256: entry.segment.sha256
      } : {})
    }));
    return {
      size: offset || media.sizeBytes,
      contentType: media.mime || 'application/octet-stream',
      segments: specs
    };
  }

  async buildRawStreamSpec(item) {
    if (!item?.rawKey) return null;
    return {
      size: Number(item.sizeBytes) || 0,
      contentType: item.mime || 'application/octet-stream',
      segments: [{
        start: 0,
        end: Number(item.sizeBytes) || 0,
        url: await this.downloadInfo(item.rawKey),
        headers: {}
      }]
    };
  }
}
