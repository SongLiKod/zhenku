import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sealPrivateMetadata, openPrivateMetadata } from '../app/core/private-meta.js';
import { randomMediaName, randomSegmentName } from '../app/core/manifest.js';
import { randomBytes } from '../app/crypto/util.js';

test('private metadata seals the source name and opens again', () => {
  const key = randomBytes(32);
  const box = sealPrivateMetadata(key, 'm_private', { fileName: '假期视频.mp4' });

  assert.equal(box.v, 1);
  assert.equal(box.alg, 'xchacha20-poly1305');
  assert.ok(box.nonce && box.tag && box.data);
  assert.ok(!JSON.stringify(box).includes('假期视频'));

  const opened = openPrivateMetadata(key, 'm_private', box);
  assert.deepEqual(opened, { fileName: '假期视频.mp4' });

  const wrongKey = randomBytes(32);
  assert.throws(() => openPrivateMetadata(wrongKey, 'm_private', box));
});

test('random media and segment names do not expose sequence/name patterns', () => {
  const names = new Set();
  for (let index = 0; index < 20; index++) {
    const name = randomSegmentName(index % 2 ? 'hls' : 'custom');
    assert.match(name, /^[a-f0-9]{16}\.(bin|ts)$/);
    assert.ok(!name.includes('seg_'));
    assert.ok(!name.startsWith('000'));
    names.add(name);
  }
  assert.ok(names.size >= 18);

  const mediaName = randomMediaName();
  assert.match(mediaName, /^enc_[a-f0-9]{20}\.bin$/);
});
