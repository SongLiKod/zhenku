import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapLimit } from '../app/utils.js';
import { buildSegmentTable, segmentIndexAtOffset } from '../app/services/segment-loader.js';
import { isMpegTsBytes, shouldProbeTs } from '../app/services/ts-mse-player.js';
import { WebdavAdapter } from '../app/adapters/webdav.js';
import { OneDriveAdapter } from '../app/adapters/onedrive.js';
import { YikeCookieAdapter } from '../app/adapters/yike-cookie.js';
import { GoogleDriveAdapter } from '../app/adapters/google-drive.js';
import { Pan123Adapter } from '../app/adapters/pan123.js';
import { AliyunDriveAdapter } from '../app/adapters/aliyun-drive.js';
import { BaiduDriveAdapter } from '../app/adapters/baidu-drive.js';
import { pinyinInitialsPrefix, createRemoteFolderName } from '../app/core/remote-folder-name.js';
import {
  computeVideoFullscreenAngle,
  videoFullscreenStageSize
} from '../app/ui/video-fullscreen.js';

test('video fullscreen auto-rotates mismatched orientations and supports manual rotation', () => {
  assert.equal(computeVideoFullscreenAngle({
    videoWidth: 1920, videoHeight: 1080, viewportWidth: 412, viewportHeight: 915
  }), 90);
  assert.equal(computeVideoFullscreenAngle({
    videoWidth: 1080, videoHeight: 1920, viewportWidth: 412, viewportHeight: 915
  }), 0);
  assert.equal(computeVideoFullscreenAngle({
    videoWidth: 1080, videoHeight: 1920, viewportWidth: 915, viewportHeight: 412
  }), 0);
  assert.equal(computeVideoFullscreenAngle({
    videoWidth: 1920, videoHeight: 1080, viewportWidth: 915, viewportHeight: 412
  }), 0);
  assert.equal(computeVideoFullscreenAngle({
    videoWidth: 1920, videoHeight: 1080, viewportWidth: 412, viewportHeight: 915, manualAngle: 180
  }), 180);
  assert.equal(computeVideoFullscreenAngle({
    videoWidth: 1920, videoHeight: 1080, viewportWidth: 412, viewportHeight: 915, manualAngle: 450
  }), 90);
  assert.deepEqual(videoFullscreenStageSize(0, 412, 915), { width: 412, height: 915 });
  assert.deepEqual(videoFullscreenStageSize(90, 412, 915), { width: 915, height: 412 });
  assert.deepEqual(videoFullscreenStageSize(180, 412, 915), { width: 412, height: 915 });
  assert.deepEqual(videoFullscreenStageSize(270, 412, 915), { width: 915, height: 412 });
});

test('mapLimit preserves order and caps concurrency', async () => {
  let active = 0;
  let peak = 0;
  const result = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8], 3, async (value) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 4));
    active--;
    return value * 2;
  });

  assert.deepEqual(result, [2, 4, 6, 8, 10, 12, 14, 16]);
  assert.ok(peak <= 3);
  assert.equal(peak, 3);
});

test('buildSegmentTable builds byte offsets and maps range offsets to segments', () => {
  const table = buildSegmentTable({
    segments: [
      { index: 2, sizeBytes: 300 },
      { index: 0, sizeBytes: 100 },
      { index: 1, sizeBytes: 200 }
    ]
  }, 600);
  assert.deepEqual(table.offsets, [0, 100, 300]);
  assert.deepEqual(table.sizes, [100, 200, 300]);
  assert.equal(table.size, 600);
  assert.equal(segmentIndexAtOffset(table, 0), 0);
  assert.equal(segmentIndexAtOffset(table, 99), 0);
  assert.equal(segmentIndexAtOffset(table, 100), 1);
  assert.equal(segmentIndexAtOffset(table, 299), 1);
  assert.equal(segmentIndexAtOffset(table, 300), 2);
  assert.equal(segmentIndexAtOffset(table, 599), 2);
  assert.equal(segmentIndexAtOffset(table, 9999), 2);
  assert.equal(segmentIndexAtOffset({ offsets: [], size: 0 }, 10), 0);
});

