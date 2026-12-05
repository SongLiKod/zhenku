import { getLogs, clearLogs, logsToText } from '../../services/logs.js';
import { pageHead, emptyState, toast, confirmDialog } from '../../ui/components.js';
import { icon } from '../../ui/icons.js';
import {
  downloadBlob,
  escapeHtml,
  formatDate
} from '../../utils.js';

export async function render(root) {
  let level = 'all';
  let scope = 'all';

  root.innerHTML = `
    ${pageHead({
      eyebrow: 'DIAGNOSTICS',
      title: '运行日志',
      sub: '记录切片、上传、播放与密钥操作的脱敏事件，便于排查失败原因。',
      actions: `
        <button class="btn ghost" id="exportLogs">${icon('download')}导出</button>
        <button class="btn danger" id="clearLogs">${icon('trash')}清空</button>
      `
    })}
    <div class="toolbar">
      <div class="filter-chips" id="levelChips">
        ${[['all', '全部'], ['info', '信息'], ['warn', '警告'], ['error', '错误']].map(([value, label]) => `<button class="chip ${value === 'all' ? 'active' : ''}" data-level="${value}">${label}</button>`).join('')}
      </div>
      <select class="select" id="scopeFilter" style="width:auto;min-height:34px">
        <option value="all">全部模块</option>
        <option value="app">应用</option>
        <option value="slice">切片</option>
        <option value="upload">上传</option>
        <option value="playback">播放</option>
        <option value="security">安全</option>
        <option value="media">媒体</option>
        <option value="import">导入</option>
        <option value="export">导出</option>
        <option value="cache">缓存</option>
        <option value="backends">存储后端</option>
      </select>
      <button class="btn sm ghost" id="refreshLogs" style="margin-left:auto">${icon('refresh', 13)}刷新</button>
    </div>
    <div class="card"><div class="card-body" id="logContainer"></div></div>
  `;

  const container = root.querySelector('#logContainer');

  async function draw() {
    const logs = await getLogs({ level, scope, limit: 400 });
    if (!logs.length) {
      container.innerHTML = emptyState({
        iconName: 'logs',
        title: '暂无日志',
        desc: '执行一次导入或播放后，脱敏事件会出现在这里。'
      });
      return;
    }
    container.innerHTML = `
      <div class="log-list">
        ${logs.map((item) => `
          <div class="log-item" title="${escapeHtml(item.meta ? JSON.stringify(item.meta) : '')}">
            <span class="log-time">${formatDate(item.time).slice(5)}</span>
            <span class="log-level ${item.level}">${item.level}</span>
            <span class="log-msg"><span class="log-scope">[${escapeHtml(item.scope)}]</span>${escapeHtml(item.message)}${item.meta ? `<span class="muted small"> · ${escapeHtml(JSON.stringify(item.meta))}</span>` : ''}</span>
          </div>
        `).join('')}
      </div>
    `;
  }

  root.querySelector('#levelChips')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-level]');
    if (!chip) return;
    level = chip.dataset.level;
    root.querySelectorAll('[data-level]').forEach((item) => item.classList.toggle('active', item === chip));
    draw();
  });

  root.querySelector('#scopeFilter')?.addEventListener('change', (event) => {
    scope = event.target.value;
    draw();
  });

  root.querySelector('#refreshLogs')?.addEventListener('click', async () => {
    await draw();
    toast('日志已刷新', { type: 'ok' });
  });

  root.querySelector('#exportLogs')?.addEventListener('click', async () => {
    const logs = await getLogs({ level, scope, limit: 1000 });
    downloadBlob(new Blob([logsToText(logs)], { type: 'text/plain;charset=utf-8' }), `zhenku-logs-${Date.now()}.txt`);
    toast('日志已导出', { type: 'ok' });
  });

  root.querySelector('#clearLogs')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空运行日志',
      message: '将删除全部脱敏日志，不影响媒体与密钥。',
      confirmText: '清空',
      danger: true
    });
    if (!ok) return;
    await clearLogs();
    await draw();
    toast('日志已清空', { type: 'ok' });
  });

  await draw();
  return () => {};
}
