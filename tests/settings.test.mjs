import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, normalizeSettings } from '../app/services/settings.js';

test('settings ranges are clamped to supported limits', () => {
  const settings = normalizeSettings({
    segmentSizeMinMB: 0,
    segmentSizeMaxMB: 500,
    hlsDurationMin: 0,
    hlsDurationMax: 9999,
    concurrency: 99,
    cacheLimitMB: 99999
  });

  assert.equal(settings.segmentSizeMinMB, 1);
  assert.equal(settings.segmentSizeMaxMB, 200);
  assert.equal(settings.hlsDurationMin, 1);
  assert.equal(settings.hlsDurationMax, 1800);
  assert.equal(settings.concurrency, 32);
  assert.equal(settings.cacheLimitMB, 10240);
});

test('settings keep lower bounds not above upper bounds', () => {
  const settings = normalizeSettings({
    segmentSizeMinMB: 150,
    segmentSizeMaxMB: 3,
    hlsDurationMin: 900,
    hlsDurationMax: 2
  });

  assert.equal(settings.segmentSizeMaxMB, settings.segmentSizeMinMB);
  assert.equal(settings.hlsDurationMax, settings.hlsDurationMin);
});

test('settings allow zero cache and preserve defaults', () => {
  const settings = normalizeSettings({ cacheLimitMB: 0 });

  assert.equal(settings.cacheLimitMB, 0);
  assert.equal(settings.segmentSizeMinMB, DEFAULT_SETTINGS.segmentSizeMinMB);
  assert.equal(settings.concurrency, DEFAULT_SETTINGS.concurrency);
  assert.ok(settings.segmentSizeMinMB >= 1 && settings.segmentSizeMaxMB <= 200);
  assert.ok(settings.hlsDurationMin >= 1 && settings.hlsDurationMax <= 1800);
});