test('MPEG-TS sniffing distinguishes TS content from real MP4 even when extension is .mp4', () => {
  const ts = new Uint8Array(188 * 2);
  ts[0] = 0x47;
  ts[188] = 0x47;
  const mp4 = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]);
  assert.equal(isMpegTsBytes(ts), true);
  assert.equal(isMpegTsBytes(mp4), false);

  const renamedTs = {
    kind: 'video',
    fileName: '气质xxx.mp4',
    mime: 'video/mp4',
    durationSec: 0,
    manifest: {
      source: { container: 'MP4', mime: 'video/mp4', probeNote: '浏览器无法解析该媒体格式' },
      segments: [{ index: 0, startSec: 0, endSec: 0, sizeBytes: 10 }]
    }
  };
  assert.equal(shouldProbeTs(renamedTs), true);

  const realMp4 = {
    kind: 'video',
    fileName: 'ok.mp4',
    mime: 'video/mp4',
    durationSec: 22.568,
    manifest: {
      source: { container: 'MP4', mime: 'video/mp4', probeNote: null },
      segments: [{ index: 0, startSec: 0, endSec: 22.568, sizeBytes: 10 }]
    }
  };
  assert.equal(shouldProbeTs(realMp4), false);
});

test('remote folder names use first 4 pinyin initials plus 16 random hex', () => {
  assert.equal(pinyinInitialsPrefix('气质熟女松下纱荣子.mp4', 4), 'qzsn');
  assert.equal(pinyinInitialsPrefix('你好世界.mp4', 4), 'nhsj');
  assert.equal(pinyinInitialsPrefix('VID_20261202_080604.mp4', 4), 'vid2');
  assert.match(createRemoteFolderName('气质熟女松下纱荣子.mp4'), /^qzsn_[0-9a-f]{16}$/);
});

test('WebDAV resolver uses new storageDirectory alias and keeps legacy folder fallback', async () => {
  const backend = {
    id: 'dav_alias',
    type: 'webdav',
    config: { url: 'http://mock.local/dav', username: 'u', password: 'p' }
  };
  const segments = [
    { index: 0, fileName: 'abc.bin', remoteName: 'abc.bin', sizeBytes: 10, sha256: 'a', nonce: 'n', tag: 't' }
  ];
  const alias = new WebdavAdapter(backend);
  const aliasMedia = {
    id: 'm_alias',
    fileName: '气质熟女.mp4',
    encrypted: true,
    manifest: { storageDirectory: 'qzsn_0123456789abcdef', segments }
  };
  const aliasResolver = await alias.createStreamResolver(aliasMedia);
  const aliasSource = await aliasResolver.resolveSegment(0);
  assert.ok(aliasSource.url.includes(encodeURIComponent('qzsn_0123456789abcdef')));
  assert.ok(!aliasSource.url.includes(encodeURIComponent('气质熟女')));

  const legacy = new WebdavAdapter({ ...backend, id: 'dav_alias_legacy' });
  const legacyMedia = {
    id: 'm_alias_legacy',
    fileName: '旧视频.mp4',
    encrypted: true,
    manifest: { storageDirectory: null, segments }
  };
  const legacyResolver = await legacy.createStreamResolver(legacyMedia);
  const legacySource = await legacyResolver.resolveSegment(0);
  assert.ok(legacySource.url.includes(encodeURIComponent('旧视频')));
});

