import { icon } from './icons.js';
import { openModal, toast } from './components.js';
import {
  setupSecurity,
  unlock,
  changePassword,
  securityState,
  importMasterKey,
  parseKeyDocument
} from '../services/security.js';
import { escapeHtml, formatDate } from '../utils.js';

function passwordFields({ oldPassword = false, confirm = true, newPassword = true } = {}) {
  return `
    ${oldPassword ? `
      <div class="field" style="margin-bottom:12px">
        <label class="field-label" for="kd-old">当前口令</label>
        <input class="input" id="kd-old" type="password" autocomplete="current-password" placeholder="输入当前口令" />
      </div>` : ''}
    <div class="field" style="margin-bottom:12px">
      <label class="field-label" for="kd-password">${oldPassword ? '新口令' : '口令'}</label>
      <input class="input" id="kd-password" type="password" autocomplete="${oldPassword ? 'new-password' : 'new-password'}" placeholder="至少 6 个字符" />
      <span class="field-desc">口令仅用于保护本机主密钥，不会上传到任何存储后端。</span>
    </div>
    ${confirm ? `
      <div class="field">
        <label class="field-label" for="kd-confirm">确认口令</label>
        <input class="input" id="kd-confirm" type="password" autocomplete="new-password" placeholder="再次输入口令" />
      </div>` : ''}
    <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
  `;
}

function readError(backdrop, message) {
  const box = backdrop.querySelector('.modal-error');
  if (!box) return;
  box.textContent = message;
  box.style.display = message ? 'block' : 'none';
}

function matchesPassword(backdrop) {
  const password = backdrop.querySelector('#kd-password')?.value || '';
  const confirm = backdrop.querySelector('#kd-confirm')?.value || '';
  if (password.length < 6) return { error: '口令至少需要 6 个字符' };
  if (confirm !== undefined && backdrop.querySelector('#kd-confirm') && password !== confirm) {
    return { error: '两次输入的口令不一致' };
  }
  return { password };
}

export function openSetupDialog({ reason = '' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const modal = openModal({
      title: '创建加密主密钥',
      sub: reason || '口令只保护本机主密钥，密钥本身不会上传',
      body: `
        ${passwordFields()}
        <div class="warn-box" style="margin-top:14px">
          ${icon('shieldOff', 16)}
          <div>请务必在创建后导出备份密钥。主密钥丢失后，加密素材将<strong>无法恢复</strong>，帧库不设后门。</div>
        </div>
      `,
      actions: [
        { label: '取消', onClick: () => finish(false) },
        {
          label: '创建密钥',
          variant: 'primary',
          icon: 'key',
          onClick: async (_close, backdrop) => {
            readError(backdrop, '');
            const { password, error } = matchesPassword(backdrop);
            if (error) {
              readError(backdrop, error);
              return false;
            }
            try {
              await setupSecurity(password);
              toast('主密钥已创建，请前往设置导出备份密钥', { type: 'ok', title: '加密已启用' });
              finish(true);
            } catch (err) {
              readError(backdrop, err.message);
              return false;
            }
          }
        }
      ],
      onMount(backdrop) {
        backdrop.querySelector('#kd-password')?.focus();
        bindEnter(backdrop, () => backdrop.querySelector('[data-action="1"]')?.click());
      },
      onClose: () => finish(false)
    });
    modal.element.querySelector('#kd-password')?.focus();
  });
}

