/**
 * IndexedDB 持久层。
 *
 * stores:
 *  - kv      键值配置（设置、密钥记录、后端列表）
 *  - media   媒体元数据 + manifest
 *  - blobs   分片 / 索引 / 缩略图二进制（按后端命名空间隔离）
 *  - cache   加密分片读取缓存（不落明文）
 *  - logs    脱敏操作日志（自增 ID）
 */

const DB_NAME = 'zhenku';
const DB_VERSION = 1;
let dbPromise = null;

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('media')) {
        const store = db.createObjectStore('media', { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt');
        store.createIndex('status', 'status');
      }
      if (!db.objectStoreNames.contains('blobs')) {
        const store = db.createObjectStore('blobs', { keyPath: 'key' });
        store.createIndex('createdAt', 'createdAt');
        store.createIndex('backendId', 'backendId');
      }
      if (!db.objectStoreNames.contains('cache')) {
        const store = db.createObjectStore('cache', { keyPath: 'key' });
        store.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('logs')) {
        const store = db.createObjectStore('logs', { keyPath: 'id', autoIncrement: true });
        store.createIndex('time', 'time');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地数据库'));
  });
  return dbPromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('数据库事务已中止'));
  });
}

export async function dbGet(store, key) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readonly');
  return requestToPromise(tx.objectStore(store).get(key));
}

export async function dbPut(store, value) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readwrite');
  const result = requestToPromise(tx.objectStore(store).put(value));
  await transactionDone(tx);
  return result;
}

/**
 * 仅当记录已存在时更新；查询与写入在同一事务内完成，避免删除/写入竞态。
 * 返回是否实际写入。
 */
export async function dbPutIfExists(store, key, value) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readwrite');
  const objectStore = tx.objectStore(store);
  let existed = false;
  const request = objectStore.get(key);
  request.onsuccess = () => {
    if (request.result !== undefined) {
      existed = true;
      objectStore.put(value);
    }
  };
  await transactionDone(tx);
  return existed;
}

export async function dbAdd(store, value) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readwrite');
  const result = requestToPromise(tx.objectStore(store).add(value));
  await transactionDone(tx);
  return result;
}

export async function dbDelete(store, key) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readwrite');
  requestToPromise(tx.objectStore(store).delete(key)).catch(() => {});
  await transactionDone(tx);
}

export async function dbAll(store) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readonly');
  return requestToPromise(tx.objectStore(store).getAll());
}

export async function dbAllKeys(store) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readonly');
  return requestToPromise(tx.objectStore(store).getAllKeys());
}

export async function dbClear(store) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readwrite');
  requestToPromise(tx.objectStore(store).clear()).catch(() => {});
  await transactionDone(tx);
}

export async function dbCount(store) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readonly');
  return requestToPromise(tx.objectStore(store).count());
}

/**
 * 只统计记录里的 size 字段，避免调用 dbAll 把全部分片 Blob 一次性读入内存。
 */
export async function dbUsage(store) {
  const db = await openDatabase();
  const tx = db.transaction(store, 'readonly');
  return new Promise((resolve, reject) => {
    let total = 0;
    const request = tx.objectStore(store).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(total);
        return;
      }
      total += Number(cursor.value?.size) || 0;
      cursor.continue();
    };
    request.onerror = () => reject(request.error || new Error('无法统计本地存储占用'));
  });
}

/* ---------------- kv helpers ---------------- */

export async function kvGet(key, fallback = null) {
  const record = await dbGet('kv', key);
  return record ? record.value : fallback;
}

export async function kvSet(key, value) {
  return dbPut('kv', { key, value, updatedAt: new Date().toISOString() });
}

export async function kvDelete(key) {
  return dbDelete('kv', key);
}

/* ---------------- blob helpers ---------------- */

export function segmentKey(scope, mediaId, index) {
  return `${scope}::${mediaId}::seg::${index}`;
}

export function manifestKey(scope, mediaId) {
  return `${scope}::${mediaId}::manifest`;
}

export function posterKey(scope, mediaId) {
  return `${scope}::${mediaId}::poster`;
}

export function mediaPrefix(scope, mediaId) {
  return `${scope}::${mediaId}::`;
}

export async function putBlob(key, blob, meta = {}) {
  return dbPut('blobs', {
    key,
    blob,
    size: blob.size || 0,
    type: blob.type || 'application/octet-stream',
    backendId: meta.backendId || key.split('::')[0],
    mediaId: meta.mediaId || key.split('::')[1] || '',
    createdAt: meta.createdAt || new Date().toISOString()
  });
}

export async function getBlob(key) {
  const record = await dbGet('blobs', key);
  return record ? record.blob : null;
}

export async function getBlobRecord(key) {
  return dbGet('blobs', key);
}

export async function deleteBlob(key) {
  return dbDelete('blobs', key);
}

export async function listBlobsByPrefix(prefix) {
  const keys = await dbAllKeys('blobs');
  const matched = keys.filter((key) => String(key).startsWith(prefix));
  const records = [];
  for (const key of matched) {
    const record = await dbGet('blobs', key);
    if (record) records.push(record);
  }
  return records;
}

export async function deleteBlobsByPrefix(prefix) {
  const keys = await dbAllKeys('blobs');
  const matched = keys.filter((key) => String(key).startsWith(prefix));
  await Promise.all(matched.map((key) => dbDelete('blobs', key)));
  return matched.length;
}

export async function blobUsageByPrefix(prefix) {
  const records = await listBlobsByPrefix(prefix);
  return records.reduce((sum, record) => sum + (record.size || 0), 0);
}
