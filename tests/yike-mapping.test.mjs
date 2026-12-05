import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mappingEntryMatches } from '../app/adapters/yike-cookie.js';

test('yike mapping accepts the matching media and segment index', () => {
  assert.equal(
    mappingEntryMatches(
      'yike::m_20261205_sil6gr::seg::0',
      { fsid: 1, path: '/youa/web/yike_m_20261205_sil6gr_seg_0.mp4', size: 6917812 },
      6917812
    ),
    true
  );
  assert.equal(
    mappingEntryMatches(
      'yike::m_20261205_sil6gr::manifest',
      { fsid: 2, path: '/youa/web/yike_m_20261205_sil6gr_manifest.mp4', size: 1761 },
      1761
    ),
    true
  );
});

test('yike mapping rejects files that belong to another media', () => {
  assert.equal(
    mappingEntryMatches(
      'yike::m_20261205_sil6gr::seg::0',
      { fsid: 3, path: '/youa/web/yike_m_20261204_0eycn7_seg_0.mp4', size: 8388608 },
      6917812
    ),
    false
  );
  assert.equal(
    mappingEntryMatches(
      'yike::m_20261205_sil6gr::seg::0',
      { fsid: 4, path: '/youa/web/yike_m_20261205_sil6gr_seg_1.mp4', size: 6917812 },
      6917812
    ),
    false
  );
});

test('yike mapping rejects a size mismatch even when the path matches', () => {
  assert.equal(
    mappingEntryMatches(
      'yike::m_20261205_ei0hz5::seg::0',
      { fsid: 5, path: '/youa/web/yike_m_20261205_ei0hz5_seg_0.gif', size: 8388608 },
      278835
    ),
    false
  );
});

test('yike mapping allows album-verified dedup copies', () => {
  assert.equal(
    mappingEntryMatches(
      'yike::m_20261205_ei0hz5::seg::0',
      {
        fsid: 6,
        path: '/youa/web/yike_m_20261204_zu4fcs_seg_0.gif',
        size: 278835,
        verified: true,
        albumId: '4086189844575200308'
      },
      278835
    ),
    true
  );
  assert.equal(
    mappingEntryMatches(
      'yike::m_20261205_ei0hz5::seg::0',
      { fsid: 7, path: '/youa/web/other_seg_0.gif', size: 278835, verified: true },
      278836
    ),
    false
  );
});

test('yike mapping rejects entries without a verifiable path', () => {
  assert.equal(
    mappingEntryMatches('yike::m_20261205_sil6gr::seg::0', { fsid: 8 }, 6917812),
    false
  );
});
