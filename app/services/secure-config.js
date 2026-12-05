import { kvGet, kvSet } from '../db.js';
import { fromBase64, toBase64, utf8 } from '../crypto/util.js';

const KEY_ID = 'device-crypto-key';
const PREFIX = 'enc:v1:';
let keyPromise = null;
let available = true;

async function getKey() {
  if (!available) return null;
  if (keyPromise) return keyPromise;
  keyPromise = (async () => {
    try {
      const stored = await kvGet(KEY_ID, null);
      if (stored?.key) return stored.key;
      if (!globalThis.crypto?.subtle) {
        available = false;
        return null;
      }
      const key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      await kvSet(KEY_ID, { key, createdAt: new Date().toISOString() });
      return key;
    } catch (error) {
      available = false;
      console.warn('[zhenku] 设备密钥不可用，云端凭据将保持明文存储', error);
      return null;
    }
  })();
  return keyPromise;
}

export function isSecretEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** 用不可导出的设备密钥加密云端凭据；浏览器不支持时回退明文，保证功能可用。 */
export async function encryptSecret(value) {
  if (value === undefined || value === null || value === '') return value;
  if (isSecretEncrypted(value)) return value;
  const key = await getKey();
  if (!key) return value;
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      utf8(String(value))
    );
    return `${PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(ciphertext))}`;
  } catch (error) {
    console.warn('[zhenku] 云端凭据加密失败，保留明文', error);
    return value;
  }
}

/** 解密设备凭据；旧版明文原样返回。 */
export async function decryptSecret(value) {
  if (value === undefined || value === null || value === '') return value;
  if (!isSecretEncrypted(value)) return value;
  const key = await getKey();
  if (!key) return '';
  try {
    const [ivPart, dataPart] = String(value).slice(PREFIX.length).split(':');
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(ivPart) },
      key,
      fromBase64(dataPart)
    );
    return new TextDecoder().decode(plain);
  } catch {
    console.warn('[zhenku] 云端凭据解密失败，请重新填写该后端的凭据');
    return '';
  }
}
