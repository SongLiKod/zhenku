import { updateBackend } from './backends.js';

const pendingRefreshes = new Map();

/**
 * 确保后端有可用的 OAuth access token。
 * 多个并发请求共享同一次刷新，避免刷新令牌被重复使用。
 */
export async function ensureOAuthToken(backend, refresh, options = {}) {
  const { skewMs = 60 * 1000, missingMessage = '授权已过期，请重新连接存储后端' } = options;
  const config = backend.config || (backend.config = {});
  const now = Date.now();
  if (config.accessToken && Number(config.expiresAt) > now + skewMs) {
    return config.accessToken;
  }
  if (!config.refreshToken) throw new Error(missingMessage);

  const key = `${backend.id}:${backend.type}`;
  const existing = pendingRefreshes.get(key);
  if (existing) return existing;

  const task = (async () => {
    const tokens = await refresh(config);
    if (!tokens?.accessToken) throw new Error('刷新令牌失败：未返回 access_token');
    config.accessToken = tokens.accessToken;
    if (tokens.refreshToken) config.refreshToken = tokens.refreshToken;
    if (tokens.expiresAt) config.expiresAt = Number(tokens.expiresAt);
    if (tokens.scope) config.scope = tokens.scope;
    try {
      await updateBackend(backend.id, { config: { ...config } });
    } catch {
      /* 持久化失败不阻塞本次请求；刷新令牌通常仍可继续使用 */
    }
    return config.accessToken;
  })();

  pendingRefreshes.set(key, task);
  try {
    return await task;
  } finally {
    if (pendingRefreshes.get(key) === task) pendingRefreshes.delete(key);
  }
}

/** 让下一次 ensureOAuthToken 强制刷新。 */
export function invalidateOAuthToken(backend) {
  if (backend?.config) backend.config.expiresAt = 0;
}
