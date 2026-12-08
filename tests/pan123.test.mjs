import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPan123Multipart,
  pan123FileName,
  parsePan123Key,
  sanitizePan123Segment
} from '../app/adapters/pan123.js';

test('123Pan path and key helpers', () => {
  assert.equal(sanitizePan123Segment('a/b:c*?"<>|'), 'a_b_c_');
  assert.equal(sanitizePan123Segment('   '), 'media');
  assert.equal(sanitizePan123Segment('', 'fallback'), 'fallback');

  assert.deepEqual(
    parsePan123Key('bk_1::media_2::seg::7'),
    { backendId: 'bk_1', mediaId: 'media_2', kind: 'seg', index: '7' }
  );
  assert.equal(pan123FileName('bk::m::manifest::0'), 'manifest.json');
  assert.equal(pan123FileName('bk::m::poster::0'), 'poster.jpg');
  assert.equal(pan123FileName('bk::m::seg::3'), 'seg_0003.bin');
  assert.equal(pan123FileName('bk::m::other::0'), 'blob.bin');
  assert.equal(pan123FileName('bk::m::seg::0', { remoteName: 'a1b2c3d4.bin' }), 'a1b2c3d4.bin');
});

test('123Pan multipart body contains fields and slice', async () => {
  const { blob, boundary } = buildPan123Multipart(
    { preuploadID: 'pre-1', sliceNo: 1, sliceMD5: 'd41d8cd98f00b204e9800998ecf8427e' },
    new Blob(['hello']),
    'seg_0000.bin'
  );
  assert.match(blob.type, /^multipart\/form-data; boundary=/);
  assert.ok(boundary.length > 8);
  const text = await blob.text();
  assert.ok(text.includes('name="preuploadID"'));
  assert.ok(text.includes('pre-1'));
  assert.ok(text.includes('name="sliceNo"'));
  assert.ok(text.includes('name="sliceMD5"'));
  assert.ok(text.includes('filename="seg_0000.bin"'));
  assert.ok(text.includes('hello'));
});
