import { kvGet, kvSet } from '../db.js';
import { emit } from '../bus.js';
import { log } from './logs.js';
import { getSettings } from './settings.js';
import { deriveKek, KDF_ITERATIONS, KDF_ID } from '../crypto/kdf.js';
import { xchachaEncrypt, xchachaDecrypt } from '../crypto/xchacha.js';
import {
  randomBytes,
  toBase64,
  fromBase64,
  utf8,
  fingerprintOf
} from '../crypto/util.js';

const KEY_WRAP_AAD = utf8('zhenku:key-wrap:v1');
const SESSION_KEY = 'zhenku_session_key';

let record = null;
let memoryKey = null;

export async function initSecurity() {
  record = (await kvGet('security', null)) || null;
  if (!record) return securityState();
  const settings = getSettings();
  if (settings.rememberSession) {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (raw) {
        const candidate = fromBase64(raw);
        if (candidate.length === 32 && fingerprintOf(candidate) === record.fingerprint) memoryKey = candidate;
      }
    } catch {
      /* sessionStorage 不可用时忽略 */
    }
  }
  return securityState();
}

export function securityState() {
  return {
    configured: Boolean(record),
    unlocked: Boolean(memoryKey),
    fingerprint: record?.fingerprint || (memoryKey ? fingerprintOf(memoryKey) : null),
    imported: Boolean(record?.imported),
    kdf: record?.kdf || KDF_ID,
    iterations: record?.iterations || KDF_ITERATIONS,
    createdAt: record?.createdAt || null,
    updatedAt: record?.updatedAt || null
  };
}

export function getMasterKey() {
  return memoryKey;
}

export function requireMasterKey() {
  if (!memoryKey) throw new Error('素材已加密，请先解锁密钥');
  return memoryKey;
}

export function isUnlocked() {
  return Boolean(memoryKey);
}

export function isConfigured() {
  return Boolean(record);
}

export function fingerprint() {
  return memoryKey ? fingerprintOf(memoryKey) : record?.fingerprint || null;
}

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < 6) {
    throw new Error('口令至少需要 6 个字符');
  }
}

async function wrapMasterKey(masterKey, password, salt) {
  const kek = await deriveKek(password, salt, KDF_ITERATIONS);
  const wrapped = xchachaEncrypt(kek, masterKey, { aad: KEY_WRAP_AAD });
  return {
    nonce: toBase64(wrapped.nonce),
    ciphertext: toBase64(wrapped.ciphertext),
    tag: toBase64(wrapped.tag)
  };
}

async function persistRecord(masterKey, password, options = {}) {
  const salt = randomBytes(16);
  const wrapped = await wrapMasterKey(masterKey, password, salt);
  const now = new Date().toISOString();
  record = {
    version: 1,
    kdf: KDF_ID,
    iterations: KDF_ITERATIONS,
    salt: toBase64(salt),
    wrapped,
    fingerprint: fingerprintOf(masterKey),
    imported: Boolean(options.imported),
    createdAt: options.createdAt || now,
    updatedAt: now
  };
  await kvSet('security', record);
  setMemoryKey(masterKey);
  emit('security', securityState());
  return securityState();
}

export async function setupSecurity(password) {
  if (record?.wrapped) throw new Error('密钥已初始化，请直接解锁或修改口令');
  assertPassword(password);
  const masterKey = randomBytes(32);
  const state = await persistRecord(masterKey, password);
  await log('info', 'security', '已创建主密钥并用口令保护');
  return state;
}

export async function setupWithImportedKey(password, masterKey) {
  if (record?.wrapped) throw new Error('密钥已初始化，请使用修改口令');
  assertPassword(password);
  if (!(masterKey instanceof Uint8Array) || masterKey.length !== 32) throw new Error('密钥格式不正确');
  const state = await persistRecord(masterKey, password, { imported: true });
  await log('info', 'security', '已导入主密钥并用新口令保护');
  return state;
}

