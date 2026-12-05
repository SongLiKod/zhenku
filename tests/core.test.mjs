import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  xchachaEncrypt,
  xchachaDecrypt,
  __test__
} from '../app/crypto/xchacha.js';
import { deriveKek } from '../app/crypto/kdf.js';
import { randomBytes, fromHex, toHex, utf8 } from '../app/crypto/util.js';
import { validateManifest } from '../app/core/manifest.js';

test('ChaCha20 block matches RFC 8439 §2.3.2 vector', () => {
  const key = new Uint8Array(32);
  for (let i = 0; i < 32; i++) key[i] = i;
  const nonce = fromHex('000000090000004a00000000');
  const block = __test__.chachaBlock(key, 1, nonce);
  const expected =
    '10f1e7e4d13b5915500fdd1fa32071c4' +
    'c7d1f4c733c068030422aa9ac3d46c4e' +
    'd2826446079faa0914c2d705d98b02a2' +
    'b5129cd1de164eb9cbd083e8a2503c4e';
  assert.equal(toHex(block), expected);
});

test('Poly1305 matches RFC 8439 §2.5.2 vector', () => {
  const key = fromHex('85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b');
  const message = utf8('Cryptographic Forum Research Group');
  const tag = __test__.poly1305(key, message);
  assert.equal(toHex(tag), 'a8061dc1305136c6c22b8baf0c0127a9');
});

test('XChaCha20-Poly1305 roundtrip with AAD', () => {
  for (const size of [0, 1, 15, 16, 17, 63, 64, 65, 1024, 60000]) {
    const key = randomBytes(32);
    const plaintext = randomBytes(size);
    const aad = utf8('m_demo:3');
    const { nonce, ciphertext, tag } = xchachaEncrypt(key, plaintext, { aad });
    assert.equal(nonce.length, 24);
    assert.equal(tag.length, 16);
    const restored = xchachaDecrypt(key, nonce, ciphertext, tag, { aad });
    assert.deepEqual(restored, plaintext);
  }
});

test('XChaCha20-Poly1305 rejects tampering and wrong AAD', () => {
  const key = randomBytes(32);
  const plaintext = utf8('hello 帧库');
  const aad = utf8('m_demo:0');
  const { nonce, ciphertext, tag } = xchachaEncrypt(key, plaintext, { aad });

  const tampered = ciphertext.slice();
  tampered[0] ^= 1;
  assert.throws(() => xchachaDecrypt(key, nonce, tampered, tag, { aad }), /认证标签/);
  assert.throws(() => xchachaDecrypt(key, nonce, ciphertext, tag, { aad: utf8('m_demo:1') }), /认证标签/);

  const badTag = tag.slice();
  badTag[0] ^= 1;
  assert.throws(() => xchachaDecrypt(key, nonce, ciphertext, badTag, { aad }), /认证标签/);
});

test('PBKDF2 key derivation is deterministic', async () => {
  const salt = fromHex('00112233445566778899aabbccddeeff');
  const a = await deriveKek('correct horse battery staple', salt, 1000);
  const b = await deriveKek('correct horse battery staple', salt, 1000);
  const c = await deriveKek('wrong password', salt, 1000);
  assert.equal(a.length, 32);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('manifest validation accepts schema 1.0 and rejects bad segments', () => {
  const manifest = {
    mediaId: 'm_20261204_0001',
    schemaVersion: '1.0',
    mode: 'custom',
    encrypted: false,
    source: {
      fileName: 'demo.mp4',
      mime: 'video/mp4',
      kind: 'video',
      durationSec: 12,
      sizeBytes: 1024
    },
    segments: [
      { index: 0, fileName: '0000.bin', startSec: 0, endSec: 6, sizeBytes: 512, sha256: 'x' },
      { index: 1, fileName: '0001.bin', startSec: 6, endSec: 12, sizeBytes: 512, sha256: 'y' }
    ]
  };
  assert.equal(validateManifest(manifest), true);

  const broken = structuredClone(manifest);
  broken.segments[1].index = 5;
  assert.throws(() => validateManifest(broken), /分片序号/);

  delete broken.mediaId;
  assert.throws(() => validateManifest(broken), /mediaId/);
});
