import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateManifest, segmentFileName } from '../app/core/manifest.js';
import { oneDriveFileName } from '../app/adapters/onedrive.js';
import { googleDriveFileName } from '../app/adapters/google-drive.js';
import { pan123FileName } from '../app/adapters/pan123.js';
import { aliyunFileName } from '../app/adapters/aliyun-drive.js';
import { baiduFileName } from '../app/adapters/baidu-drive.js';
import { maskedMediaName, redactManifestForDisplay } from '../app/services/media-privacy.js';
import { WebdavAdapter } from '../app/adapters/webdav.js';

function legacyManifest({ encrypted }) {
  return {
    mediaId: 'm_legacy',
    schemaVersion: '1.0',
    mode: 'custom',
    encrypted,
    cipher: encrypted ? { algorithm: 'XChaCha20-Poly1305' } : null,
    source: { fileName: '旧视频.mp4', mime: 'video/mp4', sizeBytes: 1024 },
    segments: [
      {
        index: 0,
        fileName: segmentFileName(0, 'custom'),
        sizeBytes: 1024,
        sha256: 'legacy-sha',
        startSec: 0,
        endSec: 1,
        ...(encrypted ? { nonce: 'legacy-nonce', tag: 'legacy-tag' } : {})
      }
    ],
    poster: null,
    storageDirectory: '旧目录',
    slice: { segmentCount: 1 },
    createdAt: '2026-01-01T00:00:00.000Z'
  };
}

test('legacy encrypted and plain manifests still validate without remoteName/privateMeta', () => {
  const plain = legacyManifest({ encrypted: false });
  const encrypted = legacyManifest({ encrypted: true });
  assert.doesNotThrow(() => validateManifest(plain));
  assert.doesNotThrow(() => validateManifest(encrypted));
  assert.equal(plain.segments[0].remoteName, undefined);
  assert.equal(encrypted.privateMeta, undefined);
  assert.equal(encrypted.segments[0].fileName, '0000.bin');
});

test('legacy segment names fall back to the old adapter names', () => {
  const key = 'bk::m_legacy::seg::0';
  assert.equal(oneDriveFileName(key), 'seg_0000.bin');
  assert.equal(googleDriveFileName(key), 'seg_0000.bin');
  assert.equal(pan123FileName(key), 'seg_0000.bin');
  assert.equal(aliyunFileName(key), 'seg_0000.bin');
  assert.equal(baiduFileName(key), 'seg_0000.bin');
  for (const fn of [oneDriveFileName, googleDriveFileName, pan123FileName, aliyunFileName, baiduFileName]) {
    assert.equal(fn(key, { remoteName: 'a1b2c3d4.bin' }), 'a1b2c3d4.bin');
  }
});

test('WebDAV encrypted stream spec supports legacy and random segment names', async () => {
  const adapter = new WebdavAdapter({
    id: 'dav_compat',
    type: 'webdav',
    config: {
      url: 'http://mock.local/dav',
      username: 'u',
      password: 'p',
      proxyUrl: 'http://mock.local/proxy'
    }
  });
  const legacy = {
    id: 'm_legacy',
    fileName: '旧视频.mp4',
    encrypted: true,
    manifest: {
      segments: [
        { index: 0, fileName: '0000.bin', sizeBytes: 100, sha256: 'a', nonce: 'n0', tag: 't0' },
        { index: 1, fileName: '0001.bin', sizeBytes: 200, sha256: 'b', nonce: 'n1', tag: 't1' }
      ]
    }
  };
  const legacySpec = await adapter.buildStreamSpec(legacy, { allowEncrypted: true });
  assert.deepEqual(
    legacySpec.segments.map((segment) => segment.url),
    [
      `http://mock.local/dav/${encodeURIComponent('旧视频')}/seg_0000.bin`,
      `http://mock.local/dav/${encodeURIComponent('旧视频')}/seg_0001.bin`
    ]
  );
  assert.equal(legacySpec.segments[0].nonce, 'n0');
  assert.equal(legacySpec.segments[0].sha256, 'a');

  const modern = {
    ...legacy,
    fileName: '新视频.mp4',
    manifest: {
      segments: legacy.manifest.segments.map((segment, index) => ({
        ...segment,
        fileName: `a1b2c3d4${index}.bin`,
        remoteName: `a1b2c3d4${index}.bin`
      }))
    }
  };
  const modernSpec = await adapter.buildStreamSpec(modern, { allowEncrypted: true });
  assert.deepEqual(
    modernSpec.segments.map((segment) => segment.url),
    [
      `http://mock.local/dav/${encodeURIComponent('新视频')}/a1b2c3d40.bin`,
      `http://mock.local/dav/${encodeURIComponent('新视频')}/a1b2c3d41.bin`
    ]
  );
});

test('legacy encrypted media is masked/redacted while locked', () => {
  const media = {
    id: 'm_legacy_123456',
    fileName: '旧视频.mp4',
    encrypted: true,
    manifest: legacyManifest({ encrypted: true })
  };
  assert.equal(maskedMediaName(media), 'enc_gacy123456.bin');
  const redacted = redactManifestForDisplay(media);
  assert.notEqual(redacted.source.fileName, '旧视频.mp4');
  assert.equal(redacted.storageDirectory, null);
  assert.equal(redacted.privateMeta, undefined);
});
