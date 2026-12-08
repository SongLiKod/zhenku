import { xchachaEncrypt } from '../crypto/xchacha.js';
import { randomBytes, sha256Bytes, toBase64, utf8 } from '../crypto/util.js';

/**
 * 无损字节分片：读取源文件的一段原始字节，计算 SHA-256，可选加密。
 * 不重编码、不改变音视频码流；重组后与源文件逐字节一致。
 *
 * Web 端无法调用 ffmpeg 做容器级 stream copy，因此这里使用字节级无损分片，
 * 播放/还原时按索引重组。桌面/移动端可以把同一个 manifest 模型换成 FFmpeg 引擎。
 *
 * chunkSizeMinBytes / chunkSizeMaxBytes 用于随机分片：每个分片在范围内取随机大小，
 * durationRangeSec 存在时（模式 B）按随机目标时长反推字节数，再夹在大小范围内。
 */
export async function* createSegments(file, options) {
  const {
    mediaId,
    chunkSizeBytes,
    chunkSizeMinBytes,
    chunkSizeMaxBytes,
    encrypted = false,
    key = null,
    durationSec = 0,
    durationRangeSec = null,
    onPhase = () => {}
  } = options;

  if (!file || !file.size) throw new Error('源文件为空，无法切片');
  if (encrypted && (!key || key.length !== 32)) throw new Error('加密分片缺少有效密钥');

  const fallback = Math.max(1, Number(chunkSizeBytes) || 8 * 1024 * 1024);
  const minBytes = Math.max(1, Number(chunkSizeMinBytes) || fallback);
  const maxBytes = Math.max(minBytes, Number(chunkSizeMaxBytes) || fallback);
  const hasDurationRange = Boolean(durationRangeSec && Number(durationRangeSec.max) > 0);
  const durationMin = Math.max(1, Number(durationRangeSec?.min) || 0);
  const durationMax = Math.max(durationMin, Number(durationRangeSec?.max) || durationMin);
  const useDuration = hasDurationRange && durationSec > 0;

  // 先生成每个分片的字节数，保证：
  //   1. 总和精确等于 file.size；
  //   2. 除最后一片外，所有分片都落在 [minBytes, maxBytes]；
  //   3. 当 maxBytes 远大于文件大小时，仍然拆成多个随机分片，而不是一片吞掉整个文件。
  const sizes = [];
  let remaining = file.size;
  while (remaining > 0) {
    // 模式 A：剩余不足一个下限时只能作为最后一片（允许小于下限）。
    // 模式 B 以时长为主，不能因为剩余小于大小下限就把整段剩余一次性塞进最后一片，
    // 否则最后一个分片的时分会明显超出时长上限。
    if (!useDuration && remaining <= minBytes) {
      sizes.push(remaining);
      break;
    }
    let size;
    if (useDuration) {
      // HLS 模式以时长范围为主：先按码率把目标时长换算成字节数。
      // 大小下限可能和时长范围冲突（例如低码率视频 4 秒小于 5MB），此时优先保证时长随机，
      // 只保留大小上限作为上传安全限制，否则所有分片都会被夹成同一个大小。
      const durationFromBytes = (bytes) => (durationSec > 0 ? (bytes / file.size) * durationSec : 0);
      const maxDurationBySize = durationFromBytes(maxBytes);
      let upper = durationMax;
      if (maxDurationBySize > 0) upper = Math.min(upper, maxDurationBySize);
      upper = Math.max(0.5, upper);
      let lower = Math.min(durationMin, upper);
      if (upper < durationMin) {
        // 即使把分片撑到大小上限也达不到时长下限时，在上限附近随机，避免固定时长。
        lower = Math.max(0.5, upper * 0.7);
      }
      const target = lower + Math.random() * Math.max(0, upper - lower);
      size = Math.round((file.size * target) / durationSec);
      size = Math.max(1, Math.min(maxBytes, size));
      // 剩余不足以再切出一个完整分片时，直接把剩余作为最后一片。
      if (size >= remaining) {
        sizes.push(remaining);
        break;
      }
    } else {
      // 尽量给最后一片留下至少 minBytes；剩余不足 2*min 时只留出非空的尾巴。
      const drawMax = remaining >= minBytes * 2
        ? Math.min(maxBytes, remaining - minBytes)
        : Math.min(maxBytes, remaining - 1);
      const drawMin = Math.min(minBytes, drawMax);
      size = drawMin + Math.floor(Math.random() * (drawMax - drawMin + 1));
    }
    size = Math.max(1, Math.min(size, remaining));
    sizes.push(size);
    remaining -= size;
  }
  if (!sizes.length) sizes.push(file.size);
  const total = sizes.length;

  let offset = 0;
  for (let index = 0; index < total; index++) {
    const startByte = offset;
    const endByte = Math.min(file.size, startByte + sizes[index]);
    offset = endByte;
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
