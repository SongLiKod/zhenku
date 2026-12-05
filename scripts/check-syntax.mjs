import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const roots = ['app', 'scripts', 'tests'];
const skip = new Set(['node_modules', 'target', 'release', 'desktop-dist', 'gen', '.git']);
const extensions = new Set(['.js', '.mjs']);

function* walk(directory) {
  for (const entry of readdirSync(directory)) {
    if (skip.has(entry)) continue;
    const path = join(directory, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) yield* walk(path);
    else if (extensions.has(entry.slice(entry.lastIndexOf('.')))) yield path;
  }
}

let checked = 0;
let failed = 0;
for (const directory of roots) {
  for (const file of walk(join(root, directory))) {
    checked++;
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    } catch (error) {
      failed++;
      console.error(`语法错误：${file}`);
      console.error(String(error.stderr || error.message));
    }
  }
}
console.log(`语法检查：${checked} 个文件，${failed} 个失败`);
process.exit(failed ? 1 : 0);
