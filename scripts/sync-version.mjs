import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

function read(relative) {
  return readFileSync(resolve(root, relative), 'utf8').replace(/^\uFEFF/, '');
}

function write(relative, text) {
  const file = resolve(root, relative);
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return;
  writeFileSync(file, text, 'utf8');
  console.log(`updated ${relative}`);
}

/**
 * version.json 是唯一版本源。
 * 这里只同步 npm / Cargo / 文档等无法运行时读取 version.json 的位置；
 * 前端与 Tauri 配置直接读取 version.json。
 */
export function syncVersion() {
  const versionPath = resolve(root, 'version.json');
  const rawText = readFileSync(versionPath, 'utf8');
  // Windows 记事本可能写入 UTF-8 BOM，Tauri 解析 version.json 时不允许 BOM。
  if (rawText.charCodeAt(0) === 0xfeff) {
    writeFileSync(versionPath, rawText.slice(1), 'utf8');
    console.log('normalized version.json (removed BOM)');
  }

  const source = JSON.parse(read('version.json'));
  const version = String(source.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`version.json 的 version 格式无效：${version}`);
  }

  const pkg = JSON.parse(read('package.json'));
  pkg.version = version;
  write('package.json', `${JSON.stringify(pkg, null, 2)}\n`);

  const tauriText = read('src-tauri/tauri.conf.json');
  write('src-tauri/tauri.conf.json', tauriText.replace(
    /("version"\s*:\s*")[^"]*(")/,
    `$1../version.json$2`
  ));

  const cargoText = read('src-tauri/Cargo.toml');
  write('src-tauri/Cargo.toml', cargoText.replace(/^version\s*=\s*"[^"]*"/m, `version = "${version}"`));

  if (existsSync(resolve(root, 'src-tauri/Cargo.lock'))) {
    const lockText = read('src-tauri/Cargo.lock');
    const updated = lockText.replace(
      /(name = "zhenku-desktop"\r?\nversion = ")[^"]*(")/,
      `$1${version}$2`
    );
    if (updated !== lockText) write('src-tauri/Cargo.lock', updated);
  }

  if (existsSync(resolve(root, 'package-lock.json'))) {
    const lock = JSON.parse(read('package-lock.json'));
    lock.version = version;
    if (lock.packages?.['']) lock.packages[''].version = version;
    write('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
  }

  for (const relative of ['README.md', 'docs/实现说明.md', 'docs/移动端构建.md', 'release/android/README.txt']) {
    const file = resolve(root, relative);
    if (!existsSync(file)) continue;
    const text = read(relative);
    const updated = text.replace(/Zhenku-\d+\.\d+\.\d+-android\.apk/g, `Zhenku-${version}-android.apk`);
    if (updated !== text) write(relative, updated);
  }

  console.log(`版本同步完成：${version}（源：version.json）`);
  return { version, build: String(source.build || '') };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  syncVersion();
}
