import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapLimit } from '../app/utils.js';
import { buildSegmentTable, segmentIndexAtOffset } from '../app/services/segment-loader.js';
import { isMpegTsBytes, shouldProbeTs } from '../app/services/ts-mse-player.js';
import { WebdavAdapter } from '../app/adapters/webdav.js';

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
