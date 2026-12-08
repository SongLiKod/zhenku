import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSegments } from '../app/core/segmenter.js';
import { xchachaDecrypt } from '../app/crypto/xchacha.js';
import { sha256Bytes, toBase64, randomBytes, utf8 } from '../app/crypto/util.js';
import { segmentFileName } from '../app/core/manifest.js';

function makeSource(size) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
  return new Blob([bytes], { type: 'application/octet-stream' });
}

async function collect(source, options) {
  const segments = [];
  for await (const segment of createSegments(source, options)) segments.push(segment);
  return segments;
}

test('plain segmentation covers the source exactly and matches SHA-256', async () => {
  const source = makeSource(1000);
  const segments = await collect(source, {
    mediaId: 'm_seg_plain',
    chunkSizeBytes: 256,
    durationSec: 12
  });

  assert.equal(segments.length, 4);
  assert.equal(segments.reduce((sum, segment) => sum + segment.sizeBytes, 0), 1000);
  assert.deepEqual(segments.map((segment) => segment.index), [0, 1, 2, 3]);
  assert.deepEqual(segments.map((segment) => segment.sizeBytes), [256, 256, 256, 232]);
  assert.equal(segments[0].startSec, 0);
  assert.equal(segments[3].endSec, 12);
  assert.equal(segments[0].encrypted, false);

  const rebuilt = new Uint8Array(await new Blob(segments.map((segment) => segment.data)).arrayBuffer());
  const expected = new Uint8Array(await source.arrayBuffer());
  assert.deepEqual(rebuilt, expected);

  for (const segment of segments) {
    assert.equal(segment.sha256, toBase64(await sha256Bytes(segment.data)));
  }
});

test('encrypted segmentation decrypts back to the original bytes', async () => {
  const source = makeSource(513);
  const key = randomBytes(32);
  const segments = await collect(source, {
    mediaId: 'm_seg_cipher',
    chunkSizeBytes: 128,
    encrypted: true,
    key,
    durationSec: 5
  });

  assert.equal(segments.length, 5);
  const parts = [];
  for (const segment of segments) {
    assert.equal(segment.encrypted, true);
    assert.equal(segment.nonce.length, 24);
    assert.equal(segment.tag.length, 16);
    const plain = xchachaDecrypt(
      key,
      segment.nonce,
      segment.data,
      segment.tag,
      { aad: utf8(`m_seg_cipher:${segment.index}`) }
    );
    assert.equal(toBase64(await sha256Bytes(plain)), segment.sha256);
    assert.equal(segment.data.length, plain.length);
    parts.push(plain);
  }
  const rebuilt = new Uint8Array(await new Blob(parts).arrayBuffer());
  const expected = new Uint8Array(await source.arrayBuffer());
  assert.deepEqual(rebuilt, expected);
});

test('encrypted segments bind to media id and index via AAD', async () => {
  const source = makeSource(64);
  const key = randomBytes(32);
  const [segment] = await collect(source, {
    mediaId: 'm_bound',
    chunkSizeBytes: 64,
    encrypted: true,
    key
  });

  assert.throws(
    () => xchachaDecrypt(key, segment.nonce, segment.data, segment.tag, { aad: utf8('m_other:0') }),
    /认证标签/
  );
  assert.throws(
    () => xchachaDecrypt(key, segment.nonce, segment.data, segment.tag, { aad: utf8('m_bound:1') }),
    /认证标签/
  );
});

test('segmentation validates inputs and empties', async () => {
  await assert.rejects(
    collect(new Blob([]), { mediaId: 'm_empty', chunkSizeBytes: 1024 }),
    /源文件为空/
  );
  await assert.rejects(
    collect(makeSource(10), { mediaId: 'm_nokey', chunkSizeBytes: 4, encrypted: true }),
    /有效密钥/
  );
  await assert.rejects(
    collect(makeSource(10), { mediaId: 'm_shortkey', chunkSizeBytes: 4, encrypted: true, key: randomBytes(16) }),
    /有效密钥/
  );
});

