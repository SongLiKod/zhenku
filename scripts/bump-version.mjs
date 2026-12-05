import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const version = String(process.argv[2] || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('用法：node scripts/bump-version.mjs <x.y.z> [构建时间]');
  process.exit(1);
}
const build = String(process.argv[3] || new Date().toISOString().slice(0, 16).replace('T', ' ')).trim();

function update(relative, replacements) {
  const file = resolve(root, relative);
  let text = readFileSync(file, 'utf8');
  for (const [pattern, replacement] of replacements) {
    text = text.replace(pattern, replacement);
  }
  writeFileSync(file, text, 'utf8');
  console.log(`updated ${relative}`);
}

update('app/version.js', [
  [/APP_VERSION\s*=\s*'[^']*'/, `APP_VERSION = '${version}'`],
  [/APP_BUILD\s*=\s*'[^']*'/, `APP_BUILD = '${build}'`]
]);
update('package.json', [[/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`]]);
update('src-tauri/tauri.conf.json', [[/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`]]);
update('src-tauri/Cargo.toml', [[/^version\s*=\s*"[^"]*"/m, `version = "${version}"`]]);

for (const relative of ['README.md', 'docs/实现说明.md', 'docs/移动端构建.md']) {
  const file = resolve(root, relative);
  let text = readFileSync(file, 'utf8');
  text = text.replace(/Zhenku-\d+\.\d+\.\d+-android\.apk/g, `Zhenku-${version}-android.apk`);
  writeFileSync(file, text, 'utf8');
  console.log(`updated ${relative}`);
}
