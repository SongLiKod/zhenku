import { buildCloudMedia, buildRawCloudMedia, isMediaFileName } from '../core/cloud-media.js';
import { validateManifest } from '../core/manifest.js';
import { md5Hex } from '../crypto/md5.js';
import { ensureFileExtension, mapLimit, sleep } from '../utils.js';
import { decodeJson, remoteRequest } from './remote-http.js';

const API_BASE = 'https://open-api.123pan.com';
const PLATFORM = 'open_platform';
const FOLDER_TYPE = 1;

export function sanitizePan123Segment(value, fallback = 'media') {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  return text.slice(0, 120) || fallback;
}

export function parsePan123Key(key) {
  const parts = String(key || '').split('::');
  return {
    backendId: parts[0] || '',
    mediaId: parts[1] || '',
    kind: parts[2] || '',
    index: parts[3] || '0'
  };
}

export function pan123FileName(key, meta = null) {
  if (meta?.remoteName) return meta.remoteName;
  const { kind, index } = parsePan123Key(key);
  if (kind === 'manifest') return 'manifest.json';
  if (kind === 'poster') return 'poster.jpg';
  if (kind === 'seg') return `seg_${String(index || 0).padStart(4, '0')}.bin`;
  return 'blob.bin';
}

export function buildPan123Multipart(fields, blob, filename, boundary = `----zhenku${Math.random().toString(36).slice(2)}`) {
  const parts = [];
  for (const [name, value] of Object.entries(fields || {})) {
    parts.push(new Blob([
      `--${boundary}\r\n`,
      `Content-Disposition: form-data; name="${name}"\r\n\r\n`,
      String(value),
      '\r\n'
    ]));
  }
  parts.push(new Blob([
    `--${boundary}\r\n`,
    `Content-Disposition: form-data; name="slice"; filename="${filename}"\r\n`,
    'Content-Type: application/octet-stream\r\n\r\n'
  ]));
  parts.push(blob);
  parts.push(new Blob([`\r\n--${boundary}--\r\n`]));
  return {
    boundary,
    blob: new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` })
  };
}

function parseExpiresAt(value) {
  const text = String(value || '').trim();
  if (!text) return Date.now() + 30 * 24 * 60 * 60 * 1000;
  const time = Date.parse(text);
  return Number.isFinite(time) ? time : Date.now() + 30 * 24 * 60 * 60 * 1000;
}

export class Pan123Adapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = 'pan123';
    this.folderCache = new Map();
    this.fileCache = new Map();
    this.rootFolderId = null;
    this.tokenPromise = null;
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
    return sanitizePan123Segment(this.config.rootFolderName || 'Zhenku', 'Zhenku');
  }

  async token(force = false) {
    if (!force && this.config.accessToken && Number(this.config.expiresAt) > Date.now() + 60_000) {
      return this.config.accessToken;
    }
    if (!this.config.clientId || !this.config.clientSecret) {
      throw new Error('请填写 123 云盘开放平台的 clientID 和 clientSecret');
    }
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = (async () => {
      const response = await remoteRequest({
        method: 'POST',
        url: `${API_BASE}/api/v1/access_token`,
        headers: {
          Platform: PLATFORM,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          clientID: this.config.clientId,
          clientSecret: this.config.clientSecret
        }),
        proxyUrl: this.proxyUrl
      });
      const data = decodeJson(response);
      if (response.status < 200 || response.status >= 300 || Number(data?.code) !== 0) {
        throw new Error(`123 云盘获取 access_token 失败：${data?.message || `HTTP ${response.status}`}`);
      }
      const token = data?.data?.accessToken;
      if (!token) throw new Error('123 云盘 access_token 响应不完整');
      this.config.accessToken = token;
      this.config.expiresAt = parseExpiresAt(data?.data?.expiredAt);
      try {
        const { updateBackend } = await import('../services/backends.js');
        await updateBackend(this.backend.id, { config: { ...this.config } });
      } catch {
        /* 持久化失败不阻塞本次请求 */
      }
      return token;
    })();
    try {
      return await this.tokenPromise;
    } finally {
      this.tokenPromise = null;
    }
  }

  async request(method, path, { query = null, body = null, headers = {}, attempts = 3, apiBase = API_BASE } = {}) {
    const url = new URL(path, apiBase);
    if (query) {
      for (const [name, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue;
        url.searchParams.set(name, String(value));
      }
    }
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const token = await this.token(attempt > 0);
        const requestBody = body === null || body === undefined
          ? null
          : (typeof body === 'string' || body instanceof Blob || body instanceof Uint8Array)
            ? body
            : JSON.stringify(body);
        const response = await remoteRequest({
          method,
          url: url.toString(),
          headers: {
            Platform: PLATFORM,
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...headers
          },
          body: requestBody,
          proxyUrl: this.proxyUrl
        });
        if (response.status === 401 && attempt < attempts - 1) {
          this.config.expiresAt = 0;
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
    throw lastError || new Error('123 云盘请求失败');
  }

  async apiData(method, path, options = {}) {
    const response = await this.request(method, path, options);
    let data = null;
    try {
      data = decodeJson(response);
    } catch {
      data = null;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`123 云盘请求失败：HTTP ${response.status}`);
    }
    if (Number(data?.code) !== 0) {
      throw new Error(`123 云盘接口错误：${data?.message || data?.code || '未知错误'}`);
    }
    return data?.data ?? null;
  }

  async listFolder(parentId, { useCache = true } = {}) {
    if (useCache && this.fileCache.has(parentId)) return this.fileCache.get(parentId);
    const result = [];
    let lastFileId = null;
    for (let page = 0; page < 20; page++) {
      const data = await this.apiData('GET', '/api/v2/file/list', {
        query: { parentFileId: parentId, limit: 100, lastFileId }
      });
      const list = Array.isArray(data?.fileList) ? data.fileList : [];
      result.push(...list);
      const next = Number(data?.lastFileId);
      if (list.length < 100 || !Number.isFinite(next) || next <= 0 || next === lastFileId) break;
      lastFileId = next;
    }
    if (useCache) this.fileCache.set(parentId, result);
    return result;
  }

  clearFolderCache(parentId) {
    if (parentId === undefined || parentId === null) this.fileCache.clear();
    else this.fileCache.delete(parentId);
  }

  async createDirectory(name, parentId) {
    const data = await this.apiData('POST', '/upload/v1/file/mkdir', {
      body: { name, parentID: Number(parentId) }
    });
    const id = Number(data?.dirID);
    if (!Number.isFinite(id)) throw new Error('123 云盘创建目录响应缺少 dirID');
    this.clearFolderCache(parentId);
    return id;
  }

  async ensureRoot() {
    if (this.rootFolderId) return this.rootFolderId;
    const name = this.rootFolderName();
    const children = await this.listFolder(0);
    let folder = children.find((entry) => Number(entry.type) === FOLDER_TYPE && entry.filename === name);
    if (!folder) folder = { fileId: await this.createDirectory(name, 0), filename: name, type: FOLDER_TYPE };
    this.rootFolderId = Number(folder.fileId);
    return this.rootFolderId;
  }

  async findFolder(parentId, name) {
    const children = await this.listFolder(parentId);
    return children.find((entry) => Number(entry.type) === FOLDER_TYPE && entry.filename === name) || null;
  }

  async resolveMediaFolder(mediaId, { create = false, folderName = '' } = {}) {
    const rootId = await this.ensureRoot();
    const legacy = sanitizePan123Segment(mediaId);
    const preferred = folderName ? sanitizePan123Segment(folderName) : legacy;
    let folder = await this.findFolder(rootId, preferred);
    if (!folder && preferred !== legacy) {
      folder = await this.findFolder(rootId, legacy);
    }
    if (!folder && create) {
      folder = { fileId: await this.createDirectory(preferred, rootId), filename: preferred, type: FOLDER_TYPE };
    }
    return { rootId, folder, name: folder?.filename || preferred };
  }

  async findFile(mediaId, fileName, { createFolder = false, folderName = '' } = {}) {
    const { folder } = await this.resolveMediaFolder(mediaId, { create: createFolder, folderName });
    if (!folder) return null;
    const files = await this.listFolder(Number(folder.fileId));
    return files.find((entry) => Number(entry.type) !== FOLDER_TYPE && entry.filename === fileName) || null;
  }

  async downloadInfo(fileId) {
    const data = await this.apiData('GET', '/api/v1/file/download_info', {
      query: { fileId }
    });
    if (!data?.downloadUrl) throw new Error('123 云盘未返回下载地址');
    return data.downloadUrl;
  }

  async downloadUrl(url) {
    const response = await remoteRequest({
      method: 'GET',
      url,
      proxyUrl: this.proxyUrl
    });
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`123 云盘下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers?.['content-type'] || 'application/octet-stream'
    });
  }

  async auth() {
    await this.token();
    return { ok: true };
  }

  async mkdir() {
    await this.ensureRoot();
    return true;
  }

  async testConnection() {
    await this.token();
    await this.listFolder(0);
    await this.ensureRoot();
    return { ok: true, message: '123 云盘目录可访问' };
  }

  async upload(key, blob, meta = null) {
    const { mediaId } = parsePan123Key(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const { folder } = await this.resolveMediaFolder(mediaId, { create: true, folderName });
    if (!folder) throw new Error('123 云盘媒体目录创建失败');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const etag = md5Hex(bytes);
    const filename = pan123FileName(key, meta);
    const created = await this.apiData('POST', '/upload/v2/file/create', {
      body: {
        parentFileID: Number(folder.fileId),
        filename,
        etag,
        size: bytes.length,
        duplicate: 2
      }
    });
    if (created?.reuse) {
      this.clearFolderCache(Number(folder.fileId));
      return { key, size: bytes.length, fileId: created.fileID || null };
    }
    const preuploadID = created?.preuploadID;
    if (!preuploadID) throw new Error('123 云盘预上传响应缺少 preuploadID');
    let uploadBase = (created?.servers || []).map((value) => String(value).trim()).find(Boolean);
    if (!uploadBase) {
      const domains = await this.apiData('GET', '/upload/v2/file/domain');
      uploadBase = Array.isArray(domains) ? domains.map((value) => String(value).trim()).find(Boolean) : '';
    }
    if (!uploadBase) throw new Error('123 云盘未返回上传域名');

    const sliceSize = Math.max(1, Number(created?.sliceSize) || bytes.length || 1);
    let sliceNo = 1;
    for (let offset = 0; offset < bytes.length; offset += sliceSize) {
      const slice = bytes.subarray(offset, Math.min(offset + sliceSize, bytes.length));
      const { blob: body, boundary } = buildPan123Multipart(
        { preuploadID, sliceNo, sliceMD5: md5Hex(slice) },
        new Blob([slice]),
        filename
      );
      const response = await this.request('POST', '/upload/v2/file/slice', {
        apiBase: uploadBase,
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body
      });
      const data = decodeJson(response);
      if (response.status < 200 || response.status >= 300 || Number(data?.code) !== 0) {
        throw new Error(`123 云盘分片上传失败：${data?.message || `HTTP ${response.status}`}`);
      }
      sliceNo++;
    }

    const completed = await this.apiData('POST', '/upload/v2/file/upload_complete', {
      body: { preuploadID }
    });
    if (!completed?.completed) throw new Error('123 云盘分片上传未完成');
    this.clearFolderCache(Number(folder.fileId));
    return { key, size: bytes.length, fileId: completed.fileID || null };
  }

  async download(key, meta = null) {
    const { mediaId } = parsePan123Key(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const file = await this.findFile(mediaId, pan123FileName(key, meta), { folderName });
    if (!file) throw new Error(`123 云盘文件不存在：${key}`);
    return this.downloadUrl(await this.downloadInfo(file.fileId));
  }

  async stat(key, meta = null) {
    const { mediaId } = parsePan123Key(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const file = await this.findFile(mediaId, pan123FileName(key, meta), { folderName });
    if (!file) return null;
    return {
      key,
      size: Number(file.size) || 0,
      createdAt: file.updateAt || file.createAt || null
    };
  }

  async remove(key) {
    const { mediaId } = parsePan123Key(key);
    const file = await this.findFile(mediaId, pan123FileName(key));
    if (!file) return;
    await this.apiData('POST', '/api/v1/file/trash', {
      body: { fileIDs: [Number(file.fileId)] }
    });
    this.clearFolderCache();
  }

  async removePrefix(prefix, context = null) {
    const { mediaId } = parsePan123Key(prefix);
    if (!mediaId) return 0;
    const folderName = String(
      context?.manifest?.storageDirectory || context?.remoteDirectory || context?.directoryName || ''
    ).trim();
    const { folder } = await this.resolveMediaFolder(mediaId, { folderName });
    if (!folder) return 0;
    await this.apiData('POST', '/api/v1/file/trash', {
      body: { fileIDs: [Number(folder.fileId)] }
    });
    this.clearFolderCache();
    this.folderCache.delete(mediaId);
    return 1;
  }

  async list(prefix) {
    const { mediaId } = parsePan123Key(prefix);
    const { folder } = await this.resolveMediaFolder(mediaId);
    if (!folder) return [];
    const files = await this.listFolder(Number(folder.fileId));
    return files.map((entry) => ({
      key: entry.filename,
      size: Number(entry.size) || 0,
      createdAt: entry.updateAt || entry.createAt || null
    }));
  }

  async getResolvedUrl(key) {
    const { mediaId } = parsePan123Key(key);
    const file = await this.findFile(mediaId, pan123FileName(key));
    return file ? this.downloadInfo(file.fileId) : null;
  }

  async readManifest(folderId) {
    const files = await this.listFolder(Number(folderId));
    const manifest = files.find((entry) => Number(entry.type) !== FOLDER_TYPE && entry.filename === 'manifest.json');
    if (!manifest) return null;
    const blob = await this.downloadUrl(await this.downloadInfo(manifest.fileId));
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
      .filter((entry) => Number(entry.type) === FOLDER_TYPE)
      .slice(0, 80);
    for (const folder of folders) {
      try {
        const manifest = await this.readManifest(folder.fileId);
        if (!manifest) continue;
        items.push(buildCloudMedia(manifest, {
          backendId: this.id,
          backendType: 'pan123',
          directoryName: folder.filename,
          createdAt: folder.updateAt || folder.createAt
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
        const rootFiles = await this.listFolder(0);
        for (const entry of rootFiles) {
          if (Number(entry.type) === FOLDER_TYPE || !isMediaFileName(entry.filename)) continue;
          items.push(buildRawCloudMedia({
            backendId: this.id,
            backendType: 'pan123',
            fileName: entry.filename,
            sizeBytes: entry.size,
            createdAt: entry.updateAt || entry.createAt,
            rawKey: entry.fileId,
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
    const rootFiles = await this.listFolder(0);
    const raw = rootFiles
      .filter((entry) => Number(entry.type) !== FOLDER_TYPE && isMediaFileName(entry.filename))
      .map((entry) => buildRawCloudMedia({
        backendId: this.id,
        backendType: 'pan123',
        fileName: entry.filename,
        sizeBytes: entry.size,
        createdAt: entry.updateAt || entry.createAt,
        rawKey: entry.fileId,
        rawUrl: null
      }));
    const start = Math.max(0, Number(cursor) || 0);
    const end = start + Math.max(1, Number(limit) || 10);
    const next = end < raw.length ? String(end) : null;
    return { items: raw.slice(start, end), cursor: next, hasMore: Boolean(next), warning: this.lastListWarning };
  }

  async downloadRaw(item) {
    if (!item?.rawKey) throw new Error('缺少 123 云盘文件 ID');
    return this.downloadUrl(await this.downloadInfo(item.rawKey));
  }

  async deleteCloudItem(item) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少 123 云盘文件 ID');
      await this.apiData('POST', '/api/v1/file/trash', { body: { fileIDs: [Number(item.rawKey)] } });
      this.clearFolderCache();
      return { deleted: 1 };
    }
    const removed = await this.removePrefix(`${this.id}::${item.id}::`, item);
    return { deleted: removed };
  }

  async renameCloudItem(item, newName) {
    if (!item) throw new Error('缺少云端媒体信息');
    const name = ensureFileExtension(newName, item.fileName);
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少 123 云盘文件 ID');
      await this.apiData('PUT', '/api/v1/file/name', {
        body: { fileId: Number(item.rawKey), fileName: name }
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
    if (!folder) throw new Error('123 云盘媒体目录不存在');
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
    this.clearFolderCache(Number(folder.fileId));
    return { name };
  }

  /** 惰性解析单个分片签名下载地址：只对实际播放到的分片请求 download_info。 */
  async createStreamResolver(media) {
    if (!media?.manifest) return null;
    const proxyUrl = this.proxyUrl;
    const segments = new Map((media.manifest.segments || []).map((segment) => [segment.index, segment]));
    const urlCache = new Map();
    let prepared = null;
    const prepare = async () => {
      const folderName = String(media.manifest?.storageDirectory || media.directoryName || '').trim();
      const { folder } = await this.resolveMediaFolder(media.id, { folderName });
      if (!folder) throw new Error('123 云盘媒体目录不存在');
      const files = await this.listFolder(Number(folder.fileId));
      return new Map(files.map((entry) => [entry.filename, entry]));
    };
    return {
      resolveSegment: async (index) => {
        if (urlCache.has(index)) {
          return { url: urlCache.get(index), headers: {}, proxyUrl };
        }
        const segment = segments.get(index);
        if (!segment) throw new Error(`123 云盘分片 ${index} 不存在`);
        if (!prepared) {
          prepared = prepare().catch((error) => {
            prepared = null;
            throw error;
          });
        }
        const byName = await prepared;
        const name = segment.remoteName
          || pan123FileName(`${this.id}::${media.id}::seg::${segment.index}`);
        const file = byName.get(name);
        if (!file) throw new Error(`123 云盘分片不存在：${name}`);
        const url = await this.downloadInfo(file.fileId);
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
    const files = await this.listFolder(Number(folder.fileId));
    const byName = new Map(files.map((entry) => [entry.filename, entry]));
    const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
    let offset = 0;
    const planned = segments.map((segment) => {
      const name = segment.remoteName
        || pan123FileName(`${this.id}::${media.id}::seg::${segment.index}`);
      const file = byName.get(name);
      if (!file) throw new Error(`123 云盘分片不存在：${name}`);
      const start = offset;
      const end = start + Number(segment.sizeBytes || 0);
      offset = end;
      return { file, segment, start, end };
    });
    // 200 片时逐片串行请求签名地址会非常慢；并发解析，但仍只登记地址，不下载分片。
    const specs = await mapLimit(planned, 6, async (entry) => ({
      start: entry.start,
      end: entry.end,
      url: await this.downloadInfo(entry.file.fileId),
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
