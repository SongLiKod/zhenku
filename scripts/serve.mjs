import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm'
};

const YIKE_PROXY_PATH = '/api/yike-proxy';
const YIKE_PROXY_HOSTS = ['baidu.com', 'baidupcs.com', 'bcebos.com'];

function isAllowedYikeHost(hostname) {
  return YIKE_PROXY_HOSTS.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
}

function readRequestBody(req, limit = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleYikeProxy(req, res) {
  try {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    const raw = await readRequestBody(req);
    const input = JSON.parse(raw.toString('utf8') || '{}');
    const target = new URL(input.url);
    if (!/^https?:$/.test(target.protocol) || !isAllowedYikeHost(target.hostname.toLowerCase())) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `目标主机不在允许列表：${target.hostname}` }));
      return;
    }
    const headers = { ...(input.headers || {}) };
    delete headers.host;
    delete headers['content-length'];
    delete headers.connection;
    delete headers.origin;
    const init = { method: input.method || 'GET', headers, redirect: 'follow' };
    if (input.bodyBase64) init.body = Buffer.from(input.bodyBase64, 'base64');
    const upstream = await fetch(target, init);
    const bytes = Buffer.from(await upstream.arrayBuffer());
    const responseHeaders = {};
    upstream.headers.forEach((value, key) => {
      const name = key.toLowerCase();
      if (['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie'].includes(name)) return;
      responseHeaders[name] = value;
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      status: upstream.status,
      headers: responseHeaders,
      bodyBase64: bytes.toString('base64')
    }));
  } catch (error) {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: error.message }));
  }
}

const WEBDAV_PROXY_HOSTS = String(process.env.WEBDAV_PROXY_HOSTS || '')
  .split(',')
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);

function isPrivateAddress(address) {
  if (!address) return true;
  const value = String(address).toLowerCase();
  if (value === '::1' || value === '127.0.0.1' || value === '0.0.0.0') return true;
  if (value.startsWith('10.') || value.startsWith('192.168.') || value.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(value)) return true;
  if (value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80')) return true;
  return false;
}

async function assertWebdavTarget(target) {
  if (!/^https?:$/.test(target.protocol)) throw new Error('WebDAV 代理仅支持 http/https');
  const hostname = target.hostname.toLowerCase();
  if (WEBDAV_PROXY_HOSTS.length) {
    const allowed = WEBDAV_PROXY_HOSTS.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
    if (!allowed) throw new Error(`目标主机不在 WEBDAV_PROXY_HOSTS 允许列表：${hostname}`);
    return;
  }
  // 未配置允许列表时，阻止代理到本机 / 内网，避免成为局域网 SSRF 入口。
  if (hostname === 'localhost') throw new Error('WebDAV 代理不允许访问 localhost');
  const addresses = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true });
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error('WebDAV 代理不允许访问内网地址；如确需访问，请设置 WEBDAV_PROXY_HOSTS');
  }
}

async function handleWebdavProxy(req, res) {
  try {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    const raw = await readRequestBody(req);
    const input = JSON.parse(raw.toString('utf8') || '{}');
    const target = new URL(input.url);
    await assertWebdavTarget(target);
    const headers = { ...(input.headers || {}) };
    for (const name of ['host', 'connection', 'content-length', 'cookie', 'origin', 'referer', 'accept-encoding']) {
      delete headers[name];
    }
    const init = { method: input.method || 'GET', headers, redirect: 'follow' };
    if (input.bodyBase64) init.body = Buffer.from(input.bodyBase64, 'base64');
    const upstream = await fetch(target, init);
    const bytes = Buffer.from(await upstream.arrayBuffer());
    const responseHeaders = {};
    upstream.headers.forEach((value, key) => {
      const name = key.toLowerCase();
      if (['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie'].includes(name)) return;
      responseHeaders[name] = value;
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      status: upstream.status,
      headers: responseHeaders,
      bodyBase64: bytes.toString('base64')
    }));
  } catch (error) {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: error.message }));
  }
}

const streams = new Map();
const STREAM_TTL_MS = 60 * 60 * 1000;

function parseRangeHeader(header, size) {
  if (!header) return { start: 0, end: Math.max(0, size - 1), partial: false };
  const matched = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!matched) return null;
  const suffix = !matched[1] && matched[2] ? Number(matched[2]) : null;
  let start = suffix !== null ? Math.max(0, size - suffix) : matched[1] ? Number(matched[1]) : 0;
  let end = suffix !== null ? size - 1 : matched[2] ? Number(matched[2]) : size - 1;
  end = Math.min(end, size - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end, partial: true };
}


async function handleStreamRegister(req, res) {
  try {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    const raw = await readRequestBody(req);
    const body = JSON.parse(raw.toString('utf8') || '{}');
    const spec = body.spec;
    if (!spec || !Number(spec.size) || !Array.isArray(spec.segments) || !spec.segments.length) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'invalid stream spec' }));
      return;
    }
    const id = randomUUID();
    streams.set(id, { spec, createdAt: Date.now() });
    for (const [key, entry] of streams) {
      if (Date.now() - entry.createdAt > STREAM_TTL_MS) streams.delete(key);
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ url: `/api/stream/${id}` }));
  } catch (error) {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: error.message }));
  }
}