test('OneDrive folder names prefer explicit/custom alias and fall back to legacy mediaId', () => {
  const adapter = new OneDriveAdapter({ id: 'od_test', type: 'onedrive', config: {} });
  assert.equal(adapter.folderMetaName('m_123', { directoryName: '自定义相册' }), '自定义相册');
  assert.equal(adapter.folderMetaName('m_123', {}), 'm_123');
  assert.deepEqual(
    adapter.folderCandidates('m_123', { remoteDirectory: 'qzsn_0123456789abcdef' }),
    ['qzsn_0123456789abcdef', 'm_123']
  );
});

test('mediaId-based adapters reuse legacy folder when resuming partial uploads with a custom directoryName', async () => {
  const cases = [
    {
      name: 'google',
      adapter: new GoogleDriveAdapter({ id: 'g', type: 'google-drive', config: {} }),
      setup(adapter) {
        adapter.ensureRoot = async () => ({ id: 'root' });
        adapter.findFolder = async (name) => name === 'm_old' ? { id: 'legacy-folder', name: 'm_old' } : null;
        adapter.createFolder = async () => { throw new Error('should reuse legacy folder'); };
      },
      folderId(result) { return result.folder?.id; }
    },
    {
      name: 'pan123',
      adapter: new Pan123Adapter({ id: 'p', type: 'pan123', config: {} }),
      setup(adapter) {
        adapter.ensureRoot = async () => 1;
        adapter.findFolder = async (_parent, name) => name === 'm_old' ? { fileId: 7, filename: 'm_old', type: 0 } : null;
        adapter.createDirectory = async () => { throw new Error('should reuse legacy folder'); };
      },
      folderId(result) { return result.folder?.fileId; }
    },
    {
      name: 'aliyun',
      adapter: new AliyunDriveAdapter({ id: 'a', type: 'aliyun-drive', config: {} }),
      setup(adapter) {
        adapter.ensureRoot = async () => 'root';
        adapter.findFolder = async (_parent, name) => name === 'm_old' ? { file_id: 'legacy-folder', name: 'm_old' } : null;
        adapter.createFolder = async () => { throw new Error('should reuse legacy folder'); };
      },
      folderId(result) { return result.folder?.file_id; }
    },
    {
      name: 'baidu',
      adapter: new BaiduDriveAdapter({ id: 'b', type: 'baidu-drive', config: {} }),
      setup(adapter) {
        adapter.ensureRoot = async () => '/Zhenku';
        adapter.findFolder = async (_parent, name) => name === 'm_old'
          ? { server_filename: 'm_old', isdir: 1, path: '/Zhenku/m_old' }
          : null;
        adapter.createFolder = async () => { throw new Error('should reuse legacy folder'); };
      },
      folderId(result) { return result.path; }
    }
  ];
  for (const item of cases) {
    item.setup(item.adapter);
    const result = await item.adapter.resolveMediaFolder('m_old', {
      create: true,
      folderName: 'custom_alias'
    });
    assert.ok(result.folder, `${item.name} should find legacy folder`);
    assert.equal(item.folderId(result), item.name === 'baidu' ? '/Zhenku/m_old' : (item.name === 'google' ? 'legacy-folder' : (item.name === 'pan123' ? 7 : 'legacy-folder')));
  }
});

