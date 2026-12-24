import { buildCloudMedia, buildRawCloudMedia, isMediaFileName } from '../core/cloud-media.js';
import { validateManifest } from '../core/manifest.js';
import { md5Hex } from '../crypto/md5.js';
import { ensureFileExtension, sleep } from '../utils.js';
import { ensureOAuthToken, invalidateOAuthToken } from '../services/oauth-tokens.js';
import { decodeJson, remoteRequest } from './remote-http.js';
import {
  BAIDU_DRIVE_SCOPE,
  refreshBaiduAccessToken
} from './baidu-drive-auth.js';

const PAN_BASE = 'https://pan.baidu.com/rest/2.0/xpan';
const PCS_BASE = 'https://d.pcs.baidu.com/rest/2.0/pcs';
const BLOCK_SIZE = 4 * 1024 * 1024;
const USER_AGENT = 'pan.baidu.com';

export function sanitizeBaiduSegment(value, fallback = 'media') {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  return text.slice(0, 120) || fallback;
}

export function parseBaiduKey(key) {
  const parts = String(key || '').split('::');
  return {
    backendId: parts[0] || '',
    mediaId: parts[1] || '',
    kind: parts[2] || '',
    index: parts[3] || '0'
  };
}

export function baiduFileName(key, meta = null) {
  if (meta?.remoteName) return meta.remoteName;
  const { kind, index } = parseBaiduKey(key);
  if (kind === 'manifest') return 'manifest.json';
  if (kind === 'poster') return 'poster.jpg';
  if (kind === 'seg') return `seg_${String(index || 0).padStart(4, '0')}.bin`;
  return 'blob.bin';
}

export function buildBaiduMultipart(fields, blob, filename, boundary = `----zhenku${Math.random().toString(36).slice(2)}`) {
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
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n`,
    'Content-Type: application/octet-stream\r\n\r\n'
  ]));
  parts.push(blob);
  parts.push(new Blob([`\r\n--${boundary}--\r\n`]));
  return {
    boundary,
    blob: new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` })
  };
}