test('randomized segmentation stays within range and covers the source', async () => {
  const size = 4 * 1024 * 1024;
  const source = makeSource(size);
  const min = 300 * 1024;
  const max = 500 * 1024;
  const segments = await collect(source, {
    mediaId: 'm_seg_random',
    chunkSizeBytes: max,
    chunkSizeMinBytes: min,
    chunkSizeMaxBytes: max
  });

  assert.ok(segments.length >= 4);
  assert.equal(segments.reduce((sum, segment) => sum + segment.sizeBytes, 0), size);
  const body = segments.slice(0, -1).map((segment) => segment.sizeBytes);
  assert.ok(body.every((value) => value >= min && value <= max));
  assert.ok(new Set(body).size > 1, '随机分片不应全部等长');

  const rebuilt = new Uint8Array(await new Blob(segments.map((segment) => segment.data)).arrayBuffer());
  const expected = new Uint8Array(await source.arrayBuffer());
  assert.deepEqual(rebuilt, expected);
});

test('randomized HLS duration stays near the configured seconds range', async () => {
  const size = 4 * 1024 * 1024;
  const source = makeSource(size);
  const segments = await collect(source, {
    mediaId: 'm_seg_hls_random',
    chunkSizeBytes: 800 * 1024,
    chunkSizeMinBytes: 200 * 1024,
    chunkSizeMaxBytes: 800 * 1024,
    durationSec: 40,
    durationRangeSec: { min: 3, max: 5 }
  });

  assert.ok(segments.length >= 4);
  const durations = segments.slice(0, -1).map((segment) => segment.endSec - segment.startSec);
  assert.ok(durations.every((value) => value >= 2.7 && value <= 5.3));
  assert.equal(segments.reduce((sum, segment) => sum + segment.sizeBytes, 0), size);
});

test('HLS duration range wins when size lower bound would force a fixed duration', async () => {
  const size = 8 * 1024 * 1024;
  const source = makeSource(size);
  const min = 5 * 1024 * 1024;
  const segments = await collect(source, {
    mediaId: 'm_seg_hls_low_bitrate',
    chunkSizeBytes: 8 * 1024 * 1024,
    chunkSizeMinBytes: min,
    chunkSizeMaxBytes: 8 * 1024 * 1024,
    durationSec: 24,
    durationRangeSec: { min: 4, max: 8 }
  });

  assert.ok(segments.length >= 3);
  assert.equal(segments.reduce((sum, segment) => sum + segment.sizeBytes, 0), size);
  const body = segments.slice(0, -1);
  assert.ok(body.some((segment) => segment.sizeBytes < min), '低码率时不应为了满足大小下限而固定时长');
  assert.ok(new Set(body.map((segment) => segment.sizeBytes)).size > 1, 'HLS 分片大小应随机');
  for (const segment of body) {
    const duration = segment.endSec - segment.startSec;
    assert.ok(duration >= 3.9 && duration <= 8.1);
  }
});

test('large max range still splits a small file into random chunks', async () => {
  const size = 5 * 1024 * 1024;
  const source = makeSource(size);
  const min = 1 * 1024 * 1024;
  const max = 200 * 1024 * 1024;
  const segments = await collect(source, {
    mediaId: 'm_large_range',
    chunkSizeBytes: max,
    chunkSizeMinBytes: min,
    chunkSizeMaxBytes: max
  });

  assert.ok(segments.length >= 2);
  assert.equal(segments.reduce((sum, segment) => sum + segment.sizeBytes, 0), size);
  assert.ok(segments.slice(0, -1).every((segment) => segment.sizeBytes >= min && segment.sizeBytes <= max));
});

test('segment file names follow mode convention', () => {
  assert.equal(segmentFileName(0, 'custom'), '0000.bin');
  assert.equal(segmentFileName(12, 'hls'), 'seg_0012.ts');
  assert.equal(segmentFileName(3, 'unknown'), '0003.bin');
});
