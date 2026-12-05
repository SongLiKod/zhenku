import assert from 'node:assert/strict';
import { test } from 'node:test';
import { md5Hex } from '../app/crypto/md5.js';

test('MD5 matches standard vectors', () => {
  assert.equal(md5Hex(new Uint8Array(0)), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex(new TextEncoder().encode('abc')), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(
    md5Hex(new TextEncoder().encode('The quick brown fox jumps over the lazy dog')),
    '9e107d9d372bb6826bd81d3542a419d6'
  );
});
