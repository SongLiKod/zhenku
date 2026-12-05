import { dbAdd, dbAll, dbClear, dbDelete } from '../db.js';

const MAX_LOGS = 800;

export async function log(level, scope, message, meta = null) {
  try {
    await dbAdd('logs', {
      level: ['info', 'warn', 'error'].includes(level) ? level : 'info',
      scope,
      message: String(message),
      meta: meta ? sanitizeMeta(meta) : null,
      time: new Date().toISOString()
    });
    await trim();
  } catch (error) {
    console.warn('日志写入失败', error);
  }
}

function sanitizeMeta(meta) {
  const out = {};
  for (const [key, value] of Object.entries(meta)) {
    if (/key|password|secret|token|nonce|tag/i.test(key)) {
      out[key] = '[redacted]';
    } else if (typeof value === 'string' && value.length > 300) {
      out[key] = value.slice(0, 300) + '…';
    } else {
      out[key] = value;
    }
  }
  return out;
}

async function trim() {
  const all = await dbAll('logs');
  if (all.length <= MAX_LOGS) return;
  const sorted = all.sort((a, b) => a.id - b.id);
  const remove = sorted.slice(0, all.length - MAX_LOGS + 100);
  await Promise.all(remove.map((item) => dbDelete('logs', item.id)));
}

export async function getLogs({ level = 'all', scope = 'all', limit = 300 } = {}) {
  const all = await dbAll('logs');
  return all
    .filter((item) => (level === 'all' ? true : item.level === level))
    .filter((item) => (scope === 'all' ? true : item.scope === scope))
    .sort((a, b) => b.id - a.id)
    .slice(0, limit);
}

export async function clearLogs() {
  await dbClear('logs');
}

export function logsToText(logs) {
  return logs
    .slice()
    .reverse()
    .map((item) => `[${item.time}] [${item.level.toUpperCase()}] [${item.scope}] ${item.message}${item.meta ? ' ' + JSON.stringify(item.meta) : ''}`)
    .join('\n');
}
