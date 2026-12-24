import { isDesktop, nativeHttpRequest } from '../desktop.js';
import { fromBase64, toBase64, utf8 } from '../crypto/util.js';
import { dbAll, kvGet, kvSet } from '../db.js';
import { ensureFileExtension, safeFileName, sleep } from '../utils.js';
import { buildCloudMedia, buildRawCloudMedia, isMediaFileName } from '../core/cloud-media.js';
import { validateManifest } from '../core/manifest.js';

/**
 * 真实 WebDAV 适配器。
 *
 * - 桌面端通过 Tauri Rust 侧发起请求，避免浏览器 CORS 限制；
 * - Web 端直接 fetch，要求 WebDAV 服务端允许跨域与 Authorization 预检；
 * - 对象路径由内部 key 映射：`backendId::mediaId::seg::0` → `backendId/mediaId/seg/0`。
 */

function normalizeBaseUrl(config) {
  const url = String(config?.url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头');
  }
  return url;
}

function basicAuth(config) {
  const username = String(config?.username || '');
  const password = String(config?.password || '');
  if (!username) throw new Error('WebDAV 用户名不能为空');
  return `Basic ${toBase64(utf8(`${username}:${password}`))}`;
}

function encodePath(key) {
  return String(key)
    .split('::')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function keyUrl(baseUrl, key) {
  const path = encodePath(key);
  return path ? `${baseUrl}/${path}` : baseUrl;
}

function dirUrl(baseUrl, prefix) {
  const clean = String(prefix || '').replace(/::+$/, '');
  const path = encodePath(clean);
  return path ? `${baseUrl}/${path}` : baseUrl;
}

function parseMediaKey(key) {
  const parts = String(key || '').split('::');
  return {
    mediaId: parts[1] || '',
    kind: parts[2] || '',
    index: parts[3] || '0'
  };
}

function mediaDirName(fileName, mediaId, customName = '') {
  const custom = String(customName || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  if (custom) return custom.slice(0, 120);
  const base = safeFileName(fileName || 'media').replace(/\.[^.]+$/, '').slice(0, 80) || 'media';
  return base;
}

function segmentFileName(key, meta = null) {
  if (meta?.remoteName) return meta.remoteName;
  const parts = String(key || '').split('::');
  if (parts[2] === 'manifest') return 'manifest.json';
  if (parts[2] === 'poster') return 'poster.jpg';
  if (parts[2] === 'seg') return `seg_${String(parts[3] || '0').padStart(4, '0')}.bin`;
  return parts[parts.length - 1] || 'blob.bin';
}

function isServiceUnavailable(error) {
  return /HTTP (429|502|503|504)|暂时不可用|Too many requests|BlockedTemporarily/i.test(
    String(error?.message || '')
  );
}

async function bodyToBase64(body) {
  if (!body) return null;
  if (typeof body === 'string') return toBase64(utf8(body));
  if (body instanceof Uint8Array) return toBase64(body);
  return toBase64(new Uint8Array(await body.arrayBuffer()));
}

export class WebdavAdapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = 'webdav';
    this.baseUrl = normalizeBaseUrl(backend.config);
    this.directories = null;
  }

  async directoryMap() {
    if (this.directories) return this.directories;
    try {
      this.directories = (await kvGet(`webdav-dir:${this.id}`, {})) || {};
    } catch {
      this.directories = {};
    }
    return this.directories;
  }

  async rememberDirectory(mediaId, directory) {
    try {
      const map = await this.directoryMap();
      map[mediaId] = directory;
      await kvSet(`webdav-dir:${this.id}`, map);
    } catch {
      /* 目录映射失败不影响上传 */
    }
  }

  async directoryFor(mediaId, meta = null) {
    const map = await this.directoryMap();
    const explicit = String(
      meta?.remoteDirectory || meta?.storageDirectory || meta?.directoryName || ''
    ).trim();
    if (explicit) {
      let directory = mediaDirName(meta?.fileName || mediaId, mediaId, explicit);
      const conflict = Object.entries(map).some(([id, value]) => id !== mediaId && value === directory);
      if (conflict) directory = `${directory}_${String(mediaId).slice(-6)}`;
      map[mediaId] = directory;
      await this.rememberDirectory(mediaId, directory);
      return directory;
    }
    if (meta?.fileName) {
      let directory = mediaDirName(meta.fileName, mediaId, '');
      const conflict = Object.entries(map).some(([id, value]) => id !== mediaId && value === directory);
      if (conflict) directory = `${directory}_${String(mediaId).slice(-6)}`;
      if (map[mediaId] !== directory) {
        map[mediaId] = directory;
        await this.rememberDirectory(mediaId, directory);
      }
      return directory;
    }
    return map[mediaId] || mediaId;
  }

  async fileUrl(key, meta = null) {
    const { mediaId } = parseMediaKey(key);
    const directory = await this.directoryFor(mediaId, meta);
    return `${this.baseUrl}/${encodeURIComponent(directory)}/${encodeURIComponent(segmentFileName(key, meta))}`;
  }

  headers(extra = {}) {
    return {
      authorization: basicAuth(this.backend.config),
      ...extra
    };
  }

  async request(method, url, options = {}) {
    const attempts = 3;
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await this.requestOnce(method, url, options);
        // 429 / 502 / 503 / 504 多为服务端限流或临时不可用，退避后重试。
        if ([429, 502, 503, 504].includes(response.status) && attempt < attempts - 1) {
          let detail = '';
          try {
            detail = new TextDecoder().decode(response.body || new Uint8Array());
          } catch {
            detail = '';
          }
          // 坚果云明确返回 BlockedTemporarily 时重试只会加重限流，直接交给调用方提示。
          if (/BlockedTemporarily|Too many requests are received recently/i.test(detail)) {
            return response;
          }
          const retryAfter = Number(response.headers?.['retry-after'] || response.headers?.['Retry-After']);
          const delay = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 5000)
            : 600 * 2 ** attempt;
          await sleep(delay);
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
    throw lastError || new Error('WebDAV 请求失败');
  }

  async requestOnce(method, url, { headers = {}, body = null } = {}) {
    const requestHeaders = this.headers(headers);
    if (isDesktop()) {
      const response = await nativeHttpRequest({
        method,
        url,
        headers: requestHeaders,
        bodyBase64: await bodyToBase64(body)
      });
      return {
        status: response.status,
        headers: response.headers || {},
        body: fromBase64(response.bodyBase64 || '')
      };
    }

    // Web 端优先走同源代理（scripts/serve.mjs 的 /api/webdav-proxy），绕开 CORS。
    const proxyUrl = String(this.backend.config?.proxyUrl || '/api/webdav-proxy').trim();
    if (proxyUrl) {
      let proxyAvailable = true;
      try {
        const proxyResponse = await fetch(proxyUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            method,
            url,
            headers: requestHeaders,
            bodyBase64: await bodyToBase64(body)
          })
        });
        if (proxyResponse.ok) {
          const data = await proxyResponse.json();
          return {
            status: data.status,
            headers: data.headers || {},
            body: fromBase64(data.bodyBase64 || '')
          };
        }
        if (proxyResponse.status === 404) {
          proxyAvailable = false;
        } else {
          let message = `HTTP ${proxyResponse.status}`;
          try {
            const data = await proxyResponse.json();
            if (data?.error) message = data.error;
          } catch {
            /* 非 JSON 错误 */
          }
          throw new Error(`WebDAV 代理请求失败：${message}`);
        }
      } catch (error) {
        if (error instanceof TypeError || /Failed to fetch|fetch failed/i.test(error.message)) {
          proxyAvailable = false;
        } else {
          throw error;
        }
      }
      if (!proxyAvailable) {
        /* 代理不可用时继续尝试浏览器直连 */
      }
    }

    let response;
    try {
      response = await fetch(url, { method, headers: requestHeaders, body });
    } catch (error) {
      throw new Error(
        `WebDAV 请求失败（浏览器端可能被 CORS 拦截）：${error.message}。可运行 scripts/serve.mjs 使用同源代理，桌面端会自动走原生网络。`
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const responseHeaders = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    return { status: response.status, headers: responseHeaders, body: bytes };
  }

  async auth() {
    normalizeBaseUrl(this.backend.config);
    basicAuth(this.backend.config);
    return { ok: true };
  }

  async testConnection() {
    const response = await this.request('PROPFIND', this.baseUrl, {
      headers: { depth: '0', 'content-type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>'
    });
    if ([200, 207].includes(response.status)) return { ok: true, message: 'WebDAV 目录可访问' };
    if (response.status === 404) {
      throw new Error('WebDAV 目录不存在（HTTP 404），请先在服务端创建该目录，或检查地址是否包含完整路径');
    }
    if ([401, 403].includes(response.status)) {
      throw new Error(`WebDAV 认证失败（HTTP ${response.status}），请检查用户名、密码或应用专用密码`);
    }
    if (response.status === 410) {
      let hostname = '';
      try { hostname = new URL(this.baseUrl).hostname.toLowerCase(); } catch { hostname = ''; }
      const hint = hostname.endsWith('jianguoyun.com')
        ? '坚果云的 WebDAV 根地址应为 https://dav.jianguoyun.com/dav/，不要使用 /zhenku 这类尚未创建的路径。'
        : '请检查 WebDAV 地址中的路径是否存在。';
      throw new Error(`WebDAV 连接失败：HTTP 410 Gone。${hint}`);
    }
    if ([429, 502, 503, 504].includes(response.status)) {
      let detail = '';
      try {
        detail = new TextDecoder().decode(response.body || new Uint8Array());
      } catch {
        detail = '';
      }
      if (/BlockedTemporarily|Too many requests are received recently/i.test(detail)) {
        throw new Error('坚果云 WebDAV 临时限流（BlockedTemporarily），请等待一段时间后再刷新；期间可切换到一刻相册存储');
      }
      throw new Error(`WebDAV 服务暂时不可用（HTTP ${response.status}），请稍后重试`);
    }
    throw new Error(`WebDAV 连接失败：HTTP ${response.status}`);
  }

  async ensureDirectory(directory) {
    const parts = String(directory || '')
      .replace(/::/g, '/')
      .split('/')
      .filter(Boolean);
    let current = this.baseUrl;
    for (const part of parts) {
      current += `/${encodeURIComponent(part)}`;
      const response = await this.request('MKCOL', current);
      if (![200, 201, 204, 405].includes(response.status)) {
        throw new Error(`WebDAV 创建目录失败：HTTP ${response.status}（${part}）`);
      }
    }
    return true;
  }

  async mkdir(prefix = '') {
    return this.ensureDirectory(prefix);
  }

  async upload(key, blob, meta = null) {
    const { mediaId } = parseMediaKey(key);
    const directory = await this.directoryFor(mediaId, meta);
    await this.ensureDirectory(directory);
    const url = `${this.baseUrl}/${encodeURIComponent(directory)}/${encodeURIComponent(segmentFileName(key, meta))}`;
    const response = await this.request('PUT', url, {
      headers: { 'content-type': blob.type || 'application/octet-stream' },
      body: blob
    });
    if (![200, 201, 204].includes(response.status)) {
      throw new Error(`WebDAV 上传失败：HTTP ${response.status}`);
    }
    return { key, size: blob.size };
  }

  async download(key, meta = null) {
    let response = await this.request('GET', await this.fileUrl(key, meta));
    if ((response.status === 404 || response.status === 409) && !meta) {
      response = await this.request('GET', keyUrl(this.baseUrl, key));
    }
    if (response.status === 404 || response.status === 409) throw new Error(`WebDAV 文件不存在：${key}`);
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`WebDAV 下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers['content-type'] || 'application/octet-stream'
    });
  }

  async stat(key, meta = null) {
    let response = await this.request('HEAD', await this.fileUrl(key, meta));
    if ((response.status === 404 || response.status === 409) && !meta) {
      response = await this.request('HEAD', keyUrl(this.baseUrl, key));
    }
    // 坚果云等服务器在父目录不存在时会对 HEAD 返回 409，这一样表示“文件还不存在”。
    if (response.status === 404 || response.status === 409) return null;
    if (response.status !== 200) throw new Error(`WebDAV 查询失败：HTTP ${response.status}`);
    return {
      key,
      size: Number(response.headers['content-length']) || 0,
      createdAt: response.headers['last-modified'] || null
    };
  }

  async remove(key, meta = null) {
    let response = await this.request('DELETE', await this.fileUrl(key, meta));
    if ((response.status === 404 || response.status === 409) && !meta) {
      response = await this.request('DELETE', keyUrl(this.baseUrl, key));
    }
    if (![200, 204, 404, 409].includes(response.status)) {
      throw new Error(`WebDAV 删除失败：HTTP ${response.status}`);
    }
  }

  async removeDirectory(url) {
    const response = await this.request('DELETE', url);
    if ([200, 204].includes(response.status)) return 1;
    if (response.status === 404 || response.status === 409) return 0;

    // 部分服务端不允许递归删除集合，退化为先删除目录内文件再删目录。
    const listResponse = await this.request('PROPFIND', url, {
      headers: { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>'
    });
    if (listResponse.status === 404) return 0;
    if (![200, 207].includes(listResponse.status)) {
      throw new Error(`WebDAV 列举失败：HTTP ${listResponse.status}`);
    }
    const hrefs = this.parseHrefs(listResponse.body);
    let removed = 0;
    for (const href of hrefs) {
      const absolute = this.resolveHref(href);
      if (!absolute || absolute.replace(/\/+$/, '') === url.replace(/\/+$/, '')) continue;
      const deleteResponse = await this.request('DELETE', absolute);
      if ([200, 204, 404].includes(deleteResponse.status)) removed++;
    }
    await this.request('DELETE', url);
    return removed;
  }

  async removePrefix(prefix, context = null) {
    const { mediaId } = parseMediaKey(prefix);
    const directory = await this.directoryFor(mediaId, context ? {
      fileName: context.fileName,
      directoryName: context.directoryName || '',
      remoteDirectory: context.manifest?.storageDirectory || context.remoteDirectory || '',
      mediaId
    } : null);
    let removed = await this.removeDirectory(`${this.baseUrl}/${encodeURIComponent(directory)}`);
    // 兼容旧版本布局：backendId/mediaId/seg/0
    if (removed === 0) {
      removed += await this.removeDirectory(dirUrl(this.baseUrl, prefix));
    }
    try {
      const map = await this.directoryMap();
      delete map[mediaId];
      await kvSet(`webdav-dir:${this.id}`, map);
    } catch {
      /* ignore */
    }
    return removed;
  }

  async deleteCloudItem(item) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) {
      if (!item.rawUrl) throw new Error('缺少云端文件地址');
      const response = await this.request('DELETE', item.rawUrl);
      if (![200, 204, 404].includes(response.status)) {
        throw new Error(`WebDAV 删除失败：HTTP ${response.status}`);
      }
      return { deleted: 1 };
    }
    const context = {
      fileName: item.fileName,
      directoryName: item.directoryName || '',
      remoteDirectory: item.manifest?.storageDirectory || '',
      mediaId: item.id
    };
    const removed = await this.removePrefix(`${this.id}::${item.id}::`, context);
    return { deleted: removed };
  }

  async renameCloudItem(item, newName) {
    if (!item) throw new Error('缺少云端媒体信息');
    const name = ensureFileExtension(newName, item.fileName);
    if (item.raw) {
      if (!item.rawUrl) throw new Error('缺少云端文件地址');
      const target = new URL(item.rawUrl);
      const parent = target.pathname.replace(/[^/]+$/, '');
      const nextUrl = `${target.origin}${parent}${encodeURIComponent(name)}`;
      const response = await this.request('MOVE', item.rawUrl, {
        headers: { destination: nextUrl, overwrite: 'F' }
      });
      if (![200, 201, 204].includes(response.status)) {
        throw new Error(`WebDAV 重命名失败：HTTP ${response.status}`);
      }
      return { name };
    }
    if (!item.manifest) throw new Error('该云端媒体缺少索引，无法重命名');
    const context = {
      fileName: item.fileName,
      directoryName: item.directoryName || '',
      remoteDirectory: item.manifest?.storageDirectory || '',
      mediaId: item.id
    };
    const directory = await this.directoryFor(item.id, context);
    const updated = {
      ...item.manifest,
      source: { ...item.manifest.source, fileName: name }
    };
    const blob = new Blob([JSON.stringify(updated, null, 2)], { type: 'application/json' });
    const url = `${this.baseUrl}/${encodeURIComponent(directory)}/manifest.json`;
    const response = await this.request('PUT', url, {
      headers: { 'content-type': 'application/json' },
      body: blob
    });
    if (![200, 201, 204].includes(response.status)) {
      throw new Error(`WebDAV 更新索引失败：HTTP ${response.status}`);
    }
    return { name, directory };
  }

  async list(prefix) {
    const { mediaId } = parseMediaKey(prefix);
    const directory = await this.directoryFor(mediaId);
    const url = `${this.baseUrl}/${encodeURIComponent(directory)}`;
    const response = await this.request('PROPFIND', url, {
      headers: { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/></prop></propfind>'
    });
    if (response.status === 404) return [];
    if ([429, 502, 503, 504].includes(response.status)) {
      let detail = '';
      try {
        detail = new TextDecoder().decode(response.body || new Uint8Array());
      } catch {
        detail = '';
      }
      if (/BlockedTemporarily|Too many requests are received recently/i.test(detail)) {
        throw new Error('坚果云 WebDAV 临时限流（BlockedTemporarily），请等待一段时间后再刷新；期间可切换到一刻相册存储');
      }
      throw new Error(`WebDAV 服务暂时不可用（HTTP ${response.status}），请稍后重试`);
    }
    if (![200, 207].includes(response.status)) {
      throw new Error(`WebDAV 列举失败：HTTP ${response.status}`);
    }
    return this.parseHrefs(response.body).map((href) => ({
      key: href,
      href: this.resolveHref(href)
    }));
  }

  async getResolvedUrl(key, meta = null) {
    return this.fileUrl(key, meta);
  }

  async propfindEntries(url, depth = '1') {
    const response = await this.request('PROPFIND', url, {
      headers: { depth, 'content-type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/><displayname/></prop></propfind>'
    });
    if (response.status === 404) return [];
    if ([429, 502, 503, 504].includes(response.status)) {
      let detail = '';
      try {
        detail = new TextDecoder().decode(response.body || new Uint8Array());
      } catch {
        detail = '';
      }
      if (/BlockedTemporarily|Too many requests are received recently/i.test(detail)) {
        throw new Error('坚果云 WebDAV 临时限流（BlockedTemporarily），请等待一段时间后再刷新；期间可切换到一刻相册存储');
      }
      throw new Error(`WebDAV 服务暂时不可用（HTTP ${response.status}），请稍后重试`);
    }
    if (![200, 207].includes(response.status)) {
      throw new Error(`WebDAV 列举失败：HTTP ${response.status}`);
    }
    const text = new TextDecoder().decode(response.body);
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    return [...doc.getElementsByTagNameNS('DAV:', 'response')].map((node) => {
      const href = node.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent?.trim() || '';
      let name = '';
      try {
        name = decodeURIComponent(href.split('/').filter(Boolean).pop() || '');
      } catch {
        name = href.split('/').filter(Boolean).pop() || '';
      }
      return {
        href,
        url: this.resolveHref(href),
        name,
        isDir: node.getElementsByTagNameNS('DAV:', 'collection').length > 0,
        sizeBytes: Number(node.getElementsByTagNameNS('DAV:', 'getcontentlength')[0]?.textContent) || 0,
        createdAt: node.getElementsByTagNameNS('DAV:', 'getlastmodified')[0]?.textContent || null
      };
    });
  }

  async downloadUrl(url) {
    const response = await this.request('GET', url);
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`WebDAV 下载失败：HTTP ${response.status}`);
    }
    return new Blob([response.body], {
      type: response.headers['content-type'] || 'application/octet-stream'
    });
  }

  async listRemoteMedia(options = {}) {
    const appOnly = Boolean(options.appOnly);
    const dirMap = await this.directoryMap();
    const items = [];
    const seenDirs = new Set();
    let warning = null;
    this.lastListWarning = null;

    // 1. 本机已知的已上传媒体：直接使用本地 manifest，不再为它们扫描整个 WebDAV 根目录。
    //    这既能让自己的媒体稳定出现，也能显著减少 PROPFIND 次数（坚果云会限流）。
    try {
      const localMedia = await dbAll('media');
      for (const media of localMedia) {
        if (media.status !== 'uploaded' || !media.manifest) continue;
        const ids = Array.isArray(media.backendIds) && media.backendIds.length
          ? media.backendIds
          : (media.backendId ? [media.backendId] : []);
        if (!ids.includes(this.id)) continue;
        const directory = media.manifest.storageDirectory
          || media.directoryName
          || dirMap[media.id]
          || mediaDirName(media.fileName, media.id);
        seenDirs.add(directory);
        items.push(buildCloudMedia(media.manifest, {
          backendId: this.id,
          backendType: 'webdav',
          directoryName: directory,
          createdAt: media.createdAt
        }));
      }
    } catch {
      /* 本地索引读取失败时仍尝试远端扫描 */
    }

    // 2. 根目录结果缓存 5 分钟；失败时保留本地已知媒体，不再反复重试触发更严重的限流。
    const rootUrl = this.baseUrl.replace(/\/+$/, '');
    let rootEntries = null;
    let rootError = null;
    try {
      const cached = (await kvGet(`webdav-root:${this.id}`, null)) || null;
      const fresh = cached && Date.now() - Number(cached.time || 0) < 15 * 60 * 1000;
      if (fresh && Array.isArray(cached.entries)) {
        rootEntries = cached.entries;
      } else {
        rootEntries = await this.propfindEntries(this.baseUrl, '1');
        try {
          await kvSet(`webdav-root:${this.id}`, { time: Date.now(), entries: rootEntries });
        } catch {
          /* 缓存失败不影响列表 */
        }
      }
    } catch (error) {
      rootError = error;
    }

    if (rootEntries) {
      const dirs = rootEntries
        .filter((entry) => entry.isDir && String(entry.url || '').replace(/\/+$/, '') !== rootUrl)
        .filter((entry) => !seenDirs.has(entry.name))
        .slice(0, 60);

      for (const dir of dirs) {
        try {
          const entries = await this.propfindEntries(dir.url, '1');
          const manifestEntry = entries.find((entry) => !entry.isDir && /^manifest\.json$/i.test(entry.name));
          if (!manifestEntry) continue;
          const blob = await this.downloadUrl(manifestEntry.url);
          const manifest = JSON.parse(await blob.text());
          validateManifest(manifest);
          items.push(buildCloudMedia(manifest, {
            backendId: this.id,
            backendType: 'webdav',
            directoryName: manifest.storageDirectory || dir.name,
            createdAt: manifestEntry.createdAt
          }));
        } catch (error) {
          if (isServiceUnavailable(error)) {
            warning = error.message;
            break;
          }
          /* 单个目录失败不影响其它目录 */
        }
      }

      // WebDAV 根目录下的普通媒体文件也展示为云端原始文件。
      if (!appOnly) {
        for (const entry of rootEntries) {
          if (entry.isDir || !isMediaFileName(entry.name)) continue;
          items.push(buildRawCloudMedia({
            backendId: this.id,
            backendType: 'webdav',
            fileName: entry.name,
            sizeBytes: entry.sizeBytes,
            createdAt: entry.createdAt,
            rawKey: entry.href,
            rawUrl: entry.url
          }));
        }
      }
    } else if (!items.length && rootError) {
      // 没有任何本地索引可展示时，才把远端错误抛给页面；否则用本地索引兜底。
      throw rootError;
    } else if (rootError) {
      warning = rootError.message;
    }

    this.lastListWarning = warning;
    return items;
  }

  async listRawMediaPage(cursor = '', limit = 10) {
    const rootUrl = this.baseUrl.replace(/\/+$/, '');
    let rootEntries = null;
    try {
      const cached = (await kvGet(`webdav-root:${this.id}`, null)) || null;
      const fresh = cached && Date.now() - Number(cached.time || 0) < 15 * 60 * 1000;
      if (fresh && Array.isArray(cached.entries)) {
        rootEntries = cached.entries;
      } else {
        rootEntries = await this.propfindEntries(this.baseUrl, '1');
        try {
          await kvSet(`webdav-root:${this.id}`, { time: Date.now(), entries: rootEntries });
        } catch {
          /* ignore */
        }
      }
    } catch (error) {
      throw error;
    }

    const raw = rootEntries
      .filter((entry) => !entry.isDir && isMediaFileName(entry.name))
      .map((entry) => ({
        entry,
        item: buildRawCloudMedia({
          backendId: this.id,
          backendType: 'webdav',
          fileName: entry.name,
          sizeBytes: entry.sizeBytes,
          createdAt: entry.createdAt,
          rawKey: entry.href,
          rawUrl: entry.url
        })
      }));
    const start = Math.max(0, Number(cursor) || 0);
    const end = start + Math.max(1, Number(limit) || 10);
    const slice = raw.slice(start, end);
    const next = end < raw.length ? String(end) : null;
    return { items: slice.map((entry) => entry.item), cursor: next, hasMore: Boolean(next) };
  }

  async downloadRaw(item) {
    if (!item?.rawUrl) throw new Error('缺少 WebDAV 云端文件地址');
    return this.downloadUrl(item.rawUrl);
  }

  /**
   * 惰性流式分片解析器：只解析当前需要播放的分片地址，
   * 避免 2GB / 数百片素材在起播前逐片请求目录或签名接口。
   */
  async createStreamResolver(media) {
    if (!media?.manifest) return null;
    const meta = {
      fileName: media.fileName,
      directoryName: media.directoryName || '',
      remoteDirectory: media.manifest?.storageDirectory || '',
      mediaId: media.id
    };
    const directory = await this.directoryFor(media.id, meta);
    const headers = this.headers();
    const baseUrl = this.baseUrl;
    const proxyUrl = this.backend.config?.proxyUrl || '/api/webdav-proxy';
    const segments = new Map((media.manifest.segments || []).map((segment) => [segment.index, segment]));
    return {
      resolveSegment: async (index) => {
        const segment = segments.get(index);
        if (!segment) throw new Error(`WebDAV 分片 ${index} 不存在`);
        const key = `${this.id}::${media.id}::seg::${segment.index}`;
        const fileName = segment.remoteName || segmentFileName(key, segment);
        return {
          url: `${baseUrl}/${encodeURIComponent(directory)}/${encodeURIComponent(fileName)}`,
          headers,
          proxyUrl
        };
      }
    };
  }

  async buildStreamSpec(media, options = {}) {
    if (!media?.manifest || (media.encrypted && !options.allowEncrypted)) return null;
    const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
    const directory = await this.directoryFor(media.id, {
      fileName: media.fileName,
      directoryName: media.directoryName || '',
      remoteDirectory: media.manifest?.storageDirectory || '',
      mediaId: media.id
    });
    const headers = this.headers();
    const specs = [];
    let offset = 0;
    for (const segment of segments) {
      const key = `${this.id}::${media.id}::seg::${segment.index}`;
      const url = await this.fileUrl(key, {
        fileName: media.fileName,
        directoryName: media.directoryName || '',
        remoteDirectory: directory,
        mediaId: media.id,
        remoteName: segment.remoteName || null
      });
      const start = offset;
      const end = start + Number(segment.sizeBytes || 0);
      specs.push({
        start,
        end,
        url,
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
    if (!item?.rawUrl) return null;
    return {
      size: Number(item.sizeBytes) || 0,
      contentType: item.mime || 'application/octet-stream',
      segments: [{
        start: 0,
        end: Number(item.sizeBytes) || 0,
        url: item.rawUrl,
        headers: this.headers()
      }]
    };
  }

  parseHrefs(bytes) {
    const text = new TextDecoder().decode(bytes);
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    return [...doc.getElementsByTagNameNS('DAV:', 'href')]
      .map((node) => node.textContent?.trim())
      .filter(Boolean);
  }

  resolveHref(href) {
    try {
      return new URL(href, `${this.baseUrl}/`).toString();
    } catch {
      return null;
    }
  }
}