export async function unlock(password) {
  if (!record?.wrapped) throw new Error('尚未设置密钥，请先在设置中创建');
  const salt = fromBase64(record.salt);
  const kek = await deriveKek(password, salt, record.iterations || KDF_ITERATIONS);
  let masterKey;
  try {
    masterKey = xchachaDecrypt(
      kek,
      fromBase64(record.wrapped.nonce),
      fromBase64(record.wrapped.ciphertext),
      fromBase64(record.wrapped.tag),
      { aad: KEY_WRAP_AAD }
    );
  } catch {
    throw new Error('口令错误，或密钥记录已损坏');
  }
  if (masterKey.length !== 32 || fingerprintOf(masterKey) !== record.fingerprint) {
    throw new Error('密钥指纹不匹配，请检查口令或导入备份密钥');
  }
  setMemoryKey(masterKey);
  await log('info', 'security', '已解锁主密钥');
  return securityState();
}

export function lock() {
  memoryKey = null;
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
  emit('security', securityState());
  log('info', 'security', '已锁定主密钥').catch(() => {});
}

/** 让 sessionStorage 的“本标签页记住”状态与设置保持一致。 */
export async function syncSessionStorage() {
  try {
    if (getSettings().rememberSession && memoryKey) {
      sessionStorage.setItem(SESSION_KEY, toBase64(memoryKey));
    } else if (!getSettings().rememberSession || !memoryKey) {
      sessionStorage.removeItem(SESSION_KEY);
    }
  } catch {
    /* sessionStorage 不可用时忽略 */
  }
}

function setMemoryKey(key) {
  memoryKey = key;
  const settings = getSettings();
  try {
    if (settings.rememberSession && key) {
      sessionStorage.setItem(SESSION_KEY, toBase64(key));
    } else {
      sessionStorage.removeItem(SESSION_KEY);
    }
  } catch {
    /* ignore */
  }
}

export async function changePassword(oldPassword, newPassword) {
  assertPassword(newPassword);
  if (!record?.wrapped) throw new Error('尚未设置密钥');
  let masterKey;
  try {
    const salt = fromBase64(record.salt);
    const kek = await deriveKek(oldPassword, salt, record.iterations || KDF_ITERATIONS);
    masterKey = xchachaDecrypt(
      kek,
      fromBase64(record.wrapped.nonce),
      fromBase64(record.wrapped.ciphertext),
      fromBase64(record.wrapped.tag),
      { aad: KEY_WRAP_AAD }
    );
  } catch {
    throw new Error('原口令不正确');
  }
  const state = await persistRecord(masterKey, newPassword, { createdAt: record.createdAt, imported: record.imported });
  await log('info', 'security', '已更新密钥保护口令');
  return state;
}

export async function importMasterKey(rawKey, password = null) {
  if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32) throw new Error('密钥必须为 32 字节');
  const newFingerprint = fingerprintOf(rawKey);
  if (record?.fingerprint && record.fingerprint !== newFingerprint) {
    throw new Error(`密钥指纹不匹配：当前 ${record.fingerprint}，导入 ${newFingerprint}`);
  }
  if (password) return persistRecord(rawKey, password, { imported: true });
  setMemoryKey(rawKey);
  emit('security', securityState());
  await log('warn', 'security', '已导入备份密钥（仅本次会话有效）');
  return securityState();
}

export function exportKeyDocument() {
  if (!memoryKey) throw new Error('请先解锁密钥');
  return {
    app: 'zhenku',
    kind: 'master-key',
    version: 1,
    algorithm: 'xchacha20-poly1305',
    key: toBase64(memoryKey),
    fingerprint: fingerprintOf(memoryKey),
    exportedAt: new Date().toISOString(),
    warning: '此文件等同于媒体解密权限，请离线保存，切勿上传到任何存储后端。'
  };
}

export function parseKeyDocument(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('密钥文件不是合法 JSON');
  }
  if (data.app !== 'zhenku' || data.kind !== 'master-key') throw new Error('不是帧库密钥文件');
  const key = fromBase64(data.key || '');
  if (key.length !== 32) throw new Error('密钥长度不正确');
  return { key, fingerprint: data.fingerprint || fingerprintOf(key), exportedAt: data.exportedAt };
}

export function checkManifestFingerprint(manifest) {
  const expected = manifest?.cipher?.keyFingerprint;
  if (!expected) return true;
  const actual = fingerprint();
  return !actual || actual === expected;
}

export function manifestCipherInfo(key, salt) {
  return {
    algorithm: 'xchacha20-poly1305',
    kdf: KDF_ID,
    salt: toBase64(salt || randomBytes(16)),
    iterations: record?.iterations || KDF_ITERATIONS,
    keyFingerprint: fingerprintOf(key)
  };
}
