import { randomBytes, fromBase64, toBase64, utf8 } from '../crypto/util.js';
import { xchachaDecrypt, xchachaEncrypt } from '../crypto/xchacha.js';

/**
 * 加密素材的私密元数据（源文件名等）不直接写入 manifest。
 * 使用主密钥加密后随 manifest 一起上传；解锁后再解出原始文件名。
 */
export function sealPrivateMetadata(key, mediaId, payload) {
  const nonce = randomBytes(24);
  const plain = utf8(JSON.stringify(payload));
  const { ciphertext, tag } = xchachaEncrypt(key, plain, {
    nonce,
    aad: utf8(`${mediaId}:meta`)
  });
  return {
    v: 1,
    alg: 'xchacha20-poly1305',
    nonce: toBase64(nonce),
    tag: toBase64(tag),
    data: toBase64(ciphertext)
  };
}

export function openPrivateMetadata(key, mediaId, box) {
  if (!box?.data || !box.nonce || !box.tag) return null;
  const plain = xchachaDecrypt(
    key,
    fromBase64(box.nonce),
    fromBase64(box.data),
    fromBase64(box.tag),
    { aad: utf8(`${mediaId}:meta`) }
  );
  return JSON.parse(new TextDecoder().decode(plain));
}
