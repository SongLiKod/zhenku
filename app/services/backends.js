import { kvGet, kvSet } from '../db.js';
import { emit } from '../bus.js';
import { decryptSecret, encryptSecret, isSecretEncrypted } from './secure-config.js';

const SECRET_FIELDS = [
  'cookie',
  'password',
  'token',
  'bdstoken',
  'refreshToken',
  'accessToken',
  'clientSecret',
  'secretAccessKey',
  'sessionToken'
];

function hasPlaintextSecrets(list) {
  return list.some((backend) => SECRET_FIELDS.some((field) => {
    const value = backend?.config?.[field];
    return value && !isSecretEncrypted(value);
  }));
}

async function decryptBackends(list) {
  return Promise.all(list.map(async (backend) => {
    if (!backend?.config) return backend;
    const config = { ...backend.config };
    let failed = false;
    for (const field of SECRET_FIELDS) {
      const value = config[field];
      if (!value || !isSecretEncrypted(value)) continue;
      const decrypted = await decryptSecret(value);
      if (!decrypted) failed = true;
      config[field] = decrypted;
    }
    if (failed) config.__decryptFailed = true;
    return { ...backend, config };
  }));
}

async function encryptBackends(list) {
  return Promise.all(list.map(async (backend) => {
    if (!backend?.config) return backend;
    const config = { ...backend.config };
    delete config.__decryptFailed;
    for (const field of SECRET_FIELDS) {
      if (config[field]) config[field] = await encryptSecret(config[field]);
    }
    return { ...backend, config };
  }));
}

export const BACKEND_TYPES = {
  local: { label: '本机目录', short: '本机', description: '浏览器 IndexedDB 沙盒目录，离线可用、换设备不可访问', beta: false },
  yike: { label: '一刻相册', short: '一刻', description: '演示模式或非官方 Cookie 真实模式（实验性），Cookie 模式需桌面端', beta: true },
  s3: { label: 'S3 / OSS', short: 'S3', description: '预留适配器，P2 阶段接入', beta: true },
  onedrive: { label: 'OneDrive', short: 'OneDrive', description: 'Microsoft Graph + 设备代码授权，需要自备 Azure 应用 client_id', beta: true },
  'google-drive': { label: 'Google Drive', short: 'Drive', description: 'Drive API + OAuth，需要自备 Google OAuth client_id / client_secret', beta: true },
  pan123: { label: '123 云盘', short: '123', description: '123 云盘开放平台 API，需要 clientID / clientSecret', beta: true },
  'aliyun-drive': { label: '阿里云盘', short: '阿里', description: '阿里云盘开放平台 OAuth，需要 client_id / client_secret', beta: true },
  'baidu-drive': { label: '百度网盘', short: '百度', description: '百度网盘开放平台 OAuth，需要 API Key / Secret Key 与应用目录', beta: true },
  webdav: { label: 'WebDAV', short: 'DAV', description: '真实 WebDAV 存储：支持 NAS、坚果云、Nextcloud 等标准服务', beta: false }
};

export const LOCAL_BACKEND = {
  id: 'local',
  type: 'local',
  name: '本机存储',
  config: { root: '/帧库' },
  status: 'connected',
  createdAt: null,
  lastCheckAt: null
};

let cachedBackends = null;
let migrationAttempted = false;

/**
 * 坚果云 WebDAV 的根地址固定是 https://dav.jianguoyun.com/dav/。
 * 旧配置里常见的 /zhenku 之类的路径会返回 HTTP 410，这里自动纠正（保留协议、主机和端口）。
 */
function normalizeWebdavConfig(backend) {
  if (backend?.type !== 'webdav') return backend;
  const url = String(backend.config?.url || '').trim();
  if (!url) return backend;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() === 'dav.jianguoyun.com') {
      const path = parsed.pathname.replace(/\/+$/, '');
      if (path !== '/dav' && !path.startsWith('/dav/')) {
        return {
          ...backend,
          config: { ...backend.config, url: `${parsed.protocol}//${parsed.host}/dav/` }
        };
      }
    }
  } catch {
    /* 非法 URL 交给适配器报错 */
  }
  return backend;
}

export async function loadBackends() {
  const stored = (await kvGet('backends', null)) || [];
  let list = Array.isArray(stored) ? stored : [];
  const needsMigration = hasPlaintextSecrets(list);
  const shouldMigrate = needsMigration && !migrationAttempted;
  if (shouldMigrate) migrationAttempted = true;
  let changed = false;
  list = list.map((backend) => {
    const normalized = normalizeWebdavConfig(backend);
    if (normalized !== backend) changed = true;
    return normalized;
  });
  if (!list.some((backend) => backend.id === 'local')) {
    list.unshift({ ...LOCAL_BACKEND, createdAt: new Date().toISOString() });
    changed = true;
  }
  list = await decryptBackends(list);
  cachedBackends = list;
  if (changed || shouldMigrate) await persist(list);
  return list;
}

export function getBackends() {
  return cachedBackends || [{ ...LOCAL_BACKEND }];
}

export function getBackend(id) {
  const list = getBackends();
  if (!id) return list[0] || LOCAL_BACKEND;
  return list.find((backend) => backend.id === id) || null;
}

/** 媒体可能同时镜像到多个后端；旧记录没有 backendIds 时退回单后端。 */
export function backendIdsOf(media) {
  const ids = Array.isArray(media?.backendIds) ? media.backendIds : [];
  const cleaned = ids.filter((id) => typeof id === 'string' && id);
  if (cleaned.length) return [...new Set(cleaned)];
  return media?.backendId ? [media.backendId] : [];
}

async function persist(list) {
  cachedBackends = list;
  const stored = await encryptBackends(list);
  await kvSet('backends', stored);
  emit('backends', list);
  return list;
}

export async function addBackend(input) {
  const list = await loadBackends();
  const backend = normalizeWebdavConfig({
    id: input.id || `${input.type || 'backend'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    type: input.type || 'yike',
    name: input.name || BACKEND_TYPES[input.type]?.label || '存储后端',
    config: input.config || {},
    status: input.status || 'connected',
    createdAt: new Date().toISOString(),
    lastCheckAt: new Date().toISOString()
  });
  list.push(backend);
  await persist(list);
  return backend;
}

export async function updateBackend(id, patch) {
  const list = await loadBackends();
  const index = list.findIndex((backend) => backend.id === id);
  if (index < 0) throw new Error('存储后端不存在');
  list[index] = normalizeWebdavConfig({
    ...list[index],
    ...patch,
    config: { ...list[index].config, ...(patch.config || {}) }
  });
  await persist(list);
  return list[index];
}

export async function removeBackend(id) {
  if (id === 'local') throw new Error('本机存储为兜底后端，不能删除');
  const list = await loadBackends();
  await persist(list.filter((backend) => backend.id !== id));
}

export function backendTypeLabel(type) {
  return BACKEND_TYPES[type]?.label || type;
}
