import { emit, on } from '../bus.js';
import { getSettings } from './settings.js';
import { sliceAndStore, cancelSlicing } from '../core/slicer.js';
import { enqueueUpload } from './upload.js';
import { createAdapter } from '../adapters/index.js';
import { getBackend } from './backends.js';
import { securityState } from './security.js';
import { log } from './logs.js';
import { uid } from '../utils.js';

const items = [];
let running = false;
let stopRequested = false;
let currentItemId = null;
let initialized = false;

export function initImportQueue() {
  if (initialized) return;
  initialized = true;
  on('upload:update', (snapshot) => {
    let changed = false;
    for (const upload of snapshot.items) {
      const item = items.find((entry) => entry.mediaId === upload.mediaId);
      if (!item) continue;
      if (upload.status === 'uploading' && item.status !== 'uploading') {
        item.status = 'uploading';
        changed = true;
      }
      if (item.status === 'uploading' || item.status === 'ready') {
        // 切片进度 100% 后，整体进度由上传决定
        if (upload.status === 'done') {
          item.status = 'done';
          item.progress = 100;
          item.phase = '已完成';
          changed = true;
        } else if (upload.status === 'error') {
          item.status = 'error';
          item.error = upload.error;
          item.phase = '上传失败';
          changed = true;
        } else {
          item.uploadPercent = upload.percent;
          item.phase = upload.status === 'queued'
            ? '等待上传…'
            : (upload.backendCount > 1
              ? `镜像上传 ${upload.done}/${upload.total}`
              : `上传分片 ${upload.done}/${upload.total}`);
          changed = true;
        }
      }
    }
    if (changed) publish();
  });
}

export function addFiles(files, options = {}) {
  const { limit = 40 } = options;
  const added = [];
  for (const file of files) {
    if (!file || !file.size) continue;
    if (items.length >= limit) break;
    const duplicate = items.some((item) => item.file?.name === file.name && item.file?.size === file.size && item.file?.lastModified === file.lastModified);
    if (duplicate) continue;
    const item = {
      id: uid('imp'),
      file,
      name: file.name,
      size: file.size,
      status: 'queued',
      phase: '等待处理',
      progress: 0,
      uploadPercent: 0,
      error: null,
      mediaId: null,
      directoryName: '',
      createdAt: new Date().toISOString()
    };
    items.push(item);
    added.push(item);
  }
  if (added.length) publish();
  return added;
}

export function removeFile(id) {
  if (running) return false;
  const index = items.findIndex((item) => item.id === id);
  if (index < 0) return false;
  items.splice(index, 1);
  publish();
  return true;
}

/**
 * 从处理队列中移除一项。
 * 正在处理 / 上传的项不允许移除；已排队但尚未开始的项在运行中也保守禁止，
 * 避免从 UI 删除后后台仍继续处理。
 */
export function removeQueueItem(id) {
  const index = items.findIndex((item) => item.id === id);
  if (index < 0) return false;
  const item = items[index];
  if (['processing', 'uploading'].includes(item.status)) return false;
  if (running && ['queued', 'ready'].includes(item.status)) return false;
  items.splice(index, 1);
  publish();
  return true;
}

export function clearFinished() {
  for (let i = items.length - 1; i >= 0; i--) {
    if (['done', 'error'].includes(items[i].status)) items.splice(i, 1);
  }
  publish();
}

export function importSnapshot() {
  return {
    running,
    currentItemId,
    items: items.map((item) => ({ ...item }))
  };
}

export function getImportItems() {
  return items;
}

function publish() {
  emit('import:update', importSnapshot());
}

function updateItem(item, patch) {
  Object.assign(item, patch);
  publish();
}

export async function startImport({ mode, encrypted, backendId, backendIds }) {
  if (running) throw new Error('已有导入任务正在进行');
  const pending = items.filter((item) => item.status === 'queued' || item.status === 'error' || item.status === 'cancelled');
  if (!pending.length) throw new Error('没有待处理的文件');

  if (encrypted) {
    const state = securityState();
    if (!state.configured) throw new Error('请先在设置中创建加密口令');
    if (!state.unlocked) throw new Error('密钥已锁定，请先解锁');
  }

  const ids = Array.isArray(backendIds) && backendIds.length
    ? backendIds
    : (backendId ? [backendId] : ['local']);
  const selectedBackends = ids.map((id) => getBackend(id)).filter(Boolean);
  if (!selectedBackends.length) throw new Error('请至少选择一个存储后端');
  for (const backend of selectedBackends) {
    const adapter = createAdapter(backend);
    await adapter.auth();
  }
  const backend = selectedBackends[0];

  running = true;
  stopRequested = false;
  publish();

  const settings = getSettings();
  let success = 0;
  let failed = 0;

  for (const item of pending) {
    if (stopRequested) {
      updateItem(item, { status: 'queued', phase: '已停止，等待下次开始' });
      continue;
    }
    currentItemId = item.id;
    updateItem(item, {
      status: 'processing',
      phase: '准备中…',
      progress: 0,
      error: null
    });

    try {
      const media = await sliceAndStore(item.file, {
        mode,
        encrypted,
        segmentSizeMB: settings.segmentSizeMB,
        segmentSizeMinMB: settings.segmentSizeMinMB,
        segmentSizeMaxMB: settings.segmentSizeMaxMB,
        hlsDuration: settings.hlsDuration,
        hlsDurationMin: settings.hlsDurationMin,
        hlsDurationMax: settings.hlsDurationMax,
        directoryName: item.directoryName || '',
        backend,
        backends: selectedBackends,
        onProgress: (progress) => {
          const overall = Math.min(99, Math.round(progress.percent));
          updateItem(item, {
            status: 'processing',
            phase: progress.label,
            progress: overall
          });
        }
      });

      item.mediaId = media.id;
      item.media = { id: media.id, fileName: media.fileName };
      success++;

      if (settings.autoUpload) {
        updateItem(item, {
          status: 'uploading',
          progress: 100,
          phase: '已切片，进入上传队列…'
        });
        enqueueUpload(media.id);
      } else {
        updateItem(item, {
          status: 'ready',
          progress: 100,
          phase: '切片完成，等待上传'
        });
      }
    } catch (error) {
      failed++;
      if (stopRequested) {
        updateItem(item, {
          status: 'cancelled',
          phase: '已取消',
          error: '用户取消了当前任务'
        });
        break;
      }
      updateItem(item, {
        status: 'error',
        phase: '处理失败',
        error: error.message
      });
      await log('error', 'import', `导入失败：${item.name} · ${error.message}`);
    }
  }

  currentItemId = null;
  running = false;
  publish();
  await log('info', 'import', `导入队列结束：成功 ${success}，失败 ${failed}`);
  emit('import:finished', { success, failed });
  return { success, failed };
}

export function stopImport() {
  if (!running) return;
  stopRequested = true;
  cancelSlicing();
  const item = items.find((entry) => entry.id === currentItemId);
  if (item) updateItem(item, { status: 'cancelled', phase: '已取消', error: '用户取消了当前任务' });
  publish();
}

export function isImporting() {
  return running;
}
