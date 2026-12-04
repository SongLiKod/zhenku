import { xchachaEncrypt } from '../crypto/xchacha.js';
import { randomBytes, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';

/**
 * 无损字节分片：读取源文件的一段原始字节，计算 SHA-256，可选加密。
 * 不重编码、不改变音视频码流；重组后与源文件逐字节一致。
 *
 * Web 端无法调用 ffmpeg 做容器级 stream copy，因此这里使用字节级无损分片，
 * 播放/还原时按索引重组。桌面/移动端可以把同一个 manifest 模型换成 FFmpeg 引擎。
 */
export async function* createSegments(file, options) {
  const {
    mediaId,
    chunkSizeBytes,
    encrypted = false,
    key = null,
    durationSec = 0,
    onPhase = () => {}
  } = options;

  if (!file || !file.size) throw new Error('源文件为空，无法切片');
  if (encrypted && (!key || key.length !== 32)) throw new Error('加密分片缺少有效密钥');

  const total = Math.max(1, Math.ceil(file.size / chunkSizeBytes));
  for (let index = 0; index < total; index++) {
    const startByte = index * chunkSizeBytes;
    const endByte = Math.min(file.size, startByte + chunkSizeBytes);
    onPhase({ phase: 'reading', index, total });
    const buffer = await file.slice(startByte, endByte).arrayBuffer();
    const plain = new Uint8Array(buffer);

    onPhase({ phase: 'hashing', index, total });
    const digest = await sha256Bytes(plain);

    const startSec = durationSec ? (durationSec * startByte) / file.size : 0;
    const endSec = durationSec ? (durationSec * endByte) / file.size : 0;
    const base = {
      index,
      total,
      sizeBytes: plain.length,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      sha256: toBase64(digest)
    };

    if (encrypted) {
      onPhase({ phase: 'encrypting', index, total });
      const nonce = randomBytes(24);
      const aad = utf8(`${mediaId}:${index}`);
      const { ciphertext, tag } = xchachaEncrypt(key, plain, { nonce, aad });
      yield {
        ...base,
        encrypted: true,
        nonce,
        tag,
        data: ciphertext
      };
    } else {
      yield {
        ...base,
        encrypted: false,
        data: plain
      };
    }
  }
}