test('Yike upload uses a random segment basename and injects remote fsids into manifest', async () => {
  const adapter = new YikeCookieAdapter({
    id: 'yike_test',
    type: 'yike',
    config: { mode: 'cookie', cookie: 'BDUSS=test; STOKEN=test; BAIDUID=test' }
  });
  const calls = [];
  const mapping = {};
  adapter.auth = async () => {};
  adapter.albumFor = async () => ({ albumId: 'A1', tid: 'T1', title: 'qzsn_0123456789abcdef' });
  adapter.map = async () => mapping;
  adapter.saveMap = async () => {};
  adapter.remember = async (key, info) => { mapping[key] = info; };
  adapter.appendToAlbum = async () => {};
  adapter.json = async (method, url, options = {}) => {
    calls.push({ method, url, options });
    if (String(url).includes('/precreate')) {
      return { return_type: 3, data: { fsid: 101, path: '/a1b2c3d4e5f60718.mp4', size: 4 } };
    }
    return {};
  };
  const result = await adapter.upload(
    'yike_test::m_new::seg::0',
    new Blob([Uint8Array.from([1, 2, 3, 4])], { type: 'video/mp4' }),
    {
      remoteName: 'a1b2c3d4e5f60718.bin',
      directoryName: 'qzsn_0123456789abcdef',
      mediaId: 'm_new',
      role: 'segment',
      expectedSize: 4
    }
  );
  assert.equal(result.size, 4);
  const precreateBody = new URLSearchParams(calls[0].options.body);
  assert.equal(precreateBody.get('path'), '/a1b2c3d4e5f60718.mp4');
  assert.equal(mapping['yike_test::m_new::seg::0'].verified, true);
  assert.equal(mapping['yike_test::m_new::seg::0'].path, '/a1b2c3d4e5f60718.mp4');

  mapping['yike_test::m_new::seg::0'] = { fsid: 101, path: '/a1b2c3d4e5f60718.mp4' };
  mapping['yike_test::m_new::poster'] = { fsid: 102, path: '/yike_test_m_new_poster.jpg' };
  let captured = '';
  adapter.uploadWithExtension = async (key, bytes) => {
    captured = new TextDecoder().decode(bytes);
    return { key, size: bytes.length };
  };
  await adapter.upload(
    'yike_test::m_new::manifest',
    new Blob([JSON.stringify({
      mediaId: 'm_new',
      segments: [{ index: 0, sizeBytes: 4 }],
      poster: { mime: 'image/jpeg' }
    })], { type: 'application/json' }),
    {
      directoryName: 'qzsn_0123456789abcdef',
      mediaId: 'm_new',
      role: 'manifest'
    }
  );
  const uploadedManifest = JSON.parse(captured);
  assert.equal(uploadedManifest.segments[0].remote.fsid, 101);
  assert.equal(uploadedManifest.segments[0].remote.path, '/a1b2c3d4e5f60718.mp4');
  assert.equal(uploadedManifest.poster.remote.fsid, 102);
  assert.deepEqual(uploadedManifest.remoteAlbum, { id: 'A1', title: 'qzsn_0123456789abcdef' });
});

test('Yike upload stat skips remote lookups for new random-named segments', async () => {
  const adapter = new YikeCookieAdapter({
    id: 'yike_test',
    type: 'yike',
    config: { mode: 'cookie', cookie: 'BDUSS=test; STOKEN=test; BAIDUID=test' }
  });
  const result = await adapter.stat('yike_test::m_new::seg::0', {
    role: 'segment',
    remoteName: 'a1b2c3d4e5f60718.bin'
  });
  assert.equal(result, null);
});

test('WebDAV lazy stream resolver resolves only the requested legacy or random segment', async () => {
  const adapter = new WebdavAdapter({
    id: 'dav_lazy',
    type: 'webdav',
    config: {
      url: 'http://mock.local/dav',
      username: 'u',
      password: 'p'
    }
  });
  const media = {
    id: 'm_legacy',
    fileName: '旧视频.mp4',
    encrypted: true,
    manifest: {
      segments: [
        { index: 0, fileName: '0000.bin', sizeBytes: 100, sha256: 'a', nonce: 'n0', tag: 't0' },
        { index: 1, fileName: '0001.bin', remoteName: 'a1b2c3d4.bin', sizeBytes: 200, sha256: 'b', nonce: 'n1', tag: 't1' }
      ]
    }
  };
  const resolver = await adapter.createStreamResolver(media);
  const first = await resolver.resolveSegment(0);
  assert.equal(
    first.url,
    `http://mock.local/dav/${encodeURIComponent('旧视频')}/seg_0000.bin`
  );
  const second = await resolver.resolveSegment(1);
  assert.equal(
    second.url,
    `http://mock.local/dav/${encodeURIComponent('旧视频')}/a1b2c3d4.bin`
  );
  await assert.rejects(() => resolver.resolveSegment(9), /分片 9 不存在/);
});

