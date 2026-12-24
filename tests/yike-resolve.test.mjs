import assert from 'node:assert/strict';
import { test } from 'node:test';
import { YikeCookieAdapter } from '../app/adapters/yike-cookie.js';

function makeAdapter({ albumMap = {}, albums = [], files = {}, manifests = {} }) {
  const adapter = new YikeCookieAdapter({ id: 'yike_test', type: 'yike', config: {} });
  const mapping = {};
  adapter.map = async () => mapping;
  adapter.saveMap = async () => {};
  adapter.albumMap = async () => albumMap;
  adapter.listAlbums = async () => albums;
  adapter.listAlbumFiles = async (albumId) => files[albumId] || [];
  adapter.downloadByFsid = async (fsid) => {
    const value = manifests[fsid];
    if (!value) throw new Error('missing manifest');
    return new Blob([JSON.stringify(value)]);
  };
  return { adapter, mapping };
}

test('yike resolves segments from the media album recorded at upload time', async () => {
  const { adapter } = makeAdapter({
    albumMap: { m_1: { albumId: 'A1' } },
    albums: [
      { album_id: 'A1', title: 'right' },
      { album_id: 'A2', title: 'other' }
    ],
    files: {
      A1: [
        { fsid: 1, path: '/youa/web/yike_m_1_manifest.mp4', size: 5 },
        { fsid: 2, path: '/youa/web/yike_m_1_seg_0.mp4', size: 10 }
      ],
      A2: [{ fsid: 9, path: '/youa/web/yike_m_other_seg_0.mp4', size: 10 }]
    }
  });

  const entry = await adapter.resolveKeyFromAlbum('yike_test::m_1::seg::0', { expectedSize: 10 });
  assert.equal(entry.fsid, 2);
  assert.equal(entry.verified, true);
});

test('yike never falls back to arbitrary albums when no album matches', async () => {
  const { adapter, mapping } = makeAdapter({
    albums: [{ album_id: 'A2', title: 'other' }],
    files: {
      A2: [{ fsid: 9, path: '/youa/web/yike_m_other_seg_0.mp4', size: 10 }]
    }
  });

  const entry = await adapter.resolveKeyFromAlbum('yike_test::m_1::seg::0', {
    directoryName: 'missing',
    expectedSize: 10
  });
  assert.equal(entry, null);
  assert.equal(Object.keys(mapping).length, 0);
});

test('yike rejects a same-name album whose manifest belongs to another media', async () => {
  const { adapter } = makeAdapter({
    albums: [{ album_id: 'A1', title: 'same-title' }],
    files: {
      A1: [
        { fsid: 5, path: '/youa/web/yike_m_2_manifest.mp4', size: 5 },
        { fsid: 6, path: '/youa/web/yike_m_2_seg_0.mp4', size: 10 }
      ]
    },
    manifests: { 5: { mediaId: 'm_2' } }
  });

  const entry = await adapter.resolveKeyFromAlbum('yike_test::m_1::seg::0', {
    directoryName: 'same-title',
    expectedSize: 10
  });
  assert.equal(entry, null);
});

test('yike resolves through the manifest fsid when the album title differs', async () => {
  const { adapter } = makeAdapter({
    albums: [{ album_id: 'A1', title: 'renamed' }],
    files: {
      A1: [
        { fsid: 7, path: '/youa/web/yike_m_1_manifest.mp4', size: 5 },
        { fsid: 8, path: '/youa/web/yike_m_1_seg_0.mp4', size: 10 }
      ]
    },
    manifests: { 7: { mediaId: 'm_1' } }
  });

  const entry = await adapter.resolveKeyFromAlbum('yike_test::m_1::seg::0', {
    directoryName: 'different',
    manifestFsid: 7,
    expectedSize: 10
  });
  assert.equal(entry.fsid, 8);
});

test('yike resolves random segment names through manifest remote mapping in the album', async () => {
  const { adapter, mapping } = makeAdapter({
    albumMap: { m_new: { albumId: 'A1' } },
    albums: [{ album_id: 'A1', title: 'qzsn_0123456789abcdef' }],
    files: {
      A1: [
        { fsid: 1, path: '/yike_m_new_manifest.mp4', size: 5 },
        { fsid: 2, path: '/0123456789abcdef.mp4', size: 10 },
        { fsid: 3, path: '/fedcba9876543210.mp4', size: 20 }
      ]
    },
    manifests: {
      1: {
        mediaId: 'm_new',
        segments: [
          { index: 0, remote: { fsid: 2, path: '/0123456789abcdef.mp4' } },
          { index: 1, remote: { fsid: 3, path: '/fedcba9876543210.mp4' } }
        ]
      }
    }
  });
  const entry = await adapter.resolveKeyFromAlbum('yike_test::m_new::seg::1', { expectedSize: 20 });
  assert.equal(entry.fsid, 3);
  assert.equal(mapping['yike_test::m_new::seg::0'].path, '/0123456789abcdef.mp4');
  assert.equal(mapping['yike_test::m_new::seg::0'].verified, true);
});

test('yike album fallback accepts remoteDirectory alias as the album title', async () => {
  const { adapter } = makeAdapter({
    albums: [{ album_id: 'A1', title: 'qzsn_0123456789abcdef' }],
    files: {
      A1: [
        { fsid: 1, path: '/yike_m_new_manifest.mp4', size: 5 },
        { fsid: 2, path: '/0123456789abcdef.mp4', size: 10 }
      ]
    },
    manifests: {
      1: {
        mediaId: 'm_new',
        segments: [{ index: 0, remote: { fsid: 2, path: '/0123456789abcdef.mp4' } }]
      }
    }
  });
  const entry = await adapter.resolveKeyFromAlbum('yike_test::m_new::seg::0', {
    remoteDirectory: 'qzsn_0123456789abcdef',
    expectedSize: 10
  });
  assert.equal(entry.fsid, 2);
});

test('yike rejects album segments whose size does not match the manifest', async () => {
  const { adapter } = makeAdapter({
    albumMap: { m_1: { albumId: 'A1' } },
    albums: [{ album_id: 'A1', title: 'right' }],
    files: {
      A1: [
        { fsid: 1, path: '/youa/web/yike_m_1_manifest.mp4', size: 5 },
        { fsid: 2, path: '/youa/web/yike_m_1_seg_0.mp4', size: 8388608 }
      ]
    }
  });

  const entry = await adapter.resolveKeyFromAlbum('yike_test::m_1::seg::0', { expectedSize: 10 });
  assert.equal(entry, null);
});
