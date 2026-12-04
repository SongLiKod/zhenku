import { kvGet, kvSet } from '../db.js';
import { emit } from '../bus.js';

export const BACKEND_TYPES = {
  local: { label: '本机目录', short: '本机', description: '浏览器 IndexedDB 沙盒目录，离线可用、换设备不可访问', beta: false },
  yike: { label: '一刻相册', short: '一刻', description: '演示适配器：模拟一刻相册上传与直链解析，需配置授权令牌', beta: true },
  s3: { label: 'S3 / OSS', short: 'S3', description: '预留适配器，P2 阶段接入', beta: true },
  webdav: { label: 'WebDAV', short: 'DAV', description: '预留适配器，P2 阶段接入', beta: true }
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

export async function loadBackends() {
  const stored = (await kvGet('backends', null)) || [];
  const list = Array.isArray(stored) ? stored : [];
  if (!list.some((backend) => backend.id === 'local')) list.unshift({ ...LOCAL_BACKEND, createdAt: new Date().toISOString() });
  cachedBackends = list;
  return list;
}

export function getBackends() {
  return cachedBackends || [{ ...LOCAL_BACKEND }];
}

export function getBackend(id) {
  return getBackends().find((backend) => backend.id === id) || getBackends()[0] || LOCAL_BACKEND;
}

async function persist(list) {
  cachedBackends = list;
  await kvSet('backends', list);
  emit('backends', list);
  return list;
}

export async function addBackend(input) {
  const list = await loadBackends();
  const backend = {
    id: input.id || `${input.type || 'backend'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    type: input.type || 'yike',
    name: input.name || BACKEND_TYPES[input.type]?.label || '存储后端',
    config: input.config || {},
    status: input.status || 'connected',
    createdAt: new Date().toISOString(),
    lastCheckAt: new Date().toISOString()
  };
  list.push(backend);
  await persist(list);
  return backend;
}

export async function updateBackend(id, patch) {
  const list = await loadBackends();
  const index = list.findIndex((backend) => backend.id === id);
  if (index < 0) throw new Error('存储后端不存在');
  list[index] = { ...list[index], ...patch, config: { ...list[index].config, ...(patch.config || {}) } };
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
