import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
function read(relative) {
  return readFileSync(new URL(relative, root), 'utf8').replace(/^\uFEFF/, '');
}

test('version.json is the single version source', () => {
  const source = JSON.parse(read('version.json'));
  const version = source.version;
  assert.match(version, /^\d+\.\d+\.\d+$/, 'version.json version 格式无效');

  const versionModule = read('app/version.js');
  assert.ok(versionModule.includes('version.json'), 'app/version.js 应该从 version.json 读取，而不是写死版本');
  assert.ok(versionModule.includes('loadVersionInfo'), 'app/version.js 缺少 loadVersionInfo');
  assert.ok(!/export const APP_VERSION\s*=\s*'0\.1\.\d+'/.test(versionModule), 'app/version.js 不应写死版本号');

  const tauri = JSON.parse(read('src-tauri/tauri.conf.json'));
  assert.equal(tauri.version, '../version.json', 'tauri.conf.json 应从 version.json 读取版本');

  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, version, 'package.json 与 version.json 不一致，请运行构建或 npm test 自动同步');

  const cargo = read('src-tauri/Cargo.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  assert.equal(cargo, version, 'Cargo.toml 与 version.json 不一致');

  if (existsSync(new URL('src-tauri/Cargo.lock', root))) {
    const lock = read('src-tauri/Cargo.lock');
    const locked = lock.match(/name = "zhenku-desktop"\r?\nversion = "([^"]+)"/)?.[1];
    assert.equal(locked, version, 'Cargo.lock 与 version.json 不一致');
  }

  if (existsSync(new URL('package-lock.json', root))) {
    const lock = JSON.parse(read('package-lock.json'));
    assert.equal(lock.version, version, 'package-lock.json 与 version.json 不一致');
  }

  for (const relative of ['README.md', 'docs/实现说明.md', 'docs/移动端构建.md']) {
    const text = read(relative);
    const versions = [...text.matchAll(/Zhenku-(\d+\.\d+\.\d+)-android\.apk/g)].map((match) => match[1]);
    for (const found of versions) {
      assert.equal(found, version, `${relative} 的 APK 文件名版本与 version.json 不一致`);
    }
  }
});
