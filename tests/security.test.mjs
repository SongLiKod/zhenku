import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  KEY_FILE_AAD_TEXT,
  decryptKeyDocument,
  parseKeyDocument
} from '../app/services/security.js';
import { deriveKek } from '../app/crypto/kdf.js';
import { xchachaEncrypt } from '../app/crypto/xchacha.js';
import {
  fingerprintOf,
  randomBytes,
  toBase64,
  utf8
} from '../app/crypto/util.js';

test('plaintext key document parses and detects fingerprint mismatch', () => {
  const key = randomBytes(32);
  const doc = {
    app: 'zhenku',
    kind: 'master-key',
    version: 1,
    key: toBase64(key),
    fingerprint: fingerprintOf(key),
    exportedAt: new Date().toISOString()
  };
  const parsed = parseKeyDocument(JSON.stringify(doc));
  assert.equal(parsed.protected, false);
  assert.deepEqual(parsed.key, key);

  const tampered = { ...doc, key: toBase64(randomBytes(32)) };
  assert.throws(() => parseKeyDocument(JSON.stringify(tampered)), /指纹/);
});

test('password-protected key document roundtrips and rejects wrong passwords', async () => {
  const key = randomBytes(32);
  const password = 'correct horse battery staple';
  const salt = randomBytes(16);
  const iterations = 1000;
  const kek = await deriveKek(password, salt, iterations);
  const wrapped = xchachaEncrypt(kek, key, { aad: utf8(KEY_FILE_AAD_TEXT) });
  const doc = {
    app: 'zhenku',
    kind: 'master-key',
    version: 2,
    fingerprint: fingerprintOf(key),
    protection: {
      type: 'password',
      kdf: 'pbkdf2-sha256',
      iterations,
      salt: toBase64(salt),
      nonce: toBase64(wrapped.nonce),
      ciphertext: toBase64(wrapped.ciphertext),
      tag: toBase64(wrapped.tag)
    }
  };

  const parsed = parseKeyDocument(JSON.stringify(doc));
  assert.equal(parsed.protected, true);
  assert.equal(parsed.fingerprint, fingerprintOf(key));

  const restored = await decryptKeyDocument(parsed, password);
  assert.deepEqual(restored, key);

  await assert.rejects(decryptKeyDocument(parsed, 'wrong password'), /口令错误/);
});

test('malformed or unprotected key files are rejected', () => {
  assert.throws(() => parseKeyDocument('not json'), /JSON/);
  assert.throws(() => parseKeyDocument(JSON.stringify({ app: 'other' })), /不是帧库密钥文件/);
  assert.throws(
    () => parseKeyDocument(JSON.stringify({ app: 'zhenku', kind: 'master-key', protection: { type: 'password' } })),
    /字段不完整/
  );
});
