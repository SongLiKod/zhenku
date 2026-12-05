import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WEBDAV_PRESETS,
  detectWebdavPreset,
  getWebdavPreset
} from '../app/adapters/webdav-presets.js';

test('WebDAV presets are complete and unique', () => {
  assert.ok(WEBDAV_PRESETS.length >= 8);
  const ids = new Set();
  for (const preset of WEBDAV_PRESETS) {
    assert.match(preset.id, /^[a-z0-9-]+$/);
    assert.ok(!ids.has(preset.id), `重复的预设 id：${preset.id}`);
    ids.add(preset.id);
    assert.ok(preset.label, `${preset.id} 缺少 label`);
    assert.ok(preset.name, `${preset.id} 缺少 name`);
    assert.ok(preset.hint, `${preset.id} 缺少 hint`);
    assert.ok(preset.notes, `${preset.id} 缺少 notes`);
    if (preset.url) {
      const parsed = new URL(preset.url);
      assert.ok(['http:', 'https:'].includes(parsed.protocol), `${preset.id} 的地址协议无效`);
    }
  }
  for (const id of ['custom', 'jianguoyun', 'nextcloud', 'synology', 'alist', 'rclone']) {
    assert.ok(ids.has(id), `缺少预设：${id}`);
  }
});

test('WebDAV preset detection matches known providers', () => {
  assert.equal(detectWebdavPreset(''), 'custom');
  assert.equal(detectWebdavPreset('https://dav.jianguoyun.com/dav/'), 'jianguoyun');
  assert.equal(detectWebdavPreset('https://cloud.example.com/remote.php/dav/files/lee/'), 'nextcloud');
  assert.equal(detectWebdavPreset('https://seafile.example.com/seafdav/'), 'seafile');
  assert.equal(detectWebdavPreset('https://app.koofr.net/dav/Koofr/'), 'koofr');
  assert.equal(detectWebdavPreset('https://webdav.pcloud.com/'), 'pcloud');
  assert.equal(detectWebdavPreset('https://webdav.yandex.com/'), 'yandex');
  assert.equal(detectWebdavPreset('https://s123.teracloud.jp/dav/'), 'infinicloud');
  assert.equal(detectWebdavPreset('https://nas.example.com:5006/'), 'custom');
  assert.equal(detectWebdavPreset('not a url'), 'custom');
});

test('getWebdavPreset falls back to custom', () => {
  assert.equal(getWebdavPreset('jianguoyun').id, 'jianguoyun');
  assert.equal(getWebdavPreset('missing').id, 'custom');
  assert.equal(getWebdavPreset(undefined).id, 'custom');
});
