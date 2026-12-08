import { kvGet, kvSet, kvDelete } from '../db.js';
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
export const KEY_FILE_AAD_TEXT = 'zhenku:key-file:v1';
const KEY_FILE_AAD = utf8(KEY_FILE_AAD_TEXT);
const SESSION_KEY = 'zhenku_session_key';
// 固定密码模式的全局盐：绝不能修改，否则所有固定密码素材都会无法解密。
const FIXED_KEY_SALT = utf8('zhenku:fixed-key:v1');
export const KEY_MODE_RANDOM = 'random';
export const KEY_MODE_DERIVED = 'derived';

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
    mode: record?.mode || KEY_MODE_RANDOM,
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
    mode: KEY_MODE_RANDOM,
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

export async function setupSecurity(password, { mode = KEY_MODE_RANDOM } = {}) {
  if (record) throw new Error('密钥已初始化，请直接解锁或修改口令');
  assertPassword(password);
  if (mode === KEY_MODE_DERIVED) {
    const masterKey = await deriveFixedKey(password);
    const state = await persistDerivedRecord(masterKey, password);
    await log('info', 'security', '已创建固定密码主密钥');
    return state;
  }
  const masterKey = randomBytes(32);
  const state = await persistRecord(masterKey, password);
  await log('info', 'security', '已创建随机主密钥并用口令保护');
  return state;
}

/** 固定密码模式：主密钥 = PBKDF2(password, 全局固定盐)，同口令在任何设备得到同一把密钥。 */
export async function deriveFixedKey(password, iterations = KDF_ITERATIONS) {
  assertPassword(password);
  return deriveKek(password, FIXED_KEY_SALT, iterations);
}

async function persistDerivedRecord(masterKey, password, options = {}) {
  const now = new Date().toISOString();
  const iterations = options.iterations || KDF_ITERATIONS;
  record = {
    version: 2,
    mode: KEY_MODE_DERIVED,
    kdf: KDF_ID,
    iterations,
    salt: toBase64(FIXED_KEY_SALT),
    fingerprint: fingerprintOf(masterKey),
    imported: false,
    createdAt: options.createdAt || now,
    updatedAt: now
  };
  await kvSet('security', record);
  setMemoryKey(masterKey);
  emit('security', securityState());
  return securityState();
}

/**
 * 在没有本机密钥时，用「固定密码」打开某个已加密素材：
 * 按素材记录中的 PBKDF2 迭代次数推导密钥，并校验素材指纹。
 */
export async function setupDerivedForManifest(password, manifest) {
  assertPassword(password);
  const expected = manifest?.cipher?.keyFingerprint || null;
  const iterations = Number(manifest?.cipher?.iterations) || KDF_ITERATIONS;
  const masterKey = await deriveFixedKey(password, iterations);
  if (expected && fingerprintOf(masterKey) !== expected) {
    const error = new Error(
      '口令与该素材不匹配。该素材可能不是固定密码模式加密的，或密码不正确；请改用“导入备份密钥”。'
    );
    error.code = 'FIXED_KEY_MISMATCH';
    throw error;
  }
  if (record?.fingerprint && record.fingerprint !== fingerprintOf(masterKey)) {
    const error = new Error('本机已有不同密钥，不能直接覆盖；请使用“导入备份密钥”并确认替换。');
    error.code = 'KEY_MISMATCH';
    throw error;
  }
  const state = await persistDerivedRecord(masterKey, password, { iterations });
  await log('info', 'security', '已按固定密码保存本机密钥');
  return state;
}

export async function setupWithImportedKey(password, masterKey) {
  if (record) throw new Error('密钥已初始化，请使用修改口令');
  assertPassword(password);
  if (!(masterKey instanceof Uint8Array) || masterKey.length !== 32) throw new Error('密钥格式不正确');
  const state = await persistRecord(masterKey, password, { imported: true });
  await log('info', 'security', '已导入主密钥并用新口令保护');
  return state;
}

