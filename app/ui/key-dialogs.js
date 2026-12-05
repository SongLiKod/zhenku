import { icon } from './icons.js';
import { openModal, toast, confirmDialog } from './components.js';
import {
  setupSecurity,
  setupDerivedForManifest,
  unlock,
  changePassword,
  changeKeyMode,
  convertToRandomKey,
  securityState,
  importMasterKey,
  parseKeyDocument,
  decryptKeyDocument,
  KEY_MODE_RANDOM,
  KEY_MODE_DERIVED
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

export function openSetupDialog({ reason = '', manifest = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const preferredMode = manifest?.cipher?.mode === KEY_MODE_DERIVED ? KEY_MODE_DERIVED : KEY_MODE_RANDOM;
    const modal = openModal({
      title: '创建加密主密钥',
      sub: reason || '选择密钥模式；固定密码便于跨设备，随机密钥更严格',
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="kd-mode">密钥模式</label>
          <select class="select" id="kd-mode">
            <option value="random" ${preferredMode === KEY_MODE_RANDOM ? 'selected' : ''}>随机密钥（推荐，最严格）</option>
            <option value="derived" ${preferredMode === KEY_MODE_DERIVED ? 'selected' : ''}>固定密码（相同口令跨设备）</option>
          </select>
          <div class="field-desc" id="kd-mode-desc"></div>
        </div>
        ${passwordFields()}
        <div class="warn-box" style="margin-top:14px">
          ${icon('shieldOff', 16)}
          <div>请务必在创建后导出备份密钥。固定密码模式虽然方便，但口令泄露等同于密钥泄露；随机密钥模式更严格。</div>
        </div>
        <div class="info-box" style="margin-top:10px">
          ${icon('info', 16)}
          <div>固定密码：任何设备输入相同口令即可解密（只对之后用该模式加密的素材生效）。随机密钥：换设备必须导入密钥文件。如果素材是另一台设备用随机密钥加密的，请取消并到“设置 → 安全 → 导入备份密钥”。</div>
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
            const mode = backdrop.querySelector('#kd-mode')?.value || KEY_MODE_RANDOM;
            const { password, error } = matchesPassword(backdrop);
            if (error) {
              readError(backdrop, error);
              return false;
            }
            try {
              if (mode === KEY_MODE_DERIVED && manifest?.encrypted) {
                await setupDerivedForManifest(password, manifest);
              } else if (mode === KEY_MODE_RANDOM && manifest?.encrypted) {
                const ok = await confirmDialog({
                  title: '创建随机密钥？',
                  message:
                    '当前素材可能不是用这把新密钥加密的，创建后仍然无法打开。要打开它，请选择“固定密码”或导入原密钥。',
                  confirmText: '仍然创建',
                  danger: true
                });
                if (!ok) return false;
                await setupSecurity(password, { mode });
              } else {
                await setupSecurity(password, { mode });
              }
              toast(
                mode === KEY_MODE_DERIVED
                  ? '固定密码密钥已创建；换设备输入相同口令即可解密'
                  : '主密钥已创建，请前往设置导出备份密钥',
                { type: 'ok', title: '加密已启用' }
              );
              finish(true);
            } catch (err) {
              readError(backdrop, err.message);
              return false;
            }
          }
        }
      ],
      onMount(backdrop) {
        const select = backdrop.querySelector('#kd-mode');
        const desc = backdrop.querySelector('#kd-mode-desc');
        const update = () => {
          if (!desc) return;
          desc.textContent =
            select?.value === KEY_MODE_DERIVED
              ? '固定密码：主密钥由口令直接派生，任意设备输入相同口令即可解密。安全性取决于口令强度，建议使用长口令。'
              : '随机密钥：本机随机生成主密钥，口令只保护它；换设备必须导入密钥文件。';
        };
        select?.addEventListener('change', update);
        update();
        backdrop.querySelector('#kd-password')?.focus();
        bindEnter(backdrop, () => backdrop.querySelector('[data-action="1"]')?.click());
      },
      onClose: () => finish(false)
    });
    modal.element.querySelector('#kd-password')?.focus();
  });
}