async function handleStream(req, res, id) {
  const entry = streams.get(id);
  if (!entry) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('stream not found');
    return;
  }
  const spec = entry.spec;
  const size = Number(spec.size) || 0;
  const range = parseRangeHeader(req.headers.range, size);
  if (!range) {
    res.writeHead(416, { 'content-type': 'text/plain; charset=utf-8', 'content-range': `bytes */${size}` });
    res.end();
    return;
  }
  const headers = {
    'content-type': spec.contentType || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'content-length': range.end - range.start + 1
  };
  if (range.partial) headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
  if (req.method === 'HEAD') {
    res.writeHead(range.partial ? 206 : 200, headers);
    res.end();
    return;
  }

  // 立即发送响应头，然后边拉取上游边转发，避免等待整个 Range 下载完才响应。
  res.writeHead(range.partial ? 206 : 200, headers);
  const expected = range.end - range.start + 1;
  let sent = 0;
  try {
    const overlapping = (spec.segments || []).filter((segment) =>
      Number(segment.end) > range.start && Number(segment.start) <= range.end
    );
    for (const segment of overlapping) {
      if (res.destroyed) return;
      const sliceStart = Math.max(range.start, Number(segment.start));
      const sliceEnd = Math.min(range.end, Number(segment.end) - 1);
      if (sliceEnd < sliceStart) continue;
      const upstreamHeaders = {
        ...(segment.headers || {}),
        range: `bytes=${sliceStart - Number(segment.start)}-${sliceEnd - Number(segment.start)}`
      };
      const response = await fetch(segment.url, { headers: upstreamHeaders });
      if (response.status !== 200 && response.status !== 206) {
        throw new Error(`上游分片下载失败：HTTP ${response.status}`);
      }
      if (response.status === 206 && response.body) {
        for await (const chunk of response.body) {
          if (res.destroyed) return;
          sent += chunk.length;
          if (!res.write(chunk)) await once(res, 'drain');
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        const offset = sliceStart - Number(segment.start);
        const part = buffer.subarray(offset, offset + (sliceEnd - sliceStart + 1));
        if (part.length) {
          sent += part.length;
          res.write(part);
        }
      }
    }
    if (sent < expected) {
      res.destroy(new Error(`上游数据不完整：${sent}/${expected}`));
      return;
    }
    res.end();
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(error.message);
    } else {
      res.destroy(error);
    }
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === YIKE_PROXY_PATH) {
      await handleYikeProxy(req, res);
      return;
    }
    if (url.pathname === '/api/webdav-proxy') {
      await handleWebdavProxy(req, res);
      return;
    }
    if (url.pathname === '/api/stream/register') {
      await handleStreamRegister(req, res);
      return;
    }
    if (url.pathname.startsWith('/api/stream/')) {
      await handleStream(req, res, url.pathname.slice('/api/stream/'.length));
      return;
    }
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const filePath = normalize(join(root, pathname));
    if (filePath !== root && !filePath.startsWith(root + sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const info = await stat(filePath).catch(() => null);
    if (!info || !info.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const contentType = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'content-type': contentType,
      'cache-control': 'no-cache',
      'accept-ranges': 'bytes'
    };

    // 支持单段 Range，便于浏览器对媒体文件做 seek / 断点读取。
    const range = req.headers.range;
    if (range) {
      const matched = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!matched) {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${info.size}` });
        res.end();
        return;
      }
      const suffix = !matched[1] && matched[2] ? Number(matched[2]) : null;
      const start = suffix !== null ? Math.max(0, info.size - suffix) : matched[1] ? Number(matched[1]) : 0;
      const end = suffix !== null ? info.size - 1 : matched[2] ? Number(matched[2]) : info.size - 1;
      if (
        (suffix !== null && (!Number.isFinite(suffix) || suffix <= 0)) ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start > end ||
        start >= info.size
      ) {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${info.size}` });
        res.end();
        return;
      }
      const safeEnd = Math.min(end, info.size - 1);
      const data = await readFile(filePath);
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${safeEnd}/${info.size}`,
        'content-length': safeEnd - start + 1
      });
      res.end(data.subarray(start, safeEnd + 1));
      return;
    }

    const data = await readFile(filePath);
    res.writeHead(200, { ...headers, 'content-length': info.size });
    res.end(data);
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`500 Internal Server Error\n${error.message}`);
  }
});

server.listen(port, host, () => {
  console.log(`帧库已启动： http://localhost:${port}`);
  if (host === '0.0.0.0' || host === '::') {
    console.warn('警告：HOST 绑定到所有网卡，局域网内其他设备可以访问 /api/* 代理；请只在可信网络使用。');
  }
  console.log('按 Ctrl+C 停止服务');
});