export async function unlock(password) {
  if (!record) throw new Error('尚未设置密钥，请先在设置中创建');
  if ((record.mode || KEY_MODE_RANDOM) === KEY_MODE_DERIVED) {
    const masterKey = await deriveFixedKey(password, record.iterations || KDF_ITERATIONS);
    if (masterKey.length !== 32 || fingerprintOf(masterKey) !== record.fingerprint) {
      throw new Error('口令错误');
    }
    setMemoryKey(masterKey);
    emit('security', securityState());
    await log('info', 'security', '已解锁固定密码主密钥');
    return securityState();
  }
  if (!record.wrapped) throw new Error('密钥记录缺少封装信息');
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
  emit('security', securityState());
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
  if (!record) throw new Error('尚未设置密钥');
  if ((record.mode || KEY_MODE_RANDOM) === KEY_MODE_DERIVED) {
    const error = new Error(
      '固定密码模式下，口令就是主密钥；直接修改口令会导致已有加密素材无法解密。请先“转换为随机密钥”，再修改口令。'
    );
    error.code = 'FIXED_MODE';
    throw error;
  }
  if (!record.wrapped) throw new Error('密钥记录缺少封装信息');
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

/** 校验当前口令并取出当前主密钥（随机/固定两种模式都支持）。 */
async function currentKeyFromPassword(password) {
  if (!record) throw new Error('尚未设置密钥');
  if ((record.mode || KEY_MODE_RANDOM) === KEY_MODE_DERIVED) {
    const key = await deriveFixedKey(password, record.iterations || KDF_ITERATIONS);
    if (fingerprintOf(key) !== record.fingerprint) throw new Error('当前口令错误');
    return key;
  }
  if (!record.wrapped) throw new Error('密钥记录缺少封装信息');
  const salt = fromBase64(record.salt);
  const kek = await deriveKek(password, salt, record.iterations || KDF_ITERATIONS);
  let key;
  try {
    key = xchachaDecrypt(
      kek,
      fromBase64(record.wrapped.nonce),
      fromBase64(record.wrapped.ciphertext),
      fromBase64(record.wrapped.tag),
      { aad: KEY_WRAP_AAD }
    );
  } catch {
    throw new Error('当前口令错误');
  }
  if (key.length !== 32 || fingerprintOf(key) !== record.fingerprint) throw new Error('当前口令错误');
  return key;
}

/**
 * 修改密钥模式 / 口令。
 *
 * - 目标“随机密钥”：保留当前主密钥，只用新口令重新包装；已有加密素材仍可解密。
 * - 目标“固定密码”：用新口令派生新的主密钥；如果新密钥与当前密钥不同，已有素材将无法解密，除非重新导入旧密钥。
 */
export async function changeKeyMode(currentPassword, newPassword, targetMode) {
  assertPassword(newPassword);
  if (!record) throw new Error('尚未设置密钥');
  if (targetMode !== KEY_MODE_RANDOM && targetMode !== KEY_MODE_DERIVED) {
    throw new Error('未知的密钥模式');
  }
  const currentMode = record.mode || KEY_MODE_RANDOM;
  const currentKey = await currentKeyFromPassword(currentPassword);

  if (targetMode === KEY_MODE_DERIVED) {
    // 固定密码 → 固定密码时沿用原迭代次数，保证相同口令得到相同密钥。
    const iterations = currentMode === KEY_MODE_DERIVED
      ? (record.iterations || KDF_ITERATIONS)
      : KDF_ITERATIONS;
    const newKey = await deriveFixedKey(newPassword, iterations);
    const keyChanged = fingerprintOf(newKey) !== record.fingerprint;
    const state = await persistDerivedRecord(newKey, newPassword, {
      iterations,
      createdAt: record.createdAt
    });
    await log(
      'warn',
      'security',
      keyChanged ? '已切换为固定密码主密钥（旧素材需要旧密钥）' : '已更新固定密码密钥'
    );
    return { state, keyChanged, mode: KEY_MODE_DERIVED };
  }

  // 目标随机密钥：当前主密钥保持不变，已有素材不受影响。
  const state = await persistRecord(currentKey, newPassword, {
    createdAt: record.createdAt,
    imported: record.imported
  });
  await log('info', 'security', '已切换为随机密钥模式（主密钥保持不变）');
  return { state, keyChanged: false, mode: KEY_MODE_RANDOM };
}

/**
 * 固定密码 → 随机密钥的安全转换：主密钥保持不变，只用新口令重新包装。
 * 已有素材仍可解密；转换后换设备必须导入密钥文件，但可以自由修改口令。
 */
export async function convertToRandomKey(newPassword, currentPassword = null) {
  assertPassword(newPassword);
  if (!record) throw new Error('尚未设置密钥');
  let key = memoryKey;
  if (!key) {
    if (!currentPassword) throw new Error('请先解锁主密钥，或输入当前固定密码');
    const iterations = record.iterations || KDF_ITERATIONS;
    key = await deriveFixedKey(currentPassword, iterations);
    if (fingerprintOf(key) !== record.fingerprint) throw new Error('当前固定密码错误');
  }
  const state = await persistRecord(key, newPassword, {
    createdAt: record?.createdAt,
    imported: record?.imported
  });
  await log('info', 'security', '已从固定密码模式转换为随机密钥模式（主密钥保持不变）');
  return state;
}

export async function importMasterKey(rawKey, password = null, { replace = false } = {}) {
  if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32) throw new Error('密钥必须为 32 字节');
  const newFingerprint = fingerprintOf(rawKey);
  if (record?.fingerprint && record.fingerprint !== newFingerprint && !replace) {
    const error = new Error(
      `本机已有密钥（指纹 ${record.fingerprint}），与导入密钥（${newFingerprint}）不同。` +
        '导入会替换本机密钥；本机现有加密素材之后需要重新导入原密钥才能解密。'
    );
    error.code = 'KEY_MISMATCH';
    error.currentFingerprint = record.fingerprint;
    error.importedFingerprint = newFingerprint;
    throw error;
  }
  if (password) return persistRecord(rawKey, password, { imported: true });
  if (replace) {
    // 替换成另一把密钥且未设置新口令：清掉本机旧记录，避免刷新后又回到旧密钥。
    record = null;
    try { await kvDelete('security'); } catch { /* ignore */ }
  }
  setMemoryKey(rawKey);
  emit('security', securityState());
  await log('warn', 'security', '已导入备份密钥（仅本次会话有效）');
  return securityState();
}

