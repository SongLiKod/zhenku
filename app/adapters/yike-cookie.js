import { isDesktop, nativeHttpRequest } from '../desktop.js';
import { dbAll, kvGet, kvSet } from '../db.js';
import { concatBytes, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';
import { md5Hex } from '../crypto/md5.js';
import { safeFileName, ensureFileExtension, kindFromMime, sleep } from '../utils.js';
import { buildCloudMedia, buildRawCloudMedia, isMediaFileName } from '../core/cloud-media.js';
import { validateManifest } from '../core/manifest.js';

/**
 * 一刻相册 Cookie 模式（非官方、实验性）。
 *
 * 参考公开社区实现（pybaiduphoto / AList）的网页端私有接口：
 * - 用户自行在一刻相册网页登录后复制 Cookie；
 * - 通过 photo.baidu.com 的私有接口获取 bdstoken；
 * - 上传走 precreate → superfile2 → create 三步；
 * - 桌面端由 Rust 原生网络层发送请求；Web / 手机浏览器通过同源 API 代理转发。
 *
 * 这不是官方 API。接口可能随时失效，使用前请自行评估账号与服务条款风险。
 */

const HOME_URL = 'https://photo.baidu.com/photo/web/home';
const API_BASE = 'https://photo.baidu.com';
const PCS_UPLOAD = 'https://c3.pcs.baidu.com/rest/2.0/pcs/superfile2';
const APP_ID = '16051585';
const MEDIA_INFO_KEY = '7FED2719FC7E4D5602FB1D9D11AFA01B';
const RAW_PAGE_CACHE_MS = 60 * 1000;
const rawPageCache = new Map();
const tokenCache = new Map();
const MANIFEST_CACHE_MS = 30 * 60 * 1000;
const manifestCache = new Map();

function rc4Base64(key, text) {
  const keyBytes = utf8(key);
  const state = Array.from({ length: 256 }, (_, index) => index);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + state[i] + keyBytes[i % keyBytes.length]) % 256;
    [state[i], state[j]] = [state[j], state[i]];
  }
  const input = utf8(text);
  const output = new Uint8Array(input.length);
  let i = 0;
  j = 0;
  for (let n = 0; n < input.length; n++) {
    i = (i + 1) % 256;
    j = (j + state[i]) % 256;
    [state[i], state[j]] = [state[j], state[i]];
    output[n] = input[n] ^ state[(state[i] + state[j]) % 256];
  }
  return toBase64(output);
}

function mediaInfoFor(size) {
  const now = new Date();
  const time = now.toISOString().replace(/\.\d{3}Z$/, '.000Z');
  return rc4Base64(MEDIA_INFO_KEY, `{"file":{"creation_time":"${time}","file_size":${size}}}`);
}

const MIME_EXTENSIONS = {
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac'
};

function extensionFor(key, blob) {
  if (String(key).endsWith('_poster')) return 'jpg';
  const mime = String(blob?.type || '').toLowerCase();
  return MIME_EXTENSIONS[mime] || 'mp4';
}

/** 一刻相册只接受常见扩展名；被拒绝时改用服务端更容易接受的扩展名重试。 */
function fallbackExtension(blob) {
  const mime = String(blob?.type || '').toLowerCase();
  if (mime.startsWith('image/')) return 'jpg';
  return 'mp4';
}

function isYikeExtensionError(error) {
  const message = String(error?.message || '');
  return /errno=(50100|-7)\b/.test(message) || /扩展名|媒体类型|文件类型/.test(message);
}

function isYikeMissingError(error) {
  const message = String(error?.message || error || '');
  return /(?:不存在|未找到|找不到|已删除|not\s*found|does\s*not\s*exist|missing|gone|HTTP\s*(?:404|410)\b|errno\s*=\s*(?:-9|-6|99)\b)/i.test(message);
}

function remoteName(key, extension = 'mp4') {
  const base = key.replace(/::/g, '_');
  // 一刻相册 precreate 只接受已知媒体扩展名；无扩展名或 .bin 会返回 errno -7。
  // 未加密素材尽量保留原始扩展名（如 GIF/MP4），加密分片回退为 .mp4。
  return base.endsWith('_poster') ? `${base}.jpg` : `${base}.${extension}`;
}

