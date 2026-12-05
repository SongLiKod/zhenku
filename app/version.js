/**
 * 客户端版本从仓库根目录的 version.json 读取；不要在这里写死版本号。
 * APP_VERSION / APP_BUILD 是 ESM live binding，main.js 启动时 await loadVersionInfo() 后更新。
 */
export let APP_VERSION = '0.0.0';
export let APP_BUILD = '';

export async function loadVersionInfo() {
  try {
    const response = await fetch(new URL('../version.json', import.meta.url), { cache: 'no-store' });
    if (!response.ok) return null;
    const data = await response.json();
    if (data?.version) APP_VERSION = String(data.version);
    if (data?.build) APP_BUILD = String(data.build);
    return data;
  } catch {
    return null;
  }
}
