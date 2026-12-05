/**
 * 口令派生（KDF）。
 *
 * PRD 设计为 Argon2id。浏览器 Web Crypto 不提供 Argon2id，纯 JS 实现又会
 * 阻塞主线程；本 Demo 使用 PBKDF2-SHA256（OWASP 建议迭代次数）作为等价
 * 的可运行替身，并在 manifest 中显式记录真实算法，便于后续替换为
 * argon2-wasm / libsodium 时保持索引向前兼容。
 */

export const KDF_ID = 'pbkdf2-sha256';
export const KDF_ITERATIONS = 210000;

export async function deriveKek(password, salt, iterations = KDF_ITERATIONS) {
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: Number(iterations), hash: 'SHA-256' },
    base,
    256
  );
  return new Uint8Array(bits);
}
