import { isDesktop, nativeHttpRequest } from '../desktop.js';
import { fromBase64, toBase64, utf8 } from '../crypto/util.js';

/**
 * 统一远程 HTTP 客户端：
 * - 桌面端 / Android 走 Rust 原生 HTTP，绕过浏览器 CORS；
 * - Web 端优先走 scripts/serve.mjs 的同源代理，失败时回退浏览器直连；
 * - 请求体与响应体统一为 Uint8Array，适配 WebDAV / OneDrive / Drive 等二进制接口。
 */

function normalizeHeaders(headers) {
  const result = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null) continue;
    result[String(name).toLowerCase()] = String(value);
  }
  return result;
}

async function bodyToBytes(body) {
  if (body === null || body === undefined) return null;
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof Blob !== 'undefined' && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (typeof body === 'string') return utf8(body);
  if (body instanceof URLSearchParams) return utf8(body.toString());
  throw new Error('不支持的请求体类型');
}

function bytesToText(bytes) {
  return new TextDecoder().decode(bytes || new Uint8Array());
}

export function decodeJson(response) {
  const text = bytesToText(response?.body);
  if (!text) return null;
  return JSON.parse(text);
}

export function decodeText(response) {
  return bytesToText(response?.body);
}

async function directFetch({ method, url, headers, bodyBytes, signal }) {
  const response = await fetch(url, { method, headers, body: bodyBytes, signal });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    headers: normalizeHeaders(Object.fromEntries(response.headers.entries())),
    body: bytes
  };
}

export async function remoteRequest({
  method = 'GET',
  url,
  headers = {},
  body = null,
  proxyUrl = '/api/webdav-proxy',
  signal = null
}) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) throw new Error('远程请求地址必须以 http:// 或 https:// 开头');
  const requestHeaders = normalizeHeaders(headers);
  const bodyBytes = await bodyToBytes(body);
  const bodyBase64 = bodyBytes ? toBase64(bodyBytes) : null;

  if (isDesktop()) {
    const response = await nativeHttpRequest({
      method,
      url: target,
      headers: requestHeaders,
      bodyBase64
    });
    return {
      status: Number(response.status) || 0,
      headers: normalizeHeaders(response.headers),
      body: fromBase64(response.bodyBase64 || '')
    };
  }

  const proxy = String(proxyUrl || '').trim();
  if (proxy) {
    let proxyAvailable = true;
    try {
      const response = await fetch(proxy, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, url: target, headers: requestHeaders, bodyBase64 }),
        signal
      });
      if (response.ok) {
        const data = await response.json();
        return {
          status: Number(data.status) || 0,
          headers: normalizeHeaders(data.headers),
          body: fromBase64(data.bodyBase64 || '')
        };
      }
      if (response.status === 404) {
        proxyAvailable = false;
      } else {
        let message = `HTTP ${response.status}`;
        try {
          const data = await response.json();
          if (data?.error) message = data.error;
        } catch {
          /* 非 JSON 错误 */
        }
        throw new Error(`远程代理请求失败：${message}`);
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
    } else {
      throw new Error('远程代理不可用');
    }
  }

  try {
    return await directFetch({ method, url: target, headers: requestHeaders, bodyBytes, signal });
  } catch (error) {
    throw new Error(
      `远程请求失败（浏览器端可能被 CORS 拦截）：${error.message}。` +
      'Web 端请使用 scripts/serve.mjs 的同源代理，桌面端会自动走原生网络。'
    );
  }
}

export function formEncode(values) {
  return new URLSearchParams(values).toString();
}