test('service worker virtual range stream only asks for segments covered by the requested range', async () => {
  const listeners = {};
  const previousSelf = globalThis.self;
  const openPorts = [];
  globalThis.self = {
    addEventListener(type, handler) {
      listeners[type] = handler;
    },
    skipWaiting() {}
  };
  try {
    await import(`../sw.js?streaming-test=${Date.now()}`);
    const segments = [
      Uint8Array.from({ length: 100 }, (_, i) => i % 251),
      Uint8Array.from({ length: 200 }, (_, i) => (i + 37) % 251),
      Uint8Array.from({ length: 300 }, (_, i) => (i + 91) % 251)
    ];
    const requested = [];
    const ack = new MessageChannel();
    const channel = new MessageChannel();
    openPorts.push(ack.port1, channel.port1);
    channel.port1.onmessage = (event) => {
      const data = event.data || {};
      if (data.type !== 'get-segment') return;
      requested.push(data.index);
      const copy = segments[data.index].slice();
      channel.port1.postMessage(
        { type: 'segment', requestId: data.requestId, ok: true, body: copy.buffer },
        [copy.buffer]
      );
    };
    const acked = new Promise((resolve) => {
      ack.port1.onmessage = (event) => resolve(event.data);
    });
    listeners.message({
      data: {
        type: 'register-encrypted-stream',
        id: 'stream_test',
        mediaId: 'm_test',
        size: 600,
        contentType: 'video/mp4',
        offsets: [0, 100, 300],
        sizes: [100, 200, 300]
      },
      ports: [ack.port2, channel.port2]
    });
    ack.port2.close();
    assert.equal((await acked).ok, true);

    const fetchRange = (range) => {
      let responded = null;
      listeners.fetch({
        request: {
          url: 'http://localhost/__zhenku-encrypted/stream_test',
          method: 'GET',
          headers: new Headers({ range })
        },
        respondWith(promise) {
          responded = promise;
        }
      });
      return responded;
    };

    const middle = await fetchRange('bytes=150-349');
    assert.equal(middle.status, 206);
    assert.equal(middle.headers.get('content-range'), 'bytes 150-349/600');
    const middleBytes = new Uint8Array(await middle.arrayBuffer());
    const expected = new Uint8Array(200);
    expected.set(segments[1].slice(50, 200), 0);
    expected.set(segments[2].slice(0, 50), 150);
    assert.deepEqual([...middleBytes], [...expected]);
    assert.deepEqual(requested, [1, 2]);

    requested.length = 0;
    const head = await fetchRange('bytes=20-129');
    const headBytes = new Uint8Array(await head.arrayBuffer());
    const expectedHead = new Uint8Array(110);
    expectedHead.set(segments[0].slice(20, 100), 0);
    expectedHead.set(segments[1].slice(0, 30), 80);
    assert.deepEqual([...headBytes], [...expectedHead]);
    // 分片 1 已在 SW 最近分片缓存中，只向页面请求缺失的分片 0。
    assert.deepEqual(requested, [0]);

    const unregisterAck = new MessageChannel();
    openPorts.push(unregisterAck.port1);
    const unregistered = new Promise((resolve) => {
      unregisterAck.port1.onmessage = (event) => resolve(event.data);
    });
    listeners.message({
      data: { type: 'unregister-encrypted-stream', id: 'stream_test' },
      ports: [unregisterAck.port2]
    });
    unregisterAck.port2.close();
    assert.equal((await unregistered).ok, true);
  } finally {
    for (const port of openPorts) {
      try {
        port.close();
      } catch {
        /* ignore */
      }
    }
    if (previousSelf === undefined) delete globalThis.self;
    else globalThis.self = previousSelf;
  }
});
