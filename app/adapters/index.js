import { deleteBlob, getBlob, getBlobRecord, listBlobsByPrefix, putBlob } from '../db.js';
import { sleep } from '../utils.js';
import { getSettings } from '../services/settings.js';

/**
 * 统一存储适配器接口（PRD 5.4.2）。
 * 具体后端只负责最小原语：授权、上传、下载、列举、删除、存在性、地址解析。
 * 分片命名与索引组织由上层业务负责，因此切换后端不需要改业务层。
 */
class BaseAdapter {
  constructor(backend) {
    this.backend = backend;
    this.id = backend.id;
    this.type = backend.type;
  }

  async latency() {
    const settings = getSettings();
    if (!settings.simulateLatency) return 0;
    const max = this.type === 'yike' ? 260 : 40;
    const base = this.type === 'yike' ? 90 : 8;
    return base + Math.random() * max;
  }

  async auth() {
    return { ok: true };
  }

  async mkdir() {
    return true;
  }

  async testConnection() {
    await sleep(await this.latency());
    return { ok: true, message: '连接正常' };
  }

  async upload(key, blob) {
    await sleep(await this.latency());
    await putBlob(key, blob, { backendId: this.id });
    return { key, size: blob.size };
  }

  async download(key) {
    const blob = await getBlob(key);
    if (!blob) throw new Error(`分片不存在：${key}`);
    return blob;
  }

  async list(prefix) {
    const records = await listBlobsByPrefix(prefix);
    return records.map((record) => ({ key: record.key, size: record.size, createdAt: record.createdAt }));
  }

  async remove(key) {
    await deleteBlob(key);
  }

  async removePrefix(prefix) {
    const records = await listBlobsByPrefix(prefix);
    await Promise.all(records.map((record) => deleteBlob(record.key)));
    return records.length;
  }

  async stat(key) {
    const record = await getBlobRecord(key);
    return record ? { key: record.key, size: record.size, createdAt: record.createdAt } : null;
  }

  async getResolvedUrl(key) {
    const blob = await this.download(key);
    return URL.createObjectURL(blob);
  }
}

export class LocalAdapter extends BaseAdapter {
  async testConnection() {
    await sleep(await this.latency());
    return { ok: true, message: '本机目录可读写' };
  }
}

export class YikeAdapter extends BaseAdapter {
  async auth() {
    const token = String(this.backend.config?.token || '').trim();
    if (token.length < 4) {
      throw new Error('一刻相册适配器未配置授权令牌，请在设置 → 存储后端中补充');
    }
    return { ok: true, tokenLength: token.length };
  }

  async testConnection() {
    await sleep(await this.latency());
    try {
      await this.auth();
      return { ok: true, message: '授权令牌格式有效（演示适配器）' };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  async upload(key, blob) {
    await this.auth();
    const limit = 100 * 1024 * 1024;
    if (blob.size > limit) {
      throw new Error('单个分片超过一刻相册免费账号 100MB 上传门槛');
    }
    return super.upload(key, blob);
  }
}

const RESERVED_TYPES = new Set(['s3', 'webdav']);

export function createAdapter(backend) {
  if (!backend) throw new Error('未选择存储后端');
  if (RESERVED_TYPES.has(backend.type)) {
    throw new Error(`${backend.type.toUpperCase()} 适配器为 P2 预留，当前版本尚未启用`);
  }
  switch (backend.type) {
    case 'local':
      return new LocalAdapter(backend);
    case 'yike':
      return new YikeAdapter(backend);
    default:
      throw new Error(`未知的存储后端类型：${backend.type}`);
  }
}
