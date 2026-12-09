import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapLimit } from '../app/utils.js';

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