function remotePath(key, extension = 'mp4') {
  return `/${remoteName(key, extension)}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 远端文件名格式为 `<上传时后端ID>_<mediaId>_<角色>.<ext>`。
 * 重新添加后端会生成新的后端 ID，因此解析时必须忽略前缀，只按 mediaId + 角色匹配。
 */
function mediaFilePattern(mediaId, role = '') {
  const suffix = role ? `_${role.replace(/::/g, '_')}` : '';
  return new RegExp(
    `(?:^|[/_])${escapeRegExp(mediaId)}${escapeRegExp(suffix)}\\.`,
    'i'
  );
}

function keyParts(key) {
  const parts = String(key).split('::');
  return { mediaId: parts[1] || '', role: parts.slice(2).join('::') };
}

/** 判断远端文件路径是否对应某个媒体的指定角色。 */
function pathMatchesRole(path, mediaId, role) {
  if (!path || !mediaId) return false;
  const safe = escapeRegExp(mediaId);
  if (role === 'manifest') {
    return new RegExp(`_${safe}_manifest[^/]*\\.[a-z0-9]+$`, 'i').test(path);
  }
  if (role === 'poster') {
    return new RegExp(`_${safe}_poster\\.[a-z0-9]+$`, 'i').test(path);
  }
  const segmentMatch = /^seg::(\d+)$/.exec(role);
  if (segmentMatch) {
    return new RegExp(`_${safe}_seg_${segmentMatch[1]}\\.[a-z0-9]+$`, 'i').test(path);
  }
  return String(path).includes(`_${mediaId}_`);
}

/**
 * 映射项是否可信：
 * - 路径必须匹配当前 mediaId + 角色，防止旧版“任意相册兜底”把别的媒体写进来；
 * - 有预期大小时必须一致；
 * - 通过媒体相册验证过的去重文件（verified）允许路径属于另一条 mediaId。
 */
export function mappingEntryMatches(key, entry, expectedSize = null) {
  if (!entry?.fsid) return false;
  if (expectedSize != null && expectedSize > 0 && entry.size != null && Number(entry.size) !== Number(expectedSize)) {
    return false;
  }
  if (entry.verified) return true;
  const { mediaId, role } = keyParts(key);
  if (!mediaId) return false;
  return pathMatchesRole(String(entry.path || ''), mediaId, role);
}

function buildPendingCloudMedia(manifestFile, backendId) {
  const title = String(manifestFile.albumTitle || manifestFile.title || '云端媒体').trim();
  const coverPath = String(manifestFile.coverPath || manifestFile.path || '');
  const fileName = title || coverPath.split('/').pop() || '云端媒体';
  return {
    id: `pending_${manifestFile.fsid}`,
    backendId,
    backendType: 'yike',
    directoryName: title,
    fileName,
    kind: kindFromMime('', coverPath || fileName),
    mime: 'application/octet-stream',
    sizeBytes: Number(manifestFile.size) || 0,
    durationSec: 0,
    width: 0,
    height: 0,
    frameRate: null,
    bitRate: 0,
    mode: 'unknown',
    encrypted: false,
    manifest: null,
    status: 'uploaded',
    segmentCount: 0,
    createdAt: null,
    cloud: true,
    remote: true,
    raw: false,
    pending: true,
    thumbnailUrl: manifestFile.coverThumb || null,
    error: '索引读取失败（可能被限流）'
  };
}

async function mapLimit(list, limit, fn) {
  const results = new Array(list.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (index < list.length) {
      const current = index++;
      results[current] = await fn(list[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

function formEncode(data) {
  return new URLSearchParams(
    Object.entries(data).map(([key, value]) => [key, String(value)])
  ).toString();
}

function buildMultipart(fieldName, fileName, bytes, contentType) {
  const boundary = `----zhenku${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const head = utf8(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n` +
      `Content-Type: ${contentType || 'application/octet-stream'}\r\n\r\n`
  );
  const tail = utf8(`\r\n--${boundary}--\r\n`);
  return {
    body: concatBytes(head, bytes, tail),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

export class YikeCookieAdapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = 'yike';
    this.cookie = String(backend.config?.cookie || '').trim();
    this.bdstoken = String(backend.config?.bdstoken || tokenCache.get(backend.id) || '').trim();
    this.mapping = null;
    this.lastResolveError = null;
  }

  proxyUrl() {
    return String(this.backend.config?.proxyUrl || '').trim();
  }

  assertTransport() {
    if (!isDesktop() && !this.proxyUrl()) {
      throw new Error('一刻相册 Cookie 模式需要桌面端原生网络层，或配置一个同源 API 代理；浏览器不能直接设置 Cookie 请求头');
    }
  }

  headers(extra = {}) {
    return {
      cookie: this.cookie,
      referer: 'https://photo.baidu.com/photo/web/home',
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
      'x-requested-with': 'XMLHttpRequest',
      accept: 'application/json, text/plain, */*',
      ...extra
    };
  }

  async request(method, url, { headers = {}, body = null } = {}) {
    this.assertTransport();
    const bodyBase64 = body == null ? null : toBase64(body instanceof Uint8Array ? body : utf8(String(body)));
    const requestHeaders = this.headers(headers);

    let response;
    if (this.proxyUrl()) {
      const proxyResponse = await fetch(this.proxyUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, url, headers: requestHeaders, bodyBase64 })
      });
      if (!proxyResponse.ok) {
        throw new Error(`一刻相册代理请求失败：HTTP ${proxyResponse.status}`);
      }
      response = await proxyResponse.json();
    } else {
      response = await nativeHttpRequest({
        method,
        url,
        headers: requestHeaders,
        bodyBase64
      });
    }

    const binary = response.bodyBase64 ? atob(response.bodyBase64) : '';
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return {
      status: response.status,
      headers: response.headers || {},
      bytes,
      text: new TextDecoder().decode(bytes)
    };
  }

  async json(method, url, options) {
    const response = await this.request(method, url, options);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`一刻相册接口 HTTP ${response.status}`);
    }
    let data;
    try {
      data = JSON.parse(response.text);
    } catch {
      throw new Error('一刻相册接口返回的不是 JSON，Cookie 可能已失效或被风控');
    }
    if (data.errno !== undefined && data.errno !== 0) {
      const hint = data.errno === -7
        ? '（文件名/扩展名或媒体类型不受支持；一刻相册只接受常见图片/视频扩展名）'
        : '';
      throw new Error(`一刻相册接口错误：errno=${data.errno}${hint}${data.errmsg ? ` ${data.errmsg}` : ''}`);
    }
    return data;
  }

  async ensureToken() {
    if (this.bdstoken) return this.bdstoken;
    this.assertTransport();
    const response = await this.request('GET', HOME_URL);
    const match =
      response.text.match(/bdstoken["']?\s*[:=]\s*["']([^"']+)["']/i) ||
      response.text.match(/bdstoken=([^&"'\\s]+)/i);
    if (!match) {
      throw new Error('无法自动获取 bdstoken：请确认 Cookie 有效，或在后端配置里手动填写 bdstoken');
    }
    this.bdstoken = match[1];
    tokenCache.set(this.id, this.bdstoken);
    return this.bdstoken;
  }

  async auth() {
    this.assertTransport();
    if (!this.cookie) throw new Error('缺少一刻相册 Cookie');
    await this.ensureToken();
    return { ok: true };
  }

  url(path, params = {}) {
    const url = new URL(path.startsWith('http') ? path : `${API_BASE}${path}`);
    for (const [key, value] of Object.entries({ ...params, bdstoken: this.bdstoken })) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  async map() {
    if (this.mapping) return this.mapping;
    try {
      this.mapping = (await kvGet(`yike-map:${this.id}`, {})) || {};
    } catch {
      this.mapping = {};
    }
    return this.mapping;
  }

  async saveMap() {
    try {
      await kvSet(`yike-map:${this.id}`, this.mapping || {});
    } catch {
      /* 映射只是优化；写入失败不能影响已成功的云端上传 */
    }
  }

  async remember(key, info) {
    try {
      const mapping = await this.map();
      mapping[key] = info;
      await this.saveMap();
    } catch {
      /* ignore */
    }
  }

  async albumMap() {
    try {
      return (await kvGet(`yike-album:${this.id}`, {})) || {};
    } catch {
      return {};
    }
  }

  async saveAlbumMap(map) {
    try {
      await kvSet(`yike-album:${this.id}`, map || {});
    } catch {
      /* ignore */
    }
  }

  /** 每个媒体创建一个相册，作为“一个完整文件的目录”。 */
  async albumFor(mediaId, meta = null) {
    const map = await this.albumMap();
    if (map[mediaId]?.albumId) return map[mediaId];
    const title = safeFileName(meta?.directoryName || meta?.fileName || `zhenku_${mediaId}`).slice(0, 80);
    const tid = String(Math.floor(100000000000000000 + Math.random() * 800000000000000000));
    const data = await this.json('GET', this.url('/youai/album/v1/create', {
      clienttype: 70,
      title,
      source: 0,
      tid
    }));
    const info = data.info || data;
    const albumId = info.album_id ?? info.albumId;
    if (!albumId) throw new Error('一刻相册创建媒体相册失败：未返回 album_id');
    const album = { albumId, tid: info.tid || tid, title };
    map[mediaId] = album;
    await this.saveAlbumMap(map);
    return album;
  }

  async appendToAlbum(album, fsid) {
    if (!album?.albumId || !fsid) return;
    await this.json('GET', this.url('/youai/album/v1/addfile', {
      clienttype: 70,
      album_id: album.albumId,
      tid: album.tid,
      list: JSON.stringify([{ fsid }])
    }));
  }

  async listAlbums() {
    const albums = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const params = { clienttype: 70, limit: 100 };
      if (cursor) params.cursor = cursor;
      const data = await this.json('GET', this.url('/youai/album/v1/list', params));
      albums.push(...(data.list || []));
      if (data.has_more !== 1 || !data.cursor) break;
      cursor = data.cursor;
    }
    return albums;
  }

  async listAlbumFiles(albumId) {
    const files = [];
    let cursor = '';
    for (let page = 0; page < 20; page++) {
      const data = await this.json('POST', this.url('/youai/album/v1/listfile', { clienttype: 70 }), {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formEncode({ cursor, album_id: albumId, clienttype: 70 })
      });
      files.push(...(data.list || []));
      if (data.has_more !== 1 || !data.cursor) break;
      cursor = data.cursor;
    }
    return files;
  }

  /**
   * 老数据兼容：上传时相同内容会被一刻相册去重，分片文件名可能属于另一条 mediaId，
   * 无法从全局文件列表按 mediaId 找到。这里通过该媒体的相册找回分片 / 封面 fsid。
   */
  async resolveManifestFromAlbum(manifest, manifestFsid = null, albums = null) {
    const mediaId = manifest?.mediaId;
    if (!mediaId) return 0;
    const title = safeFileName(
      manifest.storageDirectory || manifest.source?.fileName || `zhenku_${mediaId}`
    ).slice(0, 80);
    const albumList = albums || await this.listAlbums();
    const albumMap = await this.albumMap();
    const known = albumMap[mediaId] || null;
    const knownAlbumId = manifest.remoteAlbum?.id || known?.albumId || null;
    let candidates = [];
    if (knownAlbumId) {
      candidates = albumList.filter((entry) => String(entry.album_id ?? entry.albumId) === String(knownAlbumId));
    }
    if (!candidates.length) {
      candidates = albumList.filter((entry) => String(entry.title || '') === title);
    }
    if (!candidates.length) {
      candidates = albumList.filter((entry) => {
        const albumTitle = String(entry.title || '');
        return albumTitle && (albumTitle.includes(title) || title.includes(albumTitle));
      });
    }
    const mapping = await this.map();
    const remoteIndexByFsid = new Map();
    const remoteIndexByPath = new Map();
    for (const segment of manifest.segments || []) {
      const remote = segment.remote;
      if (remote?.fsid) remoteIndexByFsid.set(String(remote.fsid), Number(segment.index));
      if (remote?.path) remoteIndexByPath.set(String(remote.path), Number(segment.index));
    }
    for (const album of candidates.slice(0, 6)) {
      const albumId = String(album.album_id ?? album.albumId);
      let files = [];
      try {
        files = await this.listAlbumFiles(albumId);
      } catch {
        continue;
      }
      if (!files.length) continue;
      let verified = Boolean(knownAlbumId && String(knownAlbumId) === albumId);
      if (!verified && manifestFsid) {
        verified = files.some((file) => Number(file.fsid ?? file.fs_id) === Number(manifestFsid));
      }
      if (!verified) {
        const manifestEntry = files.find((file) => /_manifest[^/]*\.[a-z0-9]+$/i.test(String(file.path || '')));
        if (manifestEntry?.fsid) {
          try {
            let parsed = null;
            if (manifestEntry.dlink) {
              try {
                const response = await this.request('GET', manifestEntry.dlink);
                if (response.status === 200) parsed = JSON.parse(response.text);
              } catch {
                parsed = null;
              }
            }
            if (!parsed) {
              const blob = await this.downloadByFsid(manifestEntry.fsid);
              parsed = JSON.parse(await blob.text());
            }
            verified = String(parsed.mediaId) === String(mediaId);
          } catch {
            verified = false;
          }
        }
      }
      if (!verified) continue;

      const byIndex = new Map();
      let poster = null;
      let manifestEntry = null;
      for (const file of files) {
        const path = String(file.path || '');
        const fsid = file.fsid ?? file.fs_id;
        if (!fsid) continue;
        const dlink = file.dlink || null;
        const mappedIndex = remoteIndexByFsid.has(String(fsid))
          ? remoteIndexByFsid.get(String(fsid))
          : remoteIndexByPath.get(path);
        const segmentMatch = /_seg_(\d+)\.[a-z0-9]+$/i.exec(path);
        if (mappedIndex !== undefined && Number.isFinite(mappedIndex)) {
          byIndex.set(mappedIndex, { fsid, path, size: file.size, md5: file.md5, dlink });
        } else if (segmentMatch) {
          byIndex.set(Number(segmentMatch[1]), { fsid, path, size: file.size, md5: file.md5, dlink });
        } else if (/_poster\.[a-z0-9]+$/i.test(path)) {
          poster = { fsid, path, size: file.size, dlink };
        } else if (/_manifest[^/]*\.[a-z0-9]+$/i.test(path)) {
          manifestEntry = { fsid, path, size: file.size, dlink };
        }
      }
      let attached = 0;
      for (const segment of manifest.segments || []) {
        const entry = byIndex.get(Number(segment.index));
        if (!entry) continue;
        segment.remote = { fsid: entry.fsid, path: entry.path, size: entry.size, dlink: entry.dlink };
        segment.fsid = entry.fsid;
        mapping[`${this.id}::${mediaId}::seg::${segment.index}`] = {
          fsid: entry.fsid,
          path: entry.path,
          size: entry.size,
          md5: entry.md5,
          dlink: entry.dlink,
          albumId,
          verified: true
        };
        attached++;
      }
      if (poster) {
        if (manifest.poster) manifest.poster.remote = { fsid: poster.fsid, path: poster.path, dlink: poster.dlink };
        mapping[`${this.id}::${mediaId}::poster`] = {
          fsid: poster.fsid,
          path: poster.path,
          size: poster.size,
          dlink: poster.dlink,
          albumId,
          verified: true
        };
      }
      if (manifestEntry) {
        manifest._manifestFsid = manifestEntry.fsid;
        mapping[`${this.id}::${mediaId}::manifest`] = {
          fsid: manifestEntry.fsid,
          path: manifestEntry.path,
          size: manifestEntry.size,
          dlink: manifestEntry.dlink,
          albumId,
          verified: true
        };
      }
      manifest.remoteAlbum = { id: albumId, title: album.title };
      await this.saveMap();
      console.warn('[zhenku] 已从相册补全云端索引', { mediaId, attached, album: album.title });
      return attached;
    }
    console.warn('[zhenku] 相册补全未命中', {
      mediaId,
      title,
      albums: albumList.length,
      candidates: candidates.length
    });
    return 0;
  }

  /**
   * 单文件兜底：给定 key 和后端元信息，从该媒体的相册里找回文件。
   * 会一次性补全整条媒体的分片 / 封面 / 索引映射，避免逐片重复请求。
   */
  async resolveKeyFromAlbum(key, meta = null) {
    const { mediaId, role } = keyParts(key);
    if (!mediaId) return null;
    const expectedSize = meta?.expectedSize != null ? Number(meta.expectedSize) : null;
    const title = safeFileName(
      meta?.remoteAlbumTitle || meta?.remoteDirectory || meta?.directoryName || meta?.fileName || ''
    ).slice(0, 80);
    const manifestFsid = meta?.manifestFsid ? Number(meta.manifestFsid) : null;
    let albums = [];
    try {
      albums = await this.listAlbums();
    } catch (error) {
      this.lastResolveError = `读取相册列表失败：${error.message}`;
      return null;
    }

    const albumMap = await this.albumMap();
    const known = albumMap[mediaId] || null;
    const knownAlbumId = meta?.remoteAlbumId || known?.albumId || null;
    let candidates = [];
    // 上传时/云端索引记录过该媒体的相册 ID，优先使用；这是最可靠的归属关系。
    if (knownAlbumId) {
      candidates = albums.filter((entry) => String(entry.album_id ?? entry.albumId) === String(knownAlbumId));
    }
    // 再按标题匹配（旧数据可能没有 albumMap）。
    if (!candidates.length && title) {
      candidates = albums.filter((entry) => {
        const albumTitle = String(entry.title || '');
        return albumTitle && (albumTitle === title || albumTitle.includes(title) || title.includes(albumTitle));
      });
    }
    // 最后按 manifest fsid 在有限数量的相册里查找，绝不把“所有相册”当作候选。
    if (!candidates.length && manifestFsid) {
      for (const album of albums.slice(0, 30)) {
        try {
          const files = await this.listAlbumFiles(album.album_id ?? album.albumId);
          if (files.some((file) => Number(file.fsid ?? file.fs_id) === manifestFsid)) {
            candidates = [album];
            break;
          }
        } catch {
          /* 继续查找 */
        }
      }
    }
    if (!candidates.length) {
      this.lastResolveError = '未找到该媒体的相册';
      return null;
    }

    const mapping = await this.map();
    for (const album of candidates.slice(0, 8)) {
      const albumId = String(album.album_id ?? album.albumId);
      let files = [];
      try {
        files = await this.listAlbumFiles(albumId);
      } catch {
        continue;
      }
      if (!files.length) continue;

      let verified = Boolean(knownAlbumId && String(knownAlbumId) === albumId);
      if (!verified && manifestFsid) {
        verified = files.some((file) => Number(file.fsid ?? file.fs_id) === manifestFsid);
      }
      let parsedManifest = null;
      const manifestEntry = files.find((file) => /_manifest[^/]*\.[a-z0-9]+$/i.test(String(file.path || '')));
      const loadManifest = async () => {
        if (parsedManifest || !manifestEntry?.fsid) return parsedManifest;
        try {
          if (manifestEntry.dlink) {
            try {
              const response = await this.request('GET', manifestEntry.dlink);
              if (response.status === 200) parsedManifest = JSON.parse(response.text);
            } catch {
              parsedManifest = null;
            }
          }
          if (!parsedManifest) {
            const blob = await this.downloadByFsid(manifestEntry.fsid);
            parsedManifest = JSON.parse(await blob.text());
          }
        } catch {
          parsedManifest = null;
        }
        return parsedManifest;
      };
      if (!verified) {
        // 标题可能重复；下载相册里的索引文件，确认它确实属于当前 mediaId。
        const manifest = await loadManifest();
        if (manifest) verified = String(manifest.mediaId) === String(mediaId);
      }
      if (!verified) continue;
      // 新版随机分片名不含 mediaId / seg_N，只能通过索引里记录的 remote.fsid / remote.path 对应分片序号。
      if (!parsedManifest) await loadManifest();
      const remoteIndexByFsid = new Map();
      const remoteIndexByPath = new Map();
      for (const segment of parsedManifest?.segments || []) {
        const remote = segment.remote;
        if (remote?.fsid) remoteIndexByFsid.set(String(remote.fsid), Number(segment.index));
        if (remote?.path) remoteIndexByPath.set(String(remote.path), Number(segment.index));
      }

      for (const file of files) {
        const path = String(file.path || '');
        const fsid = file.fsid ?? file.fs_id;
        if (!fsid) continue;
        const entry = {
          fsid,
          path,
          size: file.size,
          md5: file.md5,
          mtime: file.mtime,
          dlink: file.dlink || null,
          albumId,
          verified: true
        };
        const mappedIndex = remoteIndexByFsid.has(String(fsid))
          ? remoteIndexByFsid.get(String(fsid))
          : remoteIndexByPath.get(path);
        const segmentMatch = /_seg_(\d+)\.[a-z0-9]+$/i.exec(path);
        if (mappedIndex !== undefined && Number.isFinite(mappedIndex)) {
          mapping[`${this.id}::${mediaId}::seg::${mappedIndex}`] = entry;
        } else if (segmentMatch) {
          mapping[`${this.id}::${mediaId}::seg::${Number(segmentMatch[1])}`] = entry;
        } else if (/_poster\.[a-z0-9]+$/i.test(path)) {
          mapping[`${this.id}::${mediaId}::poster`] = entry;
        } else if (/_manifest[^/]*\.[a-z0-9]+$/i.test(path)) {
          mapping[`${this.id}::${mediaId}::manifest`] = entry;
        }
      }
      for (const segment of parsedManifest?.segments || []) {
        const key = `${this.id}::${mediaId}::seg::${segment.index}`;
        if (mapping[key]?.fsid || !segment.remote?.fsid) continue;
        mapping[key] = {
          fsid: segment.remote.fsid,
          path: segment.remote.path || null,
          size: segment.remote.size ?? Number(segment.sizeBytes) ?? null,
          dlink: segment.remote.dlink || null,
          albumId,
          verified: true
        };
      }
      await this.saveMap();
      const resolved = mapping[key];
      if (resolved?.fsid && mappingEntryMatches(key, resolved, expectedSize)) {
        this.lastResolveError = null;
        console.warn('[zhenku] 已从相册补全媒体文件', { mediaId, role, album: album.title });
        return resolved;
      }
    }
    this.lastResolveError = '相册内未找到对应文件';
    console.warn('[zhenku] 相册补全未命中', {
      mediaId,
      role,
      title,
      albums: albums.length,
      candidates: candidates.length
    });
    return null;
  }

  async listPages(maxPages = 200) {
    await this.ensureToken();
    const items = [];
    let cursor = '';
    for (let page = 0; page < maxPages; page++) {
      const data = await this.json('GET', this.url('/youai/file/v1/list', {
        cursor,
        need_filter_hidden: 0,
        clienttype: 70
      }));
      items.push(...(data.list || []).map((item) => ({
        ...item,
        fsid: item.fsid ?? item.fs_id
      })));
      if (data.has_more !== 1 || !data.cursor) break;
      cursor = data.cursor;
    }
    return items;
  }

  async findItem(key, meta = null) {
    const expectedSize = meta?.expectedSize != null ? Number(meta.expectedSize) : null;
    // 云端 manifest 已记录分片 fsid / path（新随机分片名或旧 _seg_N 均适用）。
    if (meta?.remote?.fsid) {
      return {
        ...meta.remote,
        size: meta.remote.size ?? expectedSize ?? null,
        verified: true
      };
    }
    if (meta?.fsid) {
      return {
        fsid: meta.fsid,
        path: meta.remote?.path || null,
        size: expectedSize,
        dlink: meta.remote?.dlink || null,
        verified: true
      };
    }
    const mapping = await this.map();
    if (mapping[key]?.fsid) {
      if (mappingEntryMatches(key, mapping[key], expectedSize)) return mapping[key];
      // 旧版本可能把别的媒体的分片写进了当前 key，先丢弃再重新解析。
      delete mapping[key];
      await this.saveMap();
    }
    // 优先走相册：换设备 / 去重上传时全局文件列表通常找不到分片，直接扫相册更快。
    const albumItem = await this.resolveKeyFromAlbum(key, meta);
    if (albumItem?.fsid) {
      if (mappingEntryMatches(key, albumItem, expectedSize)) return albumItem;
      delete mapping[key];
      await this.saveMap();
    }

    const { mediaId, role: keyRole } = keyParts(key);

    // 本机去重：同一份明文内容可能以另一条本地媒体记录上传过。
    // 先用本地 manifest 的 SHA-256 + 大小找到同内容分片，再复用其已验证的远端映射，无需下载。
    if (keyRole.startsWith('seg::') && !meta?.encrypted && expectedSize > 0 && meta?.sha256) {
      try {
        const localMedia = await dbAll('media');
        for (const other of localMedia) {
          if (other.id === mediaId || !other.manifest?.segments) continue;
          const otherSegment = other.manifest.segments.find((entry) =>
            entry.sha256 === meta.sha256 && Number(entry.sizeBytes) === Number(expectedSize)
          );
          if (!otherSegment) continue;
          const otherKey = `${this.id}::${other.id}::seg::${otherSegment.index}`;
          const otherEntry = mapping[otherKey];
          if (!otherEntry?.fsid || !mappingEntryMatches(otherKey, otherEntry, expectedSize)) continue;
          mapping[key] = { ...otherEntry, verified: true, dedupFrom: otherKey };
          await this.saveMap();
          console.warn('[zhenku] 已按本机内容哈希复用去重分片', { key, from: otherKey });
          return mapping[key];
        }
      } catch {
        /* 本地去重失败时继续远端查找 */
      }
    }

    // 去重兜底：同一份内容可能以另一条 mediaId 的远端文件存在。
    // 仅对较小、且已知 SHA-256 的明文分片尝试，避免为大文件下载多个候选。
    if (keyRole.startsWith('seg::') && !meta?.encrypted && expectedSize > 0 && expectedSize <= 16 * 1024 * 1024 && meta?.sha256) {
      const candidates = Object.entries(mapping)
        .filter(([candidateKey, entry]) =>
          candidateKey !== key
          && entry?.fsid
          && entry.path
          && /_seg_\d+\.[a-z0-9]+$/i.test(String(entry.path))
          && Number(entry.size) === Number(expectedSize)
        )
        .slice(0, 6);
      for (const [candidateKey, candidate] of candidates) {
        try {
          const blob = await this.downloadByFsid(candidate.fsid);
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (bytes.length !== expectedSize) continue;
          const digest = toBase64(await sha256Bytes(bytes));
          if (digest !== meta.sha256) continue;
          mapping[key] = { ...candidate, verified: true, dedupFrom: candidateKey };
          await this.saveMap();
          console.warn('[zhenku] 已按内容哈希匹配到去重分片', { key, from: candidateKey });
          return mapping[key];
        } catch {
          /* 候选不可读时继续尝试下一个 */
        }
      }
    }
    const candidates = new Set([
      remotePath(key),
      ...['mp4', 'gif', 'jpg', 'jpeg', 'png', 'webp', 'mov', 'm4a', 'mp3', 'aac'].map((ext) => remotePath(key, ext))
    ]);
    // key = <backendId>::<mediaId>::<role>；后端 ID 重新生成后，回退为按 mediaId + 角色匹配。
    if (meta?.skipList) return null;
    const pattern = mediaId ? mediaFilePattern(mediaId, keyRole) : null;
    const items = await this.listPages(20);
    const matches = items.filter(
      (item) => candidates.has(item.path) || (pattern && pattern.test(String(item.path || '')))
    );
    const found = expectedSize > 0
      ? matches.find((item) => item.size == null || Number(item.size) === expectedSize) || null
      : matches[0];
    if (!found) return null;
    if (expectedSize > 0 && found.size != null && Number(found.size) !== expectedSize) return null;
    mapping[key] = {
      fsid: found.fsid,
      path: found.path,
      size: found.size,
      md5: found.md5,
      mtime: found.mtime,
      dlink: found.dlink || null
    };
    await this.saveMap();
    return mapping[key];
  }

  async testConnection() {
    await this.auth();
    const data = await this.json('GET', this.url('/youai/file/v1/list', {
      cursor: '',
      need_filter_hidden: 0,
      clienttype: 70
    }));
    return {
      ok: true,
      message: `Cookie 有效，已读取 ${data.list?.length || 0} 个云端项目`
    };
  }

  async mkdir() {
    return true;
  }

  async upload(key, blob, meta = null) {
    await this.auth();
    const mediaId = String(key).split('::')[1] || 'media';
    const album = await this.albumFor(mediaId, meta);
    let bytes = new Uint8Array(await blob.arrayBuffer());
    // 把分片 / 封面的真实 fsid 写进索引，换设备或重新添加后端后也能直接解析。
    if (String(key).endsWith('::manifest')) {
      try {
        const manifest = JSON.parse(new TextDecoder().decode(bytes));
        const mapping = await this.map();
        for (const segment of manifest.segments || []) {
          const entry = mapping[`${this.id}::${mediaId}::seg::${segment.index}`];
          if (entry?.fsid) segment.remote = { fsid: entry.fsid, path: entry.path || null };
        }
        const posterEntry = mapping[`${this.id}::${mediaId}::poster`];
        if (posterEntry?.fsid && manifest.poster) {
          manifest.poster.remote = { fsid: posterEntry.fsid, path: posterEntry.path || null };
        }
        if (album?.albumId) manifest.remoteAlbum = { id: String(album.albumId), title: album.title };
        bytes = new TextEncoder().encode(JSON.stringify(manifest));
      } catch {
        /* 写入失败时保留原始索引 */
      }
    }
    const md5 = md5Hex(bytes);
    const size = bytes.length;
    const mediaInfo = mediaInfoFor(size);
    const now = Math.floor(Date.now() / 1000);
    const preferred = extensionFor(key, blob);
    const fallback = preferred === 'mp4' ? null : fallbackExtension(blob);
    const attempts = fallback && fallback !== preferred ? [preferred, fallback] : [preferred];
    let lastError = null;
    for (const extension of attempts) {
      try {
        return await this.uploadWithExtension(key, bytes, blob, {
          album,
          md5,
          size,
          mediaInfo,
          now,
          extension,
          segmentRemoteName: meta?.remoteName || null
        });
      } catch (error) {
        lastError = error;
        const isLast = extension === attempts[attempts.length - 1];
        if (isLast || !isYikeExtensionError(error)) throw error;
        console.warn('[zhenku] 一刻相册不接受该扩展名，改用回退扩展名重试', {
          fileName: meta?.fileName || key,
          from: extension,
          to: attempts[attempts.length - 1],
          error: error.message
        });
      }
    }
    throw lastError;
  }

  async uploadWithExtension(key, bytes, blob, { album, md5, size, mediaInfo, now, extension, segmentRemoteName = null }) {
    const randomBase = String(segmentRemoteName || '')
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-z0-9_-]+/gi, '')
      .slice(0, 64);
    const uploadName = randomBase ? `${randomBase}.${extension}` : remoteName(key, extension);
    const path = `/${uploadName}`;
    const precreate = await this.json(
      'POST',
      this.url('/youai/file/v1/precreate', { clienttype: 70 }),
      {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formEncode({
          autoinit: 1,
          block_list: JSON.stringify([md5]),
          isdir: 0,
          rtype: 1,
          ctype: 11,
          path,
          size,
          'slice-md5': md5,
          'content-md5': md5,
          local_ctime: now,
          local_mtime: now,
          media_info: mediaInfo
        })
      }
    );

    if (precreate.return_type === 3) {
      const info = precreate.data || {};
      const existingFsid = info.fsid ?? info.fs_id;
      await this.remember(key, {
        fsid: existingFsid,
        path: info.path || path,
        size: info.size ?? size,
        md5: info.md5 || md5,
        mtime: info.mtime,
        albumId: album?.albumId || null,
        verified: true
      });
      await this.appendToAlbum(album, existingFsid);
      return { key, size };
    }
    if (!precreate.uploadid) throw new Error('一刻相册 precreate 未返回 uploadid');

    const multipart = buildMultipart(uploadName, uploadName, bytes, blob.type);
    const upload = await this.json(
      'POST',
      this.url(PCS_UPLOAD, {
        method: 'upload',
        app_id: APP_ID,
        channel: 'chunlei',
        clienttype: 70,
        web: 1,
        path,
        uploadid: precreate.uploadid,
        partseq: 0
      }),
      {
        headers: { 'content-type': multipart.contentType },
        body: multipart.body
      }
    );
    if (upload.error_code !== undefined && upload.error_code !== 0) {
      throw new Error(`一刻相册分片上传失败：${upload.error_msg || upload.error_code}`);
    }

    const created = await this.json(
      'POST',
      this.url('/youai/file/v1/create', { clienttype: 70 }),
      {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formEncode({
          path,
          size,
          uploadid: precreate.uploadid,
          block_list: JSON.stringify([md5]),
          isdir: 0,
          rtype: 1,
          'content-md5': md5,
          ctype: 11,
          media_info: mediaInfo
        })
      }
    );

    const info = created.data || {};
    let fsid = info.fsid ?? info.fs_id;
    if (!fsid) {
      const found = (await this.listPages()).find((item) => item.path === path);
      fsid = found?.fsid;
    }
    await this.remember(key, {
      fsid,
      path: info.path || path,
      size: info.size ?? size,
      md5: info.md5 || md5,
      mtime: info.mtime,
      albumId: album?.albumId || null,
      verified: true
    });
    await this.appendToAlbum(album, fsid);
    return { key, size };
  }

  async stat(key, meta = null) {
    // 新分片上传前：本地映射不存在时不可能已在远端，直接返回 null，
    // 避免每个分片都去枚举相册 / 全局文件列表造成大量接口请求和限流。
    if (meta?.role === 'segment' && meta?.remoteName) {
      const mapping = await this.map();
      if (!mapping[key]?.fsid) return null;
    }
    const item = await this.findItem(key, meta);
    return item
      ? { key, size: Number(item.size) || 0, createdAt: item.mtime ? new Date(item.mtime * 1000).toISOString() : null }
      : null;
  }

  async download(key, meta = null) {
    const item = await this.findItem(key, meta);
    if (!item?.fsid) {
      const hint = this.lastResolveError ? `（${this.lastResolveError}）` : '';
      throw new Error(`一刻相册文件不存在：${key}${hint}`);
    }
    // 相册 dlink 不受 /youai/file/v2/download 的 50005 限流影响，优先使用。
    if (item.dlink) {
      try {
        const response = await this.request('GET', item.dlink);
        if (response.status === 200) {
          return new Blob([response.bytes], { type: 'application/octet-stream' });
        }
      } catch {
        /* 回退到 fsid 下载接口 */
      }
    }
    const data = await this.json('GET', this.url('/youai/file/v2/download', {
      clienttype: 70,
      fsid: item.fsid
    }));
    if (!data.dlink) throw new Error('一刻相册下载接口未返回 dlink');
    const response = await this.request('GET', data.dlink);
    if (response.status !== 200) throw new Error(`一刻相册下载失败：HTTP ${response.status}`);
    return new Blob([response.bytes], { type: 'application/octet-stream' });
  }

  async downloadByFsid(fsid) {
    const data = await this.json('GET', this.url('/youai/file/v2/download', {
      clienttype: 70,
      fsid
    }));
    if (!data.dlink) throw new Error('一刻相册下载接口未返回 dlink');
    const response = await this.request('GET', data.dlink);
    if (response.status !== 200) throw new Error(`一刻相册下载失败：HTTP ${response.status}`);
    return new Blob([response.bytes], { type: 'application/octet-stream' });
  }

  async manifestCacheMap() {
    if (this._manifestKv) return this._manifestKv;
    try {
      this._manifestKv = (await kvGet(`yike-manifest-cache:${this.id}`, {})) || {};
    } catch {
      this._manifestKv = {};
    }
    return this._manifestKv;
  }

  /** 读取索引，带限流退避和跨设备本地缓存；失败时返回旧缓存（如果存在）。 */
  async fetchManifest(fsid, dlink = null) {
    const cacheKey = `${this.id}:${fsid}`;
    const memory = manifestCache.get(cacheKey);
    if (memory?.manifest && Date.now() - memory.time < MANIFEST_CACHE_MS) return memory.manifest;

    const kv = await this.manifestCacheMap();
    const stored = kv[String(fsid)];
    if (stored?.manifest && Date.now() - Number(stored.time || 0) < MANIFEST_CACHE_MS) {
      manifestCache.set(cacheKey, { time: Number(stored.time) || Date.now(), manifest: stored.manifest });
      return stored.manifest;
    }

    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        let text = null;
        // 相册 dlink 不受文件下载接口的 50005 限流影响，优先使用。
        if (dlink) {
          try {
            const response = await this.request('GET', dlink);
            if (response.status === 200) text = response.text;
          } catch {
            text = null;
          }
        }
        let manifest = null;
        if (text) {
          try {
            manifest = JSON.parse(text);
          } catch {
            manifest = null;
          }
        }
        if (!manifest) {
          const blob = await this.downloadByFsid(fsid);
          manifest = JSON.parse(await blob.text());
        }

        const entry = { time: Date.now(), manifest };
        manifestCache.set(cacheKey, entry);
        kv[String(fsid)] = entry;
        const keys = Object.keys(kv);
        if (keys.length > 100) {
          keys.sort((left, right) => Number(kv[left]?.time || 0) - Number(kv[right]?.time || 0));
          for (const key of keys.slice(0, keys.length - 100)) delete kv[key];
        }
        kvSet(`yike-manifest-cache:${this.id}`, kv).catch(() => {});
        return manifest;
      } catch (error) {
        lastError = error;
        const message = String(error?.message || '');
        const retryable = /errno=50005|操作过于频繁|Too many requests|timeout|network|fetch/i.test(message);
        if (!retryable || attempt === 3) break;
        await sleep(900 * 2 ** attempt);
      }
    }
    if (stored?.manifest) return stored.manifest;
    if (memory?.manifest) return memory.manifest;
    throw lastError || new Error('读取云端索引失败');
  }

  async listRemoteMedia(options = {}) {
    const appOnly = Boolean(options.appOnly);
    let authError = null;
    try {
      await this.auth();
    } catch (error) {
      authError = error;
      this.lastListWarning = error.message;
    }
    let allItems = [];
    let listError = null;
    if (!appOnly) {
      try {
        allItems = await this.listPages(20);
      } catch (error) {
        listError = error;
        this.lastListWarning = error.message;
      }
    }
    const items = [];
    const mapping = await this.map();
    const localIds = new Set();

    // 本机已上传的媒体优先直接使用本地 manifest：
    // 一刻相册的文件列表很长，软件上传的 manifest 不一定在前 20 页；这样也能避开限流。
    try {
      const localMedia = await dbAll('media');
      for (const media of localMedia) {
        if (media.status !== 'uploaded' || !media.manifest) continue;
        const ids = Array.isArray(media.backendIds) && media.backendIds.length
          ? media.backendIds
          : (media.backendId ? [media.backendId] : []);
        if (!ids.includes(this.id)) continue;
        localIds.add(media.id);
        items.push(buildCloudMedia(media.manifest, {
          backendId: this.id,
          backendType: 'yike',
          directoryName: media.directoryName || media.manifest.storageDirectory || media.fileName,
          createdAt: media.createdAt
        }));
      }
    } catch {
      /* 本地索引读取失败时仍尝试远端扫描 */
    }

    // 一刻相册的文件列表可能很长，软件上传的 manifest 不一定在前 20 页。
    // 把本机映射里已知的 manifest 直接并入候选列表，保证自己上传的媒体稳定出现。
    const seenFiles = new Set(allItems.map((item) => `${item.fsid}|${item.path}`));
    for (const [key, entry] of Object.entries(mapping)) {
      if (!key.endsWith('::manifest') || !entry?.fsid) continue;
      const path = String(entry.path || '');
      if (!/_manifest[^/]*\.(mp4|json)$/i.test(path)) continue;
      if ([...localIds].some((id) => path.includes(`_${id}_manifest`))) continue;
      const signature = `${entry.fsid}|${path}`;
      if (seenFiles.has(signature)) continue;
      seenFiles.add(signature);
      allItems.push({
        fsid: entry.fsid,
        path,
        size: entry.size,
        mtime: entry.mtime
      });
    }

    // 相册列表通常只有几十项，远小于全局文件数量；用相册封面/索引发现软件上传的媒体。
    // 这样 Web / Android 即使没有本机记录、全局文件列表又分页很深，也能加载出来。
    let albumsPromise = null;
    const getAlbums = () => (albumsPromise ||= this.listAlbums());
    let albums = [];
    try {
      albums = await getAlbums();
    } catch (error) {
      this.lastListWarning = error.message;
    }
    const manifestFiles = [];
    const seenManifests = new Set();
    const pushManifest = (fsid, path, size, album = null, coverThumb = null, dlink = null) => {
      const value = String(path || '');
      if (!fsid || !/_manifest[^/]*\.(mp4|json)$/i.test(value)) return;
      if ([...localIds].some((id) => value.includes(`_${id}_manifest`))) return;
      const signature = `${fsid}|${value}`;
      if (seenManifests.has(signature)) return;
      seenManifests.add(signature);
      manifestFiles.push({
        fsid,
        path: value,
        size,
        albumId: album ? String(album.album_id ?? album.albumId) : null,
        albumTitle: album?.title || null,
        coverPath: value,
        coverThumb,
        dlink
      });
    };

    for (const album of albums.slice(0, 100)) {
      const cover = album.cover_info || {};
      const coverPath = String(cover.path || '');
      if (/_manifest[^/]*\.(mp4|json)$/i.test(coverPath)) {
        pushManifest(cover.fsid, coverPath, cover.size, album, cover.thumburl?.[0] || cover.thumburl || null, cover.dlink || null);
        continue;
      }
      // 只对看起来是本应用相册（封面是分片/封面图）的相册读取文件列表，跳过普通用户相册。
      const appFileCover = /_seg_\d+\.[a-z0-9]+$|_poster\.[a-z0-9]+$|(?:^|\/)[0-9a-f]{16}\.[a-z0-9]+$/i.test(coverPath);
      if (!appFileCover) continue;
      if (!Number(album.file_cnt)) continue;
      try {
        const files = await this.listAlbumFiles(album.album_id ?? album.albumId);
        const manifestFile = files.find((file) => /_manifest[^/]*\.(mp4|json)$/i.test(String(file.path || '')));
        if (manifestFile) {
          pushManifest(
            manifestFile.fsid ?? manifestFile.fs_id,
            manifestFile.path,
            manifestFile.size,
            album,
            manifestFile.thumburl?.[0] || manifestFile.thumburl || null,
            manifestFile.dlink || null
          );
        }
      } catch {
        /* 单个相册失败不影响其它媒体 */
      }
    }

    // 已知映射 + 全局文件列表里发现的 manifest 作为补充。
    for (const item of allItems) {
      pushManifest(item.fsid, item.path, item.size);
    }
    for (const [key, entry] of Object.entries(mapping)) {
      if (!key.endsWith('::manifest') || !entry?.fsid) continue;
      pushManifest(entry.fsid, entry.path, entry.size);
    }

    // 并发下载索引，避免 Web / 移动端逐个等待导致云端库几十秒才出来。
    // 一刻相册限流较严格，这里降低并发并在 fetchManifest 内退避重试。
    const built = await mapLimit(manifestFiles.slice(0, 150), appOnly ? 2 : 3, async (manifestFile) => {
      let manifest;
      try {
        manifest = await this.fetchManifest(manifestFile.fsid, manifestFile.dlink);
      } catch {
        // 索引暂时读不到（常见于 errno=50005 限流）：先展示一条“索引待读取”的占位卡片，
        // 用户刷新/限流解除后即可加载出真实媒体，而不是跨设备完全看不到。
        return buildPendingCloudMedia(manifestFile, this.id);
      }
      try {
        validateManifest(manifest);
        const mediaId = manifest.mediaId;
        const directoryName = manifest.storageDirectory || manifest.source?.fileName || '';

        // 远端文件名嵌入的是“上传时后端 ID”。重新添加后端会换 ID，
        // 所以这里只按 mediaId + 角色（seg/poster/manifest）匹配，不依赖当前后端 ID。
        const marker = `_${mediaId}_`;
        for (const file of allItems) {
          const path = String(file.path || '');
          if (!path.includes(marker)) continue;
          const segmentMatch = /_seg_(\d+)\./i.exec(path);
          if (segmentMatch) {
            const segmentIndex = Number(segmentMatch[1]);
            const segment = (manifest.segments || []).find((entry) => Number(entry.index) === segmentIndex);
            if (segment) segment.fsid = file.fsid;
            mapping[`${this.id}::${mediaId}::seg::${segmentIndex}`] = {
              fsid: file.fsid,
              path,
              size: file.size,
              md5: file.md5,
              mtime: file.mtime
            };
          } else if (/^.*_poster\.[a-z0-9]+$/i.test(path)) {
            if (manifest.poster) manifest.poster.fsid = file.fsid;
            mapping[`${this.id}::${mediaId}::poster`] = {
              fsid: file.fsid,
              path,
              size: file.size,
              mtime: file.mtime
            };
          } else if (/^.*_manifest[^/]*\.[a-z0-9]+$/i.test(path)) {
            manifest._manifestFsid = file.fsid;
            mapping[`${this.id}::${mediaId}::manifest`] = {
              fsid: file.fsid,
              path,
              size: file.size,
              mtime: file.mtime
            };
          }
        }

        // 先使用索引里自带的 / 本地缓存过的 fsid；旧版映射可能指向别的媒体，必须校验大小与路径。
        // 列表阶段只解析 manifest 元信息；分片 fsid 在播放/下载时按相册和映射惰性补全，
        // 避免为了列出一个媒体而额外请求相册文件列表。
        manifest._manifestFsid = manifestFile.fsid;
        if (manifestFile.albumId) {
          manifest.remoteAlbum = { id: manifestFile.albumId, title: manifestFile.albumTitle || '' };
        }
        for (const segment of manifest.segments || []) {
          const key = `${this.id}::${mediaId}::seg::${segment.index}`;
          const expectedSize = Number(segment.sizeBytes) || null;
          const manifestRemote = segment.remote?.fsid
            ? { ...segment.remote, size: expectedSize || segment.remote.size || null, verified: true }
            : null;
          const candidates = [manifestRemote, mapping[key]].filter(Boolean);
          const valid = candidates.find((entry) =>
            mappingEntryMatches(key, entry, expectedSize)
          );
          segment.fsid = valid?.fsid || null;
          if (valid?.path && !segment.remote) {
            segment.remote = { fsid: valid.fsid, path: valid.path };
          }
          if (valid?.fsid) {
            mapping[key] = {
              ...valid,
              size: expectedSize || valid.size || null,
              verified: true
            };
          }
        }

        return buildCloudMedia(manifest, {
          backendId: this.id,
          backendType: 'yike',
          directoryName
        });
      } catch {
        /* 跳过损坏的索引 */
        return null;
      }
    });
    await this.saveMap();
    for (const item of built) {
      if (item) items.push(item);
    }

    const manifestPaths = new Set(manifestFiles.map((item) => item.path));
    const knownSegmentPaths = new Set(
      Object.values(mapping)
        .map((entry) => String(entry?.path || ''))
        .filter(Boolean)
    );
    if (!appOnly) {
      let rawCount = 0;
      for (const item of allItems) {
        if (rawCount >= 300) break;
        const path = String(item.path || '');
        if (manifestPaths.has(path) || knownSegmentPaths.has(path)) continue;
        if (/_seg_\d+\./i.test(path) || /_poster\./i.test(path) || /_manifest/i.test(path)) continue;
        if (!isMediaFileName(path)) continue;
        const fileName = path.split('/').pop() || path;
        items.push(buildRawCloudMedia({
          backendId: this.id,
          backendType: 'yike',
          fileName,
          kind: kindFromMime('', fileName),
          sizeBytes: item.size,
          createdAt: item.ctime ? new Date(item.ctime * 1000).toISOString() : null,
          rawKey: path,
          fsid: item.fsid,
          thumbnailUrl: item.thumburl || null
        }));
        rawCount++;
      }
    }
    if (!items.length && (authError || listError)) throw authError || listError;
    const seenIds = new Set();
    return items.filter((item) => {
      if (item.raw) return true;
      if (seenIds.has(item.id)) return false;
      seenIds.add(item.id);
      return true;
    });
  }

  /** 仅分页读取云端“普通文件”（跳过本应用的分片 / 索引 / 封面），用于“全部文件”模式。 */
  async listRawMediaPage(cursor = '', limit = 10) {
    await this.ensureToken();
    let state = { c: '', o: 0 };
    if (cursor) {
      try {
        const parsed = JSON.parse(cursor);
        if (parsed && typeof parsed === 'object') {
          state.c = String(parsed.c || '');
          state.o = Math.max(0, Number(parsed.o) || 0);
        } else {
          state.c = String(cursor);
        }
      } catch {
        state.c = String(cursor);
      }
    }

    const wanted = Math.max(1, Math.min(50, Number(limit) || 10));
    const items = [];
    let pageCursor = state.c;
    let offset = state.o;
    let nextCursor = null;
    let hasMore = false;
    const mapping = await this.map();
    const knownSegmentPaths = new Set(
      Object.values(mapping)
        .map((entry) => String(entry?.path || ''))
        .filter(Boolean)
    );

    for (let guard = 0; guard < 8 && items.length < wanted; guard++) {
      const cacheKey = `${this.id}:${pageCursor}`;
      const cached = rawPageCache.get(cacheKey);
      let mediaFiles;
      let nextPage;
      let more;
      if (cached && Date.now() - cached.time < RAW_PAGE_CACHE_MS) {
        mediaFiles = cached.mediaFiles.filter((item) => !knownSegmentPaths.has(String(item.path || '')));
        nextPage = cached.nextPage;
        more = cached.more;
      } else {
        const data = await this.json('GET', this.url('/youai/file/v1/list', {
          cursor: pageCursor,
          need_filter_hidden: 0,
          clienttype: 70
        }));
        mediaFiles = (data.list || [])
          .map((item) => ({ ...item, fsid: item.fsid ?? item.fs_id }))
          .filter((item) => {
            const path = String(item.path || '');
            if (knownSegmentPaths.has(path)) return false;
            if (/_seg_\d+\./i.test(path) || /_poster\./i.test(path) || /_manifest/i.test(path)) return false;
            return isMediaFileName(path);
          });
        nextPage = data.cursor || '';
        more = data.has_more === 1 && Boolean(nextPage) && nextPage !== pageCursor;
        if (rawPageCache.size > 100) rawPageCache.clear();
        rawPageCache.set(cacheKey, { time: Date.now(), mediaFiles, nextPage, more });
      }

      while (offset < mediaFiles.length && items.length < wanted) {
        const item = mediaFiles[offset++];
        const path = String(item.path || '');
        const fileName = path.split('/').pop() || path;
        items.push(buildRawCloudMedia({
          backendId: this.id,
          backendType: 'yike',
          fileName,
          kind: kindFromMime('', fileName),
          sizeBytes: item.size,
          createdAt: item.ctime ? new Date(item.ctime * 1000).toISOString() : null,
          rawKey: path,
          fsid: item.fsid,
          thumbnailUrl: item.thumburl || null
        }));
      }

      if (offset < mediaFiles.length) {
        nextCursor = JSON.stringify({ c: pageCursor, o: offset });
        hasMore = true;
        break;
      }

      if (!more) {
        nextCursor = null;
        hasMore = false;
        break;
      }
      pageCursor = nextPage;
      offset = 0;
      nextCursor = JSON.stringify({ c: pageCursor, o: 0 });
      hasMore = true;
    }

    return { items, cursor: nextCursor, hasMore };
  }

  async downloadRaw(item) {
    if (!item?.fsid) throw new Error('缺少一刻相册云端文件 fsid');
    return this.downloadByFsid(item.fsid);
  }

  async dlinkByFsid(fsid) {
    const data = await this.json('GET', this.url('/youai/file/v2/download', {
      clienttype: 70,
      fsid
    }));
    if (!data.dlink) throw new Error('一刻相册下载接口未返回 dlink');
    return data.dlink;
  }

  /**
   * 惰性解析单个分片的 dlink：只对当前播放 / seek 覆盖到的分片调用下载接口，
   * 避免 2GB / 数百片素材起播前并发请求几百个 dlink 被限流。
   */
  async createStreamResolver(media) {
    if (!media?.manifest) return null;
    await this.auth();
    const headers = this.headers();
    const proxyUrl = this.proxyUrl() || '/api/yike-proxy';
    const segments = new Map((media.manifest.segments || []).map((segment) => [segment.index, segment]));
    const urlCache = new Map();
    return {
      resolveSegment: async (index) => {
        if (urlCache.has(index)) {
          return { url: urlCache.get(index), headers, proxyUrl };
        }
        const segment = segments.get(index);
        if (!segment) throw new Error(`一刻相册分片 ${index} 不存在`);
        const key = `${this.id}::${media.id}::seg::${segment.index}`;
        const expectedSize = Number(segment.sizeBytes) || null;
        const mapping = await this.map();
        let entry = null;
        if (segment.remote?.fsid) {
          entry = { ...segment.remote, size: expectedSize || segment.remote.size || null, verified: true };
        } else if (mapping[key]?.fsid && mappingEntryMatches(key, mapping[key], expectedSize)) {
          entry = mapping[key];
        }
        if (!entry) {
          entry = await this.findItem(key, {
            fileName: media.fileName,
            directoryName: media.directoryName || media.manifest?.storageDirectory || '',
            remoteDirectory: media.manifest?.storageDirectory || media.directoryName || '',
            mediaId: media.id,
            manifestFsid: media.manifest?._manifestFsid || null,
            remoteAlbumId: media.manifest?.remoteAlbum?.id || null,
            remoteAlbumTitle: media.manifest?.remoteAlbum?.title || null,
            expectedSize,
            sha256: segment.sha256 || null,
            encrypted: Boolean(media.encrypted),
            skipList: Boolean(media.manifest?.remoteAlbum?.id)
          });
        }
        if (!entry?.fsid) {
          const hint = this.lastResolveError ? `（${this.lastResolveError}）` : '';
          throw new Error(`云端分片 ${segment.index} 不存在${hint}`);
        }
        const url = entry.dlink || await this.dlinkByFsid(entry.fsid);
        urlCache.set(index, url);
        mapping[key] = {
          ...entry,
          fsid: entry.fsid,
          size: expectedSize || entry.size || null,
          verified: true
        };
        await this.saveMap();
        return { url, headers, proxyUrl };
      }
    };
  }

  async buildStreamSpec(media, options = {}) {
    if (!media?.manifest || (media.encrypted && !options.allowEncrypted)) return null;
    await this.auth();
    const segments = [...media.manifest.segments].sort((a, b) => a.index - b.index);
    const headers = this.headers();
    const mapping = await this.map();
    const extensions = ['mp4', 'gif', 'jpg', 'jpeg', 'png', 'webp', 'mov', 'm4a', 'mp3', 'aac'];
    let listingPromise = null;
    const getListing = () => (listingPromise ||= this.listPages(20));
    let albumPromise = null;
    const ensureAlbumResolved = () => {
      if (!albumPromise) {
        albumPromise = this.resolveManifestFromAlbum(media, media.manifest?._manifestFsid || null)
          .catch(() => 0);
      }
      return albumPromise;
    };

    // 并行解析所有分片的 fsid 与 dlink，避免逐个等待造成起播延迟。
    const resolved = await Promise.all(segments.map(async (segment) => {
      const key = `${this.id}::${media.id}::seg::${segment.index}`;
      const expectedSize = Number(segment.sizeBytes) || null;
      const pick = () => {
        const manifestRemote = segment.remote?.fsid
          ? { ...segment.remote, size: expectedSize || segment.remote.size || null, verified: true }
          : null;
        const fsidCandidate = segment.fsid
          ? { fsid: segment.fsid, size: expectedSize, verified: true }
          : null;
        const candidates = [
          mapping[key],
          manifestRemote,
          fsidCandidate
        ].filter(Boolean);
        return candidates.find((entry) => mappingEntryMatches(key, entry, expectedSize)) || null;
      };
      // 云端列表阶段已经把真实 fsid 写回 manifest；但旧版本可能写入了别的媒体，必须先校验。
      let entry = pick();
      if (!entry) {
        // 去重上传的老数据：从该媒体的相册里补全分片 fsid。
        await ensureAlbumResolved();
        entry = pick();
      }
      if (!entry) {
        const candidates = new Set([remotePath(key), ...extensions.map((ext) => remotePath(key, ext))]);
        const pattern = mediaFilePattern(media.id, `seg::${segment.index}`);
        const items = await getListing();
        const matches = items.filter(
          (item) => candidates.has(item.path) || pattern.test(String(item.path || ''))
        );
        const found = expectedSize
          ? matches.find((item) => item.size == null || Number(item.size) === expectedSize) || null
          : matches[0];
        if (found) {
          entry = { fsid: found.fsid, path: found.path, size: found.size, md5: found.md5, mtime: found.mtime, dlink: found.dlink || null };
          mapping[key] = entry;
        }
      }
      if (!entry?.fsid) {
        try {
          entry = await this.findItem(key, {
            fileName: media.fileName,
            directoryName: media.directoryName || media.manifest?.storageDirectory || '',
            remoteDirectory: media.manifest?.storageDirectory || media.directoryName || '',
            mediaId: media.id,
            manifestFsid: media.manifest?._manifestFsid || null,
            remoteAlbumId: media.manifest?.remoteAlbum?.id || null,
            remoteAlbumTitle: media.manifest?.remoteAlbum?.title || null,
            expectedSize,
            sha256: segment.sha256 || null,
            encrypted: Boolean(media.encrypted),
            skipList: Boolean(media.manifest?.remoteAlbum?.id)
          });
        } catch {
          entry = null;
        }
      }
      if (!entry?.fsid) {
        const hint = this.lastResolveError ? `（${this.lastResolveError}）` : '';
        throw new Error(`云端分片 ${segment.index} 不存在${hint}`);
      }
      const url = entry.dlink || await this.dlinkByFsid(entry.fsid);
      return { index: segment.index, url };
    }));
    await this.saveMap();

    const urlByIndex = new Map(resolved.map((entry) => [entry.index, entry.url]));
    const specs = [];
    let offset = 0;
    for (const segment of segments) {
      const start = offset;
      const end = start + Number(segment.sizeBytes || 0);
      specs.push({
        start,
        end,
        url: urlByIndex.get(segment.index),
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
    if (!item?.fsid) return null;
    await this.auth();
    return {
      size: Number(item.sizeBytes) || 0,
      contentType: item.mime || 'application/octet-stream',
      segments: [{
        start: 0,
        end: Number(item.sizeBytes) || 0,
        url: await this.dlinkByFsid(item.fsid),
        headers: this.headers()
      }]
    };
  }

  async deleteFsids(fsids) {
    const list = [...new Set((fsids || [])
      .map((value) => String(value))
      .filter((value) => /^\d+$/.test(value)))];
    if (!list.length) return 0;
    try {
      await this.json('GET', this.url('/youai/file/v1/delete', {
        clienttype: 70,
        fsid_list: `[${list.join(',')}]`
      }));
      return list.length;
    } catch (error) {
      // 批量里只要有一个失效 fsid，接口会整体返回 errno=99；退化为逐个删除。
      let deleted = 0;
      const failures = [];
      for (const fsid of list) {
        try {
          await this.json('GET', this.url('/youai/file/v1/delete', {
            clienttype: 70,
            fsid_list: `[${fsid}]`
          }));
          deleted++;
        } catch (err) {
          // 云端已被外部删除时，失效 fsid 视为已经删除，保证重复点击删除可以清理本地记录。
          if (isYikeMissingError(err)) continue;
          failures.push({ fsid, error: err.message });
        }
      }
      if (!deleted && failures.length) {
        throw new Error(`一刻相册删除失败：${failures[0].error}`);
      }
      if (failures.length) {
        console.warn('[zhenku] 部分云端文件删除失败', failures);
      }
      return deleted;
    }
  }

  async remove(key, meta = null) {
    const item = await this.findItem(key, meta);
    if (!item?.fsid) return;
    await this.deleteFsids([item.fsid]);
    const mapping = await this.map();
    delete mapping[key];
    await this.saveMap();
  }

  async removePrefix(prefix, context = null) {
    const mediaId = String(prefix).split('::')[1] || '';
    const mapping = await this.map();
    const keys = Object.keys(mapping).filter((key) => key.startsWith(prefix));
    const contextManifest = context?.manifest || null;
    const albumMap = await this.albumMap();
    let album = albumMap[mediaId];
    // 云端库重新添加后端后 albumMap 可能是空的，按索引记录的相册 ID / 名称找回相册。
    if (!album?.albumId && context) {
      const title = safeFileName(
        contextManifest?.remoteAlbum?.title
        || contextManifest?.storageDirectory
        || context.remoteDirectory
        || context.directoryName
        || context.fileName
        || ''
      ).slice(0, 80);
      const knownAlbumId = contextManifest?.remoteAlbum?.id || context.remoteAlbumId || null;
      if (title || knownAlbumId) {
        try {
          const albums = await this.listAlbums();
          const found =
            (knownAlbumId
              ? albums.find((entry) => String(entry.album_id ?? entry.albumId) === String(knownAlbumId))
              : null) ||
            (title ? albums.find((entry) => String(entry.title || '') === title) : null) ||
            (title ? albums.find((entry) => String(entry.title || '').includes(title)) : null);
          if (found) {
            album = {
              albumId: found.album_id ?? found.albumId,
              tid: found.tid,
              title: found.title
            };
          }
        } catch {
          /* 找不回首相册时继续按索引和映射删除文件 */
        }
      }
    }
    // 相册内文件比全局列表更可靠：新版随机分片名不含 mediaId，也能从相册完整拿到待删 fsid。
    const albumFsids = [];
    if (album?.albumId) {
      try {
        const files = await this.listAlbumFiles(album.albumId);
        for (const file of files) {
          const fsid = file.fsid ?? file.fs_id;
          const path = String(file.path || '');
          if (!fsid) continue;
          if (/_(?:seg_\d+|poster|manifest[^/]*)\.[a-z0-9]+$/i.test(path)
            || /(?:^|\/)[0-9a-f]{16}\.[a-z0-9]+$/i.test(path)) {
            albumFsids.push(fsid);
          }
        }
      } catch {
        /* 相册已不存在时回落索引 / 映射 */
      }
    }
    // 新上传的随机分片名不含 mediaId，直接使用索引里记录的分片 / 封面 / manifest fsid。
    const manifestFsids = [];
    if (contextManifest) {
      if (contextManifest._manifestFsid) manifestFsids.push(contextManifest._manifestFsid);
      if (contextManifest.poster?.remote?.fsid) manifestFsids.push(contextManifest.poster.remote.fsid);
      else if (contextManifest.poster?.fsid) manifestFsids.push(contextManifest.poster.fsid);
      for (const segment of contextManifest.segments || []) {
        if (segment.remote?.fsid) manifestFsids.push(segment.remote.fsid);
        else if (segment.fsid) manifestFsids.push(segment.fsid);
      }
    }
    // 优先使用当前云端列表里的 fsid；mapping 可能残留之前上传/重命名的旧 fsid，
    // 而批量删除接口只要遇到一个失效 fsid 就会整体返回 errno=99。
    let fsids = [];
    if (mediaId) {
      try {
        const items = await this.listPages();
        fsids = items
          .filter((item) => String(item.path || '').includes(`_${mediaId}_`))
          .filter((item) => /_(seg_\d+|poster|manifest[^/]*)\.[a-z0-9]+$/i.test(String(item.path || '')))
          .map((item) => item.fsid)
          .filter(Boolean);
      } catch {
        fsids = [];
      }
    }
    if (!fsids.length) {
      fsids = keys.map((key) => mapping[key].fsid).filter(Boolean);
    }
    fsids.push(...manifestFsids, ...albumFsids);
    fsids = [...new Set(fsids.map((value) => String(value)).filter((value) => /^\d+$/.test(value)))];
    let deleted = 0;
    if (fsids.length) {
      deleted = await this.deleteFsids(fsids);
      for (const key of Object.keys(mapping)) {
        if (key.startsWith(prefix) || (mediaId && key.includes(`::${mediaId}::`))) delete mapping[key];
      }
      await this.saveMap();
    }
    if (album?.albumId) {
      try {
        await this.json('POST', this.url('/youai/album/v1/delete', { clienttype: 70 }), {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: formEncode({
            album_id: album.albumId,
            tid: album.tid,
            delete_origin_image: '0'
          })
        });
      } catch {
        /* 相册已不存在或删除失败不影响文件删除结果 */
      }
      delete albumMap[mediaId];
      await this.saveAlbumMap(albumMap);
    }
    return deleted;
  }

  async deleteCloudItem(item) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) {
      if (!item.fsid) throw new Error('缺少云端文件 fsid');
      const deleted = await this.deleteFsids([item.fsid]);
      return { deleted };
    }
    const context = {
      fileName: item.fileName,
      directoryName: item.directoryName || '',
      remoteDirectory: item.manifest?.storageDirectory || item.directoryName || '',
      manifest: item.manifest || null,
      mediaId: item.id
    };
    const removed = await this.removePrefix(`${this.id}::${item.id}::`, context);
    return { deleted: removed };
  }

  async renameCloudItem(item, newName) {
    if (!item) throw new Error('缺少云端媒体信息');
    if (item.raw) throw new Error('一刻相册普通文件暂不支持重命名，请在相册 App 中修改');
    if (!item.manifest) throw new Error('该云端媒体缺少索引，无法重命名');
    const name = ensureFileExtension(newName, item.fileName);
    const oldTitle = safeFileName(
      item.manifest?.remoteAlbum?.title || item.directoryName || item.fileName
    ).slice(0, 80);
    const newTitle = safeFileName(name).slice(0, 80);
    let album = null;
    try {
      const albums = await this.listAlbums();
      album =
        albums.find((entry) => String(entry.title || '') === oldTitle) ||
        albums.find((entry) => String(entry.title || '').includes(oldTitle)) ||
        null;
    } catch {
      album = null;
    }
    const albumId = album ? String(album.album_id ?? album.albumId) : null;
    if (albumId) {
      // 上传新索引时复用原相册，并让 upload 注入新的 remoteAlbum 标题。
      const albumMap = await this.albumMap();
      albumMap[item.id] = { albumId, tid: album.tid, title: newTitle };
      await this.saveAlbumMap(albumMap);
    }
    const mapping = await this.map();
    const oldManifestFsid =
      mapping[`${this.id}::${item.id}::manifest`]?.fsid || item.manifest?._manifestFsid || null;
    const updated = {
      ...item.manifest,
      source: { ...item.manifest.source, fileName: name },
      storageDirectory: newTitle
    };
    delete updated._manifestFsid;
    const blob = new Blob([JSON.stringify(updated, null, 2)], { type: 'application/json' });
    await this.upload(`${this.id}::${item.id}::manifest`, blob, {
      fileName: name,
      directoryName: newTitle,
      mediaId: item.id
    });
    if (albumId) {
      try {
        await this.json('POST', this.url('/youai/album/v1/settitle', { clienttype: 70 }), {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: formEncode({ album_id: albumId, tid: album.tid, title: newTitle })
        });
      } catch {
        /* 相册改名失败不影响索引改名 */
      }
      const latestAlbumMap = await this.albumMap();
      latestAlbumMap[item.id] = { albumId, tid: album.tid, title: newTitle };
      await this.saveAlbumMap(latestAlbumMap);
    }
    const latestMapping = await this.map();
    const newManifestFsid = latestMapping[`${this.id}::${item.id}::manifest`]?.fsid;
    if (oldManifestFsid && String(oldManifestFsid) !== String(newManifestFsid)) {
      try {
        await this.deleteFsids([oldManifestFsid]);
      } catch {
        /* 旧索引清理失败不影响改名结果 */
      }
    }
    return { name, title: newTitle };
  }

  async list(prefix) {
    const mapping = await this.map();
    return Object.entries(mapping)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, info]) => ({ key, size: info.size, createdAt: info.mtime }));
  }

  async getResolvedUrl(key, meta = null) {
    const item = await this.findItem(key, meta);
    if (!item?.fsid) return null;
    const data = await this.json('GET', this.url('/youai/file/v2/download', {
      clienttype: 70,
      fsid: item.fsid
    }));
    return data.dlink || null;
  }
}
