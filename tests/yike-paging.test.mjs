import assert from 'node:assert/strict';
import { test } from 'node:test';
import { YikeCookieAdapter } from '../app/adapters/yike-cookie.js';

function makeAdapter(pages, counter = { count: 0 }) {
  const adapter = new YikeCookieAdapter({
    id: 'yike_paging',
    type: 'yike',
    name: 'fake',
    config: { mode: 'cookie', cookie: 'test', bdstoken: 'token' }
  });
  adapter.ensureToken = async () => 'token';
  adapter.json = async (_method, url) => {
    counter.count++;
    const cursor = new URL(url).searchParams.get('cursor') || '';
    return pages[cursor] || { list: [], cursor: '', has_more: 0 };
  };
  return { adapter, counter };
}

function rawFile(name) {
  return {
    fsid: Math.floor(Math.random() * 1e9),
    path: `/youa/album/${name}`,
    size: 100,
    ctime: 1796400000,
    thumburl: null
  };
}

test('yike raw paging returns at most the requested count and advances the cursor', async () => {
  const pages = {
    '': {
      list: [
        rawFile('_seg_0.mp4'),
        rawFile('_manifest.mp4'),
        rawFile('_poster.jpg'),
        ...Array.from({ length: 10 }, (_, index) => rawFile(`a${index}.jpg`))
      ],
      cursor: 'c2',
      has_more: 1
    },
    c2: {
      list: Array.from({ length: 5 }, (_, index) => rawFile(`b${index}.mp4`)),
      cursor: '',
      has_more: 0
    }
  };
  const { adapter } = makeAdapter(pages);

  const first = await adapter.listRawMediaPage('', 10);
  assert.equal(first.items.length, 10);
  assert.ok(first.hasMore);
  assert.ok(first.items.every((item) => !/_seg_|_manifest|_poster/i.test(item.fileName)));
  assert.equal(first.items[0].fileName, 'a0.jpg');

  const second = await adapter.listRawMediaPage(first.cursor, 10);
  assert.equal(second.items.length, 5);
  assert.equal(second.hasMore, false);
  assert.equal(second.cursor, null);
  assert.equal(second.items[0].fileName, 'b0.mp4');
});

test('yike raw paging reuses a cached API page when slicing 10 at a time', async () => {
  const pages = {
    c3: {
      list: Array.from({ length: 25 }, (_, index) => rawFile(`c${index}.jpg`)),
      cursor: '',
      has_more: 0
    }
  };
  const { adapter, counter } = makeAdapter(pages);

  const first = await adapter.listRawMediaPage(JSON.stringify({ c: 'c3', o: 0 }), 10);
  assert.equal(first.items.length, 10);
  assert.ok(first.hasMore);
  assert.equal(counter.count, 1);

  const second = await adapter.listRawMediaPage(first.cursor, 10);
  assert.equal(second.items.length, 10);
  assert.equal(second.items[0].fileName, 'c10.jpg');
  assert.equal(counter.count, 1);

  const third = await adapter.listRawMediaPage(second.cursor, 10);
  assert.equal(third.items.length, 5);
  assert.equal(third.hasMore, false);
  assert.equal(counter.count, 1);
});

test('yike app-only listing does not fetch the global file list', async () => {
  const manifest = {
    schemaVersion: '1.0',
    mode: 'custom',
    mediaId: 'm_app_only',
    encrypted: false,
    source: { fileName: 'app-only.gif', kind: 'image', mime: 'image/gif', sizeBytes: 4 },
    segments: [{ index: 0, fileName: '0000.bin', sizeBytes: 4, sha256: 'test' }],
    storageDirectory: 'app-only'
  };
  const adapter = new YikeCookieAdapter({
    id: 'yike_app_only',
    type: 'yike',
    name: 'fake',
    config: { mode: 'cookie', cookie: 'test', bdstoken: 'token' }
  });
  const mapping = {};
  adapter.auth = async () => ({ ok: true });
  adapter.listPages = async () => {
    throw new Error('appOnly must not fetch the global file list');
  };
  adapter.map = async () => mapping;
  adapter.saveMap = async () => {};
  adapter.albumMap = async () => ({});
  adapter.listAlbums = async () => [{
    album_id: 'A1',
    title: 'app-only',
    file_cnt: 2,
    cover_info: { fsid: 1, path: '/youa/web/yike_m_app_only_manifest.mp4' }
  }];
  adapter.listAlbumFiles = async () => [
    { fsid: 1, path: '/youa/web/yike_m_app_only_manifest.mp4', size: 100 },
    { fsid: 2, path: '/youa/web/yike_m_app_only_seg_0.gif', size: 4 }
  ];
  adapter.downloadByFsid = async () => new Blob([JSON.stringify(manifest)]);

  const items = await adapter.listRemoteMedia({ appOnly: true });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'm_app_only');
  assert.equal(items[0].raw, false);

  const segment = await adapter.findItem('yike_app_only::m_app_only::seg::0', {
    expectedSize: 4,
    manifestFsid: 1,
    remoteAlbumId: 'A1',
    remoteAlbumTitle: 'app-only'
  });
  assert.equal(segment.fsid, 2);
  assert.equal(mapping['yike_app_only::m_app_only::seg::0'].fsid, 2);
});
