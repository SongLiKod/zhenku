import assert from 'node:assert/strict';
import { test } from 'node:test';
import { segmentIndexForTime } from '../app/services/playback.js';

const manifest = {
  segments: [
    { index: 0, startSec: 0, endSec: 6 },
    { index: 1, startSec: 6, endSec: 12 },
    { index: 2, startSec: 12, endSec: 18 },
    { index: 3, startSec: 18, endSec: 24 }
  ]
};

test('segmentIndexForTime maps boundaries to the containing segment', () => {
  assert.equal(segmentIndexForTime(manifest, 0), 0);
  assert.equal(segmentIndexForTime(manifest, 5.999), 0);
  assert.equal(segmentIndexForTime(manifest, 6), 1);
  assert.equal(segmentIndexForTime(manifest, 12), 2);
  assert.equal(segmentIndexForTime(manifest, 18), 3);
});

test('segmentIndexForTime handles out-of-range and missing timelines', () => {
  assert.equal(segmentIndexForTime(manifest, 100), 3);
  assert.equal(segmentIndexForTime(manifest, -5), 0);
  assert.equal(segmentIndexForTime({ segments: [] }, 10), 0);
  assert.equal(segmentIndexForTime({ segments: [{ index: 0, startSec: 0, endSec: 0 }] }, 10), 0);
});