export function openUnlockDialog({ reason = '', manifest = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const state = securityState();
    const modeLabel = state.mode === KEY_MODE_DERIVED ? '固定密码' : '随机密钥';
    openModal({
      title: '解锁主密钥',
      sub: reason || `${modeLabel} · 密钥指纹 ${state.fingerprint || '—'}`,
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="kd-password">加密口令</label>
          <input class="input" id="kd-password" type="password" autocomplete="current-password" placeholder="输入创建密钥时设置的口令" />
        </div>
        <div class="hint-box">${icon('info', 16)}<div>${state.mode === KEY_MODE_DERIVED
          ? '输入创建时设置的固定密码；相同口令在其它设备也能解密该模式素材。'
          : '密钥仅保存在本机。相同口令不会在其它设备生成相同密钥；要打开另一台设备加密的素材，请导入那台设备导出的备份密钥文件。'}</div></div>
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

export async function ensureUnlocked(reason = '', manifest = null) {
  const state = securityState();
  if (state.unlocked) return true;
  if (!state.configured) return openSetupDialog({ reason, manifest });
  return openUnlockDialog({ reason, manifest });
}

/**
 * 固定密码 → 随机密钥：主密钥保持不变，只换口令和封装方式。
 * 这样已有加密素材不需要重加密，之后也能自由修改口令。
 */
export function openConvertToRandomDialog() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const state = securityState();
    const needCurrent = !state.unlocked;
    openModal({
      title: '转换为随机密钥',
      sub: '固定密码模式下，口令就是主密钥；直接改口令会让已有素材无法解密',
      body: `
        <div class="info-box">${icon('info', 16)}<div>转换时主密钥保持不变，已有加密素材仍可解密。转换后可以自由修改口令；但换设备必须导出并导入密钥文件。</div></div>
        <div style="height:12px"></div>
        ${passwordFields({ oldPassword: needCurrent })}
        <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
      `,
      actions: [
        { label: '取消', onClick: () => finish(false) },
        {
          label: '转换',
          variant: 'primary',
          icon: 'key',
          onClick: async (_close, backdrop) => {
            readError(backdrop, '');
            const current = needCurrent ? backdrop.querySelector('#kd-old')?.value || '' : null;
            if (needCurrent && !current) {
              readError(backdrop, '请输入当前固定密码');
              return false;
            }
            const { password, error } = matchesPassword(backdrop);
            if (error) {
              readError(backdrop, error);
              return false;
            }
            try {
              await convertToRandomKey(password, current);
              toast('已转换为随机密钥；以后可以自由修改口令。换设备请导出并导入密钥文件。', {
                type: 'ok',
                title: '已转换'
              });
              finish(true);
            } catch (err) {
              readError(backdrop, err.message);
              return false;
            }
          }
        }
      ],
      onMount(backdrop) {
        backdrop.querySelector(needCurrent ? '#kd-old' : '#kd-password')?.focus();
        bindEnter(backdrop, () => backdrop.querySelector('[data-action="1"]')?.click());
      },
      onClose: () => finish(false)
    });
  });
}

export function openChangePasswordDialog() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const state = securityState();
    const currentMode = state.mode || KEY_MODE_RANDOM;
    const modal = openModal({
      title: '修改密钥',
      sub: '可以修改保护口令，也可以在随机密钥 / 固定密码之间切换',
      body: `
        <div class="field" style="margin-bottom:12px">
          <label class="field-label" for="kd-mode">密钥模式</label>
          <select class="select" id="kd-mode">
            <option value="random" ${currentMode === KEY_MODE_RANDOM ? 'selected' : ''}>随机密钥（推荐，最严格）</option>
            <option value="derived" ${currentMode === KEY_MODE_DERIVED ? 'selected' : ''}>固定密码（相同口令跨设备）</option>
          </select>
          <div class="field-desc" id="kd-mode-desc"></div>
        </div>
        ${passwordFields({ oldPassword: true })}
        <div class="info-box" id="kd-mode-warning" style="margin-top:10px"></div>
        <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
      `,
      actions: [
        { label: '取消', onClick: () => finish(false) },
        {
          label: '保存',
          variant: 'primary',
          icon: 'key',
          onClick: async (_close, backdrop) => {
            readError(backdrop, '');
            const targetMode = backdrop.querySelector('#kd-mode')?.value || KEY_MODE_RANDOM;
            const current = backdrop.querySelector('#kd-old')?.value || '';
            const { password, error } = matchesPassword(backdrop);
            if (!current) {
              readError(backdrop, '请输入当前口令');
              return false;
            }
            if (error) {
              readError(backdrop, error);
              return false;
            }
            const willReplaceKey = targetMode === KEY_MODE_DERIVED
              && (currentMode !== KEY_MODE_DERIVED || password !== current);
            const modeChanged = targetMode !== currentMode;
            if (willReplaceKey || modeChanged) {
              const ok = await confirmDialog({
                title: willReplaceKey ? '更换主密钥？' : '切换密钥模式？',
                message: willReplaceKey
                  ? '切换为固定密码（或更换固定密码）会生成新的主密钥。之前用旧密钥加密的素材将无法解密，除非重新导入旧密钥文件。建议先导出当前密钥。是否继续？'
                  : '密钥模式将改变，但主密钥保持不变，已有加密素材仍可解密。之后换设备将需要导入密钥文件。是否继续？',
                confirmText: willReplaceKey ? '仍然更换' : '继续',
                danger: willReplaceKey
              });
              if (!ok) return false;
            }
            try {
              const result = await changeKeyMode(current, password, targetMode);
              toast(
                result.keyChanged
                  ? '已更换主密钥；旧加密素材需要重新导入旧密钥才能解密'
                  : '密钥已更新，已有加密素材仍可正常解密',
                { type: result.keyChanged ? 'warn' : 'ok' }
              );
              finish(true);
            } catch (err) {
              readError(backdrop, err.message);
              return false;
            }
          }
        }
      ],
      onMount(backdrop) {
        const select = backdrop.querySelector('#kd-mode');
        const desc = backdrop.querySelector('#kd-mode-desc');
        const warning = backdrop.querySelector('#kd-mode-warning');
        const update = () => {
          const targetMode = select?.value || KEY_MODE_RANDOM;
          const current = backdrop.querySelector('#kd-old')?.value || '';
          const next = backdrop.querySelector('#kd-password')?.value || '';
          const willReplaceKey = targetMode === KEY_MODE_DERIVED
            && (currentMode !== KEY_MODE_DERIVED || next !== current);
          const modeChanged = targetMode !== currentMode;
          if (desc) {
            desc.textContent = targetMode === KEY_MODE_DERIVED
              ? '固定密码：主密钥由口令直接派生，任意设备输入相同口令即可解密；安全性取决于口令强度。'
              : '随机密钥：本机随机生成主密钥，口令只保护它；换设备必须导入密钥文件。';
          }
          if (warning) {
            warning.className = willReplaceKey ? 'warn-box' : 'info-box';
            warning.innerHTML = willReplaceKey
              ? `${icon('alert', 16)}<div><strong>会更换主密钥：</strong>之前用旧密钥加密的素材将无法解密，除非重新导入旧密钥。建议先导出当前密钥。</div>`
              : modeChanged
                ? `${icon('info', 16)}<div>模式将改变，但主密钥保持不变；已有加密素材仍可解密。之后换设备需要导入密钥文件。</div>`
                : `${icon('info', 16)}<div>只更新保护口令，主密钥和已有加密素材都不受影响。</div>`;
          }
        };
        select?.addEventListener('change', update);
        backdrop.querySelector('#kd-old')?.addEventListener('input', update);
        backdrop.querySelector('#kd-password')?.addEventListener('input', update);
        backdrop.querySelector('#kd-old')?.focus();
        bindEnter(backdrop, () => backdrop.querySelector('[data-action="1"]')?.click());
        update();
      },
      onClose: () => finish(false)
    });
    modal.element.querySelector('#kd-old')?.focus();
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
        <div class="field" id="kd-filePasswordField" style="display:none;margin-bottom:12px">
          <label class="field-label" for="kd-file-password">密钥文件口令</label>
          <input class="input" id="kd-file-password" type="password" autocomplete="current-password" placeholder="输入导出时设置的文件口令" />
          <span class="field-desc">受口令保护的密钥文件必须先解开，才能导入主密钥。</span>
        </div>
        <div class="field">
          <label class="field-label" for="kd-password">用新口令保护本机密钥（可选）</label>
          <input class="input" id="kd-password" type="password" autocomplete="new-password" placeholder="留空则仅本次会话有效" />
        </div>
        <div class="warn-box" style="margin-top:14px">${icon('alert', 16)}<div>仅本会话导入时，刷新页面后需要重新导入。若当前设备已有不同密钥，导入前会询问是否替换。</div></div>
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
              let rawKey = parsed.key;
              if (parsed.protected) {
                const filePassword = backdrop.querySelector('#kd-file-password')?.value || '';
                if (!filePassword) {
                  readError(backdrop, '请输入密钥文件口令');
                  return false;
                }
                rawKey = await decryptKeyDocument(parsed, filePassword);
              }
              try {
                await importMasterKey(rawKey, password || null);
              } catch (err) {
                if (err.code !== 'KEY_MISMATCH') throw err;
                const ok = await confirmDialog({
                  title: '替换本机密钥？',
                  message: `${err.message} 如果这个密钥来自加密素材的另一台设备，请选择“仍然导入”。`,
                  confirmText: '仍然导入',
                  danger: true
                });
                if (!ok) return false;
                await importMasterKey(rawKey, password || null, { replace: true });
              }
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
          const filePasswordField = backdrop.querySelector('#kd-filePasswordField');
          if (filePasswordField) filePasswordField.style.display = 'none';
          const file = input.files?.[0];
          if (!file) return;
          try {
            const text = await file.text();
            parsed = parseKeyDocument(text);
            if (filePasswordField) filePasswordField.style.display = parsed.protected ? '' : 'none';
            info.innerHTML = `已读取：${parsed.protected ? '受口令保护 · ' : ''}指纹 <span class="fingerprint">${escapeHtml(parsed.fingerprint || '—')}</span>${parsed.exportedAt ? ` · 导出于 ${escapeHtml(formatDate(parsed.exportedAt))}` : ''}`;
            if (parsed.protected) backdrop.querySelector('#kd-file-password')?.focus();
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

/**
 * 导出密钥前询问文件口令。
 * 返回 false 表示取消，返回 { password: string|null } 表示确认导出。
 */
export function openExportKeyDialog() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openModal({
      title: '导出备份密钥',
      sub: '导出文件等同于全部加密媒体的解密权限',
      body: `
        <div class="warn-box">${icon('alert', 16)}<div>请保存到离线介质，切勿上传到任何存储后端或聊天工具。任何拿到密钥文件的人都能解密你的加密素材。</div></div>
        <div class="field" style="margin-top:14px">
          <label class="field-label" for="kd-export-password">文件口令（推荐，至少 6 个字符）</label>
          <input class="input" id="kd-export-password" type="password" autocomplete="new-password" placeholder="留空将导出未加密密钥文件" />
        </div>
        <div class="field">
          <label class="field-label" for="kd-export-confirm">确认文件口令</label>
          <input class="input" id="kd-export-confirm" type="password" autocomplete="new-password" placeholder="再次输入文件口令" />
          <span class="field-desc">设置口令后，导入密钥文件时同样需要输入该口令。</span>
        </div>
        <div class="modal-error" style="display:none;margin-top:10px;color:var(--danger);font-size:11.5px"></div>
      `,
      actions: [
        { label: '取消', onClick: () => finish(false) },
        {
          label: '导出',
          variant: 'primary',
          icon: 'download',
          onClick: async (_close, backdrop) => {
            readError(backdrop, '');
            const password = backdrop.querySelector('#kd-export-password')?.value || '';
            const confirm = backdrop.querySelector('#kd-export-confirm')?.value || '';
            if (!password && !confirm) {
              finish({ password: null });
              return true;
            }
            if (password.length < 6) {
              readError(backdrop, '文件口令至少需要 6 个字符');
              return false;
            }
            if (password !== confirm) {
              readError(backdrop, '两次输入的文件口令不一致');
              return false;
            }
            finish({ password });
            return true;
          }
        }
      ],
      onMount(backdrop) {
        backdrop.querySelector('#kd-export-password')?.focus();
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
