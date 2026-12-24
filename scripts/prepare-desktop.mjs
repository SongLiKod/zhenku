import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { syncVersion } from './sync-version.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'desktop-dist');

syncVersion();

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });

for (const entry of ['index.html', 'styles.css', 'manifest.webmanifest', 'version.json', 'sw.js']) {
  await cp(join(root, entry), join(target, entry));
}
await cp(join(root, 'app'), join(target, 'app'), { recursive: true });

console.log(`桌面端前端资源已准备：${target}`);