/**
 * 导出备份密钥。传入口令时，主密钥会用该口令派生的 KEK 封装后再写文件，
 * 这样即使密钥文件泄露，攻击者仍需口令才能得到主密钥。
 */
export async function exportKeyDocument(password = null) {
  if (!memoryKey) throw new Error('请先解锁密钥');
  const fingerprint = fingerprintOf(memoryKey);
  const base = {
    app: 'zhenku',
    kind: 'master-key',
    version: 2,
    algorithm: 'xchacha20-poly1305',
    fingerprint,
    keyMode: record?.mode || KEY_MODE_RANDOM,
    exportedAt: new Date().toISOString(),
    warning: '此文件等同于媒体解密权限，请离线保存，切勿上传到任何存储后端。'
  };

  if (!password) {
    return {
      ...base,
      protection: { type: 'none' },
      key: toBase64(memoryKey)
    };
  }

  assertPassword(password);
  const salt = randomBytes(16);
  const kek = await deriveKek(password, salt, KDF_ITERATIONS);
  const wrapped = xchachaEncrypt(kek, memoryKey, { aad: KEY_FILE_AAD });
  return {
    ...base,
    protection: {
      type: 'password',
      kdf: KDF_ID,
      iterations: KDF_ITERATIONS,
      salt: toBase64(salt),
      nonce: toBase64(wrapped.nonce),
      ciphertext: toBase64(wrapped.ciphertext),
      tag: toBase64(wrapped.tag)
    }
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
  const protection = data.protection || (data.key ? { type: 'none' } : null);
  if (!protection) throw new Error('密钥文件缺少密钥保护信息');
  const exportedAt = data.exportedAt;

  if (protection.type === 'password') {
    if (!protection.salt || !protection.nonce || !protection.ciphertext || !protection.tag) {
      throw new Error('受口令保护的密钥文件字段不完整');
    }
    return {
      protected: true,
      protection,
      fingerprint: data.fingerprint || null,
      exportedAt
    };
  }

  const key = fromBase64(data.key || '');
  if (key.length !== 32) throw new Error('密钥长度不正确');
  const fingerprint = fingerprintOf(key);
  if (data.fingerprint && data.fingerprint !== fingerprint) {
    throw new Error('密钥文件指纹与内容不匹配，文件可能已损坏或被篡改');
  }
  return { protected: false, key, fingerprint, exportedAt };
}

/** 用文件口令解开受保护的密钥文件，返回 32 字节主密钥。 */
export async function decryptKeyDocument(parsed, password) {
  if (!parsed?.protected) {
    if (!(parsed?.key instanceof Uint8Array) || parsed.key.length !== 32) {
      throw new Error('密钥文件格式不正确');
    }
    return parsed.key;
  }
  if (!password) throw new Error('该密钥文件受口令保护，请输入文件口令');
  const protection = parsed.protection;
  const kek = await deriveKek(
    password,
    fromBase64(protection.salt),
    protection.iterations || KDF_ITERATIONS
  );
  let key;
  try {
    key = xchachaDecrypt(
      kek,
      fromBase64(protection.nonce),
      fromBase64(protection.ciphertext),
      fromBase64(protection.tag),
      { aad: KEY_FILE_AAD }
    );
  } catch {
    throw new Error('密钥文件口令错误，或文件已损坏');
  }
  if (key.length !== 32) throw new Error('密钥长度不正确');
  const fingerprint = fingerprintOf(key);
  if (parsed.fingerprint && parsed.fingerprint !== fingerprint) {
    throw new Error('密钥文件指纹校验失败，文件可能已被篡改');
  }
  return key;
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
    mode: record?.mode || KEY_MODE_RANDOM,
    keyFingerprint: fingerprintOf(key)
  };
}
