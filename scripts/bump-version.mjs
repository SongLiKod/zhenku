import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncVersion } from './sync-version.mjs';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const version = String(process.argv[2] || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('用法：node scripts/bump-version.mjs <x.y.z> [构建时间]');
  process.exit(1);
}

const file = resolve(root, 'version.json');
const current = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const build = String(process.argv[3] || current.build || '').trim();
writeFileSync(file, `${JSON.stringify({ ...current, version, build }, null, 2)}\n`, 'utf8');
console.log(`updated version.json (source of truth) -> ${version}`);

syncVersion();