export function openUnlockDialog({ reason = '' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const state = securityState();
    openModal({
      title: '解锁主密钥',
      sub: reason || `密钥指纹 ${state.fingerprint || '—'}`,
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="kd-password">加密口令</label>
          <input class="input" id="kd-password" type="password" autocomplete="current-password" placeholder="输入创建密钥时设置的口令" />
        </div>
        <div class="hint-box">${icon('info', 16)}<div>密钥仅保存在本机。若忘记口令，可导入此前导出的备份密钥文件。</div></div>
        <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
      `,
      actions: [
        { label: '取消', onClick: () => finish(false) },
        {
          label: '解锁',
          variant: 'primary',
          icon: 'unlock',
          onClick: async (_close, backdrop) => {
            readError(backdrop, '');
            const password = backdrop.querySelector('#kd-password')?.value || '';
            if (!password) {
              readError(backdrop, '请输入口令');
              return false;
            }
            try {
              await unlock(password);
              toast('主密钥已解锁', { type: 'ok' });
              finish(true);
            } catch (err) {
              readError(backdrop, err.message);
              return false;
            }
          }
        }
      ],
      onMount(backdrop) {
        backdrop.querySelector('#kd-password')?.focus();
        bindEnter(backdrop, () => backdrop.querySelector('[data-action="1"]')?.click());
      },
      onClose: () => finish(false)
    });
  });
}

export async function ensureUnlocked(reason = '') {
  const state = securityState();
  if (state.unlocked) return true;
  if (!state.configured) return openSetupDialog({ reason });
  return openUnlockDialog({ reason });
}

export function openChangePasswordDialog() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openModal({
      title: '修改保护口令',
      sub: '只更换口令的封装方式，不会重新加密已有素材',
      body: passwordFields({ oldPassword: true }),
      actions: [
        { label: '取消', onClick: () => finish(false) },
        {
          label: '更新口令',
          variant: 'primary',
          onClick: async (_close, backdrop) => {
            readError(backdrop, '');
            const oldPassword = backdrop.querySelector('#kd-old')?.value || '';
            const { password, error } = matchesPassword(backdrop);
            if (!oldPassword) {
              readError(backdrop, '请输入当前口令');
              return false;
            }
            if (error) {
              readError(backdrop, error);
              return false;
            }
            try {
              await changePassword(oldPassword, password);
              toast('保护口令已更新，已有素材仍可正常解密', { type: 'ok' });
              finish(true);
            } catch (err) {
              readError(backdrop, err.message);
              return false;
            }
          }
        }
      ],
      onMount(backdrop) {
        backdrop.querySelector('#kd-old')?.focus();
        bindEnter(backdrop, () => backdrop.querySelector('[data-action="1"]')?.click());
      },
      onClose: () => finish(false)
    });
  });
}

export function openImportKeyDialog() {
  return new Promise((resolve) => {
    let settled = false;
    let parsed = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openModal({
      title: '导入备份密钥',
      sub: '密钥文件等同于媒体解密权限，请确认来源可信',
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="kd-keyfile">密钥文件（.json）</label>
          <input class="input" id="kd-keyfile" type="file" accept=".json,application/json" />
          <div class="field-desc" id="kd-keyinfo">选择由帧库导出的密钥文件。</div>
        </div>
        <div class="field">
          <label class="field-label" for="kd-password">用口令保护（可选）</label>
          <input class="input" id="kd-password" type="password" autocomplete="new-password" placeholder="留空则仅本次会话有效" />
        </div>
        <div class="warn-box" style="margin-top:14px">${icon('alert', 16)}<div>仅本会话导入时，刷新页面后需要重新导入。若当前设备已有密钥且指纹不一致，导入会被拒绝。</div></div>
        <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
      `,
      actions: [
        { label: '取消', onClick: () => finish(false) },
        {
          label: '导入',
          variant: 'primary',
          icon: 'key',
          onClick: async (_close, backdrop) => {
            readError(backdrop, '');
            if (!parsed) {
              readError(backdrop, '请选择密钥文件');
              return false;
            }
            const password = backdrop.querySelector('#kd-password')?.value || '';
            if (password && password.length < 6) {
              readError(backdrop, '口令至少需要 6 个字符');
              return false;
            }
            try {
              await importMasterKey(parsed.key, password || null);
              toast(password ? '密钥已导入并受口令保护' : '密钥已导入（仅本次会话）', { type: 'ok' });
              finish(true);
            } catch (err) {
              readError(backdrop, err.message);
              return false;
            }
          }
        }
      ],
      onMount(backdrop) {
        const input = backdrop.querySelector('#kd-keyfile');
        const info = backdrop.querySelector('#kd-keyinfo');
        input?.addEventListener('change', async () => {
          readError(backdrop, '');
          parsed = null;
          const file = input.files?.[0];
          if (!file) return;
          try {
            const text = await file.text();
            parsed = parseKeyDocument(text);
            info.innerHTML = `已读取：指纹 <span class="fingerprint">${escapeHtml(parsed.fingerprint)}</span>${parsed.exportedAt ? ` · 导出于 ${escapeHtml(formatDate(parsed.exportedAt))}` : ''}`;
          } catch (err) {
            info.textContent = '文件解析失败';
            readError(backdrop, err.message);
          }
        });
        bindEnter(backdrop, () => backdrop.querySelector('[data-action="1"]')?.click());
      },
      onClose: () => finish(false)
    });
  });
}

function bindEnter(backdrop, handler) {
  backdrop.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handler();
    }
  });
}

export function openFingerprintCheck(state) {
  if (!state.fingerprint) return;
  openModal({
    title: '密钥指纹',
    sub: '用于在另一台设备上确认导入的是同一把主密钥',
    body: `
      <div class="fingerprint" style="display:block;padding:14px;font-size:14px;text-align:center;letter-spacing:.12em">${escapeHtml(state.fingerprint)}</div>
      <div class="hint-box" style="margin-top:14px">${icon('info', 16)}<div>指纹只是密钥的短摘要，不能用于还原密钥。请通过安全渠道核对，不要公开传播。</div></div>
    `,
    size: 'slim',
    actions: [{ label: '知道了', variant: 'primary' }]
  });
}