function isoFromSeconds(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

export class BaiduDriveAdapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = 'baidu-drive';
    this.folderCache = new Map();
    this.fileCache = new Map();
    this.rootPath = null;
    this.lastListWarning = null;
  }

  get config() {
    if (!this.backend.config) this.backend.config = {};
    return this.backend.config;
  }

  get proxyUrl() {
    return this.backend.config?.proxyUrl || '/api/webdav-proxy';
  }

  appPath() {
    const value = String(this.backend.config?.appPath || '/apps/zhenku').trim();
    return value.startsWith('/') ? value.replace(/\/+$/, '') : `/${value.replace(/\/+$/, '')}`;
  }

  rootFolderName() {
    return sanitizeBaiduSegment(this.backend.config?.rootFolderName || 'Zhenku', 'Zhenku');
  }

  async token(force = false) {
    if (force) invalidateOAuthToken(this.backend);
    return ensureOAuthToken(
      this.backend,
      (config) => refreshBaiduAccessToken({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        refreshToken: config.refreshToken,
        proxyUrl: this.proxyUrl
      }),
      { missingMessage: '百度网盘授权已过期，请重新授权' }
    );
  }

  async api(method, path, params = {}, { base = PAN_BASE, post = false, attempts = 2 } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const token = await this.token(attempt > 0);
        const url = new URL(`${base}${path}`);
        const all = { ...params, access_token: token };
        url.searchParams.set('access_token', token);
        if (params.method) url.searchParams.set('method', String(params.method));
        let body = null;
        if (post) {
          body = new URLSearchParams();
          for (const [name, value] of Object.entries(all)) {
            if (name === 'method' || name === 'access_token') continue;
            if (value === undefined || value === null || value === '') continue;
            body.set(name, String(value));
          }
        } else {
          for (const [name, value] of Object.entries(all)) {
            if (name === 'method' || name === 'access_token') continue;
            if (value === undefined || value === null || value === '') continue;
            url.searchParams.set(name, String(value));
          }
        }
        const response = await remoteRequest({
          method: post ? 'POST' : 'GET',
          url: url.toString(),
          headers: {
            'User-Agent': USER_AGENT,
            ...(post ? { 'content-type': 'application/x-www-form-urlencoded' } : {})
          },
          body: body ? body.toString() : null,
          proxyUrl: this.proxyUrl
        });
        let data = null;
        try {
          data = decodeJson(response);
        } catch {
          data = null;
        }
        const errno = Number(data?.errno ?? 0);
        if (attempt === 0 && ([ -6, 110, 111 ].includes(errno) || response.status === 401)) {
          invalidateOAuthToken(this.backend);
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`百度网盘请求失败：HTTP ${response.status}`);
        }
        if (Number.isFinite(errno) && errno !== 0) {
          throw new Error(`百度网盘接口错误：${data?.errmsg || data?.error || errno}`);
        }
        return data;
      } catch (error) {
        lastError = error;
        throw error;
      }
    }
    throw lastError || new Error('百度网盘请求失败');
  }

  async fileApi(methodName, params = {}, options = {}) {
    return this.api(methodName, '/file', { method: methodName, ...params }, options);
  }

  async multimediaApi(methodName, params = {}) {
    return this.api(methodName, '/multimedia', { method: methodName, ...params });
  }

  async listDir(path, { useCache = true } = {}) {
    if (useCache && this.fileCache.has(path)) return this.fileCache.get(path);
    const all = [];
    let start = 0;
    for (let page = 0; page < 20; page++) {
      const data = await this.fileApi('list', {
        dir: path,
        start,
        limit: 1000,
        order: 'name',
        desc: 0
      });
      const list = Array.isArray(data?.list) ? data.list : [];
      all.push(...list);
      if (!Number(data?.has_more) || !list.length) break;
      start += list.length;
    }
    if (useCache) this.fileCache.set(path, all);
    return all;
  }

  clearCache(path) {
    if (path === undefined || path === null) this.fileCache.clear();
    else this.fileCache.delete(path);
  }

  async createFolder(path) {
    await this.fileApi('create', { path, isdir: 1, size: 0 }, { post: true });
    this.clearCache(path.replace(/\/[^/]+$/, '') || '/');
    return path;
  }

  async ensureRoot() {
    if (this.rootPath) return this.rootPath;
    const appPath = this.appPath();
    let entries;
    try {
      entries = await this.listDir(appPath);
    } catch (error) {
      throw new Error(`百度网盘应用目录不可访问：${appPath}。请确认开放平台应用名称与「应用目录」一致，并已授权 netdisk 权限。`);
    }
    const name = this.rootFolderName();
    let folder = entries.find((entry) => Number(entry.isdir) === 1 && entry.server_filename === name);
    const path = `${appPath}/${name}`;
    if (!folder) await this.createFolder(path);
    this.rootPath = path;
    return path;
  }

  async findFolder(parentPath, name) {
    const entries = await this.listDir(parentPath);
    return entries.find((entry) => Number(entry.isdir) === 1 && entry.server_filename === name) || null;
  }

  async resolveMediaFolder(mediaId, { create = false, folderName = '' } = {}) {
    const rootPath = await this.ensureRoot();
    const legacy = sanitizeBaiduSegment(mediaId);
    const preferred = folderName ? sanitizeBaiduSegment(folderName) : legacy;
    let folder = await this.findFolder(rootPath, preferred);
    if (!folder && preferred !== legacy) {
      folder = await this.findFolder(rootPath, legacy);
    }
    if (!folder && create) {
      await this.createFolder(`${rootPath}/${preferred}`);
      folder = { server_filename: preferred, isdir: 1, path: `${rootPath}/${preferred}` };
    }
    const name = folder?.server_filename || preferred;
    return { rootPath, folder, path: `${rootPath}/${name}`, name };
  }

  async findFile(folderPath, fileName) {
    const entries = await this.listDir(folderPath);
    return entries.find((entry) => Number(entry.isdir) !== 1 && entry.server_filename === fileName) || null;
  }

  async auth() {
    await this.token();
    return { ok: true };
  }

  async testConnection() {
    await this.token();
    await this.ensureRoot();
    return { ok: true, message: `百度网盘目录可访问：${this.rootPath}` };
  }

  async mkdir() {
    await this.ensureRoot();
    return true;
  }

  async upload(key, blob, meta = null) {
    const { mediaId } = parseBaiduKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const { folder, path: folderPath } = await this.resolveMediaFolder(mediaId, { create: true, folderName });
    if (!folder) throw new Error('百度网盘媒体目录创建失败');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const filename = baiduFileName(key, meta);
    const filePath = `${folderPath}/${filename}`;
    const existing = await this.findFile(folderPath, filename);
    if (existing) await this.removePath(filePath);

    const blocks = [];
    for (let offset = 0; offset < bytes.length; offset += BLOCK_SIZE) {
      blocks.push(bytes.subarray(offset, Math.min(offset + BLOCK_SIZE, bytes.length)));
    }
    if (!blocks.length) blocks.push(new Uint8Array());
    const blockMd5 = blocks.map((block) => md5Hex(block));
    const wholeMd5 = md5Hex(bytes);
    const sliceMd5 = md5Hex(bytes.subarray(0, Math.min(256 * 1024, bytes.length)));

    const pre = await this.fileApi('precreate', {
      path: filePath,
      size: bytes.length,
      isdir: 0,
      autoinit: 1,
      rtype: 3,
      block_list: JSON.stringify(blockMd5),
      'content-md5': wholeMd5,
      'slice-md5': sliceMd5
    }, { post: true });
    const uploadId = pre?.uploadid;
    if (!uploadId) throw new Error('百度网盘预上传响应缺少 uploadid');
    const required = Array.isArray(pre.block_list) && pre.block_list.length
      ? pre.block_list.map(Number)
      : (blocks.length === 1 ? [0] : []);
    const token = await this.token();
    for (const index of required) {
      const block = blocks[index];
      if (!block) continue;
      const { blob: body, boundary } = buildBaiduMultipart({}, new Blob([block]), filename);
      const url = new URL(`${PCS_BASE}/superfile2`);
      url.searchParams.set('method', 'upload');
      url.searchParams.set('access_token', token);
      url.searchParams.set('type', 'tmpfile');
      url.searchParams.set('path', filePath);
      url.searchParams.set('uploadid', uploadId);
      url.searchParams.set('partseq', String(index));
      const response = await remoteRequest({
        method: 'POST',
        url: url.toString(),
        headers: {
          'User-Agent': USER_AGENT,
          'content-type': `multipart/form-data; boundary=${boundary}`
        },
        body,
        proxyUrl: this.proxyUrl
      });
      const data = decodeJson(response);
      if (response.status < 200 || response.status >= 300 || Number(data?.errno ?? 0) !== 0) {
        throw new Error(`百度网盘分片上传失败：${data?.errmsg || `HTTP ${response.status}`}`);
      }
    }
    await this.fileApi('create', {
      path: filePath,
      size: bytes.length,
      isdir: 0,
      uploadid: uploadId,
      block_list: JSON.stringify(blockMd5),
      rtype: 3
    }, { post: true });
    this.clearCache(folderPath);
    return { key, size: bytes.length };
  }

  async downloadInfos(fsIds) {
    const ids = fsIds.map(Number).filter((id) => Number.isFinite(id));
    if (!ids.length) return [];
    const token = await this.token();
    const urls = new Map();
    // filemetas 支持一次查询多个 fs_id；按 100 个一批，避免 200 片时发 200 次请求。
    for (let offset = 0; offset < ids.length; offset += 100) {
      const chunk = ids.slice(offset, offset + 100);
      const data = await this.multimediaApi('filemetas', {
        fsids: JSON.stringify(chunk),
        dlink: 1
      });
      for (const item of data?.list || []) {
        if (!item?.dlink) continue;
        try {
          const url = new URL(item.dlink);
          if (!url.searchParams.has('access_token')) url.searchParams.set('access_token', token);
          urls.set(String(item.fs_id), url.toString());
        } catch {
          /* 忽略非法 dlink */
        }
      }
    }
    return fsIds.map((id) => urls.get(String(id)) || null);
  }

  async downloadInfo(fsId) {
    const [url] = await this.downloadInfos([fsId]);
    if (!url) throw new Error('百度网盘未返回下载地址');
    return url;
  }

  async downloadUrl(url) {
    const response = await remoteRequest({
      method: 'GET',
      url,
      headers: { 'User-Agent': USER_AGENT },
      proxyUrl: this.proxyUrl
    });
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`百度网盘下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers?.['content-type'] || 'application/octet-stream'
    });
  }

  async download(key, meta = null) {
    const { mediaId } = parseBaiduKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const { path: folderPath } = await this.resolveMediaFolder(mediaId, { folderName });
    const file = await this.findFile(folderPath, baiduFileName(key, meta));
    if (!file) throw new Error(`百度网盘文件不存在：${key}`);
    return this.downloadUrl(await this.downloadInfo(file.fs_id));
  }

  async stat(key, meta = null) {
    const { mediaId } = parseBaiduKey(key);
    const folderName = String(meta?.remoteDirectory || meta?.directoryName || '').trim();
    const { path: folderPath } = await this.resolveMediaFolder(mediaId, { folderName });
    const file = await this.findFile(folderPath, baiduFileName(key, meta));
    if (!file) return null;
    return {
      key,
      size: Number(file.size) || 0,
      createdAt: isoFromSeconds(file.server_mtime)
    };
  }

  async removePath(path) {
    await this.fileApi('filemanager', {
      opera: 'delete',
      async: 0,
      filelist: JSON.stringify([path])
    }, { post: true });
    this.clearCache(path.replace(/\/[^/]+$/, '') || '/');
  }

  async remove(key) {
    const { mediaId } = parseBaiduKey(key);
    const { path: folderPath } = await this.resolveMediaFolder(mediaId);
    const file = await this.findFile(folderPath, baiduFileName(key));
    if (!file) return;
    await this.removePath(`${folderPath}/${baiduFileName(key)}`);
  }

  async removePrefix(prefix, context = null) {
    const { mediaId } = parseBaiduKey(prefix);
    if (!mediaId) return 0;
    const folderName = String(
      context?.manifest?.storageDirectory || context?.remoteDirectory || context?.directoryName || ''
    ).trim();
    const { folder, path } = await this.resolveMediaFolder(mediaId, { folderName });
    if (!folder) return 0;
    await this.removePath(path);
    return 1;
  }

  async list(prefix) {
    const { mediaId } = parseBaiduKey(prefix);
    const { path } = await this.resolveMediaFolder(mediaId);
    const entries = await this.listDir(path);
    return entries.map((entry) => ({
      key: entry.server_filename,
      size: Number(entry.size) || 0,
      createdAt: isoFromSeconds(entry.server_mtime)
    }));
  }

  async getResolvedUrl(key) {
    const { mediaId } = parseBaiduKey(key);
    const { path } = await this.resolveMediaFolder(mediaId);
    const file = await this.findFile(path, baiduFileName(key));
    return file ? this.downloadInfo(file.fs_id) : null;
  }

  async readManifest(folderPath) {
    const entries = await this.listDir(folderPath);
    const manifest = entries.find((entry) => Number(entry.isdir) !== 1 && entry.server_filename === 'manifest.json');
    if (!manifest) return null;
    const blob = await this.downloadUrl(await this.downloadInfo(manifest.fs_id));
    const data = JSON.parse(await blob.text());
    validateManifest(data);
    return data;
  }

  async listRemoteMedia(options = {}) {
    const appOnly = Boolean(options.appOnly);
    this.lastListWarning = null;
    let warning = null;
    const items = [];
    const rootPath = await this.ensureRoot();
    const folders = (await this.listDir(rootPath))
      .filter((entry) => Number(entry.isdir) === 1)
      .slice(0, 80);
    for (const folder of folders) {
      try {
        const path = `${rootPath}/${folder.server_filename}`;
        const manifest = await this.readManifest(path);
        if (!manifest) continue;
        items.push(buildCloudMedia(manifest, {
          backendId: this.id,
          backendType: 'baidu-drive',
          directoryName: folder.server_filename,
          createdAt: isoFromSeconds(folder.server_mtime)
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
        const rootFiles = await this.listDir(rootPath);
        for (const entry of rootFiles) {
          if (Number(entry.isdir) === 1 || !isMediaFileName(entry.server_filename)) continue;
          items.push(buildRawCloudMedia({
            backendId: this.id,
            backendType: 'baidu-drive',
            fileName: entry.server_filename,
            sizeBytes: entry.size,
            createdAt: isoFromSeconds(entry.server_mtime),
            rawKey: entry.fs_id,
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
    const rootPath = await this.ensureRoot();
    const rootFiles = await this.listDir(rootPath);
    const raw = rootFiles
      .filter((entry) => Number(entry.isdir) !== 1 && isMediaFileName(entry.server_filename))
      .map((entry) => buildRawCloudMedia({
        backendId: this.id,
        backendType: 'baidu-drive',
        fileName: entry.server_filename,
        sizeBytes: entry.size,
        createdAt: isoFromSeconds(entry.server_mtime),
        rawKey: entry.fs_id,
        rawUrl: null
      }));
    const start = Math.max(0, Number(cursor) || 0);
    const end = start + Math.max(1, Number(limit) || 10);
    const next = end < raw.length ? String(end) : null;
    return { items: raw.slice(start, end), cursor: next, hasMore: Boolean(next), warning: this.lastListWarning };
  }

  async downloadRaw(item) {
    if (!item?.rawKey) throw new Error('缺少百度网盘文件 ID');
    return this.downloadUrl(await this.downloadInfo(item.rawKey));
  }

  async deleteCloudItem(item) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少百度网盘文件 ID');
      const rootPath = await this.ensureRoot();
      const entries = await this.listDir(rootPath);
      const file = entries.find((entry) => Number(entry.fs_id) === Number(item.rawKey));
      if (file) await this.removePath(`${rootPath}/${file.server_filename}`);
      return { deleted: 1 };
    }
    const removed = await this.removePrefix(`${this.id}::${item.id}::`, item);
    return { deleted: removed };
  }

  async renameCloudItem(item, newName) {
    if (!item) throw new Error('缺少云端媒体信息');
    const name = ensureFileExtension(newName, item.fileName);
    if (item.raw) {
      if (!item.rawKey) throw new Error('缺少百度网盘文件 ID');
      const rootPath = await this.ensureRoot();
      const entries = await this.listDir(rootPath);
      const file = entries.find((entry) => Number(entry.fs_id) === Number(item.rawKey));
      if (!file) throw new Error('百度网盘文件不存在');
      await this.fileApi('filemanager', {
        opera: 'rename',
        async: 0,
        filelist: JSON.stringify([{ path: `${rootPath}/${file.server_filename}`, newname: name }])
      }, { post: true });
      this.clearCache(rootPath);
      return { name };
    }
    if (!item.manifest) throw new Error('该云端媒体缺少索引，无法重命名');
    const updated = {
      ...item.manifest,
      source: { ...item.manifest.source, fileName: name }
    };
    const folderName = String(item.manifest.storageDirectory || item.directoryName || '').trim();
    const { path } = await this.resolveMediaFolder(item.id, { create: true, folderName });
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
    this.clearCache(path);
    return { name };
  }

  /** 惰性解析单个分片下载地址：目录只列一次，dlink 仅按需获取。 */
  async createStreamResolver(media) {
    if (!media?.manifest) return null;
    const proxyUrl = this.proxyUrl;
    const segments = new Map((media.manifest.segments || []).map((segment) => [segment.index, segment]));
    const urlCache = new Map();
    let prepared = null;
    const prepare = async () => {
      const folderName = String(media.manifest?.storageDirectory || media.directoryName || '').trim();
      const { path: folderPath } = await this.resolveMediaFolder(media.id, { folderName });
      const files = await this.listDir(folderPath);
      return new Map(files.map((entry) => [entry.server_filename, entry]));
    };
    return {
      resolveSegment: async (index) => {
        if (urlCache.has(index)) {
          return { url: urlCache.get(index), headers: { 'User-Agent': USER_AGENT }, proxyUrl };
        }
        const segment = segments.get(index);
        if (!segment) throw new Error(`百度网盘分片 ${index} 不存在`);
        if (!prepared) {
          prepared = prepare().catch((error) => {
            prepared = null;
            throw error;
          });
        }
        const byName = await prepared;
        const name = segment.remoteName
          || baiduFileName(`${this.id}::${media.id}::seg::${segment.index}`);
        const file = byName.get(name);
        if (!file) throw new Error(`百度网盘分片不存在：${name}`);
        const url = await this.downloadInfo(file.fs_id);
        urlCache.set(index, url);
        return { url, headers: { 'User-Agent': USER_AGENT }, proxyUrl };
      }
    };
  }

  async buildStreamSpec(media, options = {}) {
    if (!media?.manifest || (media.encrypted && !options.allowEncrypted)) return null;
    const folderName = String(media.manifest?.storageDirectory || media.directoryName || '').trim();
    const { path: folderPath } = await this.resolveMediaFolder(media.id, { folderName });
    const files = await this.listDir(folderPath);
    const byName = new Map(files.map((entry) => [entry.server_filename, entry]));
    const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
    let offset = 0;
    const planned = segments.map((segment) => {
      const name = segment.remoteName
        || baiduFileName(`${this.id}::${media.id}::seg::${segment.index}`);
      const file = byName.get(name);
      if (!file) throw new Error(`百度网盘分片不存在：${name}`);
      const start = offset;
      const end = start + Number(segment.sizeBytes || 0);
      offset = end;
      return { file, segment, start, end };
    });
    const urls = await this.downloadInfos(planned.map((entry) => entry.file.fs_id));
    const specs = planned.map((entry, index) => {
      if (!urls[index]) throw new Error('百度网盘未返回分片下载地址');
      return {
        start: entry.start,
        end: entry.end,
        url: urls[index],
        headers: {},
        ...(media.encrypted ? {
          nonce: entry.segment.nonce,
          tag: entry.segment.tag,
          sha256: entry.segment.sha256
        } : {})
      };
    });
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
