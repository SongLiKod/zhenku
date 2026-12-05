import { sleep } from '../utils.js';
import { decodeJson, formEncode, remoteRequest } from './remote-http.js';

export const ONEDRIVE_DEFAULT_SCOPE = 'offline_access Files.ReadWrite';

export function normalizeTenant(tenant) {
  const value = String(tenant || '').trim();
  return value || 'common';
}

export function onedriveDeviceCodeEndpoint(tenant) {
  return `https://login.microsoftonline.com/${encodeURIComponent(normalizeTenant(tenant))}/oauth2/v2.0/devicecode`;
}

export function onedriveTokenEndpoint(tenant) {
  return `https://login.microsoftonline.com/${encodeURIComponent(normalizeTenant(tenant))}/oauth2/v2.0/token`;
}

export function normalizeTokenResponse(data) {
  if (!data?.access_token) throw new Error('OneDrive 授权响应缺少 access_token');
  const expiresIn = Number(data.expires_in) || 3600;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresIn,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: data.scope || '',
    tokenType: data.token_type || 'Bearer'
  };
}

async function postForm(url, values, { proxyUrl, signal } = {}) {
  const response = await remoteRequest({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: formEncode(values),
    proxyUrl,
    signal
  });
  let data = null;
  try {
    data = decodeJson(response);
  } catch {
    data = null;
  }
  if (response.status >= 200 && response.status < 300) return data || {};
  const error = new Error(
    data?.error_description || data?.error || `OneDrive 授权请求失败：HTTP ${response.status}`
  );
  error.code = data?.error || `HTTP_${response.status}`;
  error.status = response.status;
  throw error;
}

export async function startOneDriveDeviceCode({
  clientId,
  tenant = 'common',
  scope = ONEDRIVE_DEFAULT_SCOPE,
  proxyUrl,
  signal
} = {}) {
  const id = String(clientId || '').trim();
  if (!id) throw new Error('请先填写 Azure 应用的 client_id');
  const data = await postForm(
    onedriveDeviceCodeEndpoint(tenant),
    { client_id: id, scope },
    { proxyUrl, signal }
  );
  if (!data.device_code || !data.user_code) {
    throw new Error('OneDrive 设备代码响应不完整');
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || 'https://microsoft.com/devicelogin',
    verificationUriComplete: data.verification_uri_complete || '',
    expiresIn: Number(data.expires_in) || 900,
    interval: Number(data.interval) || 5,
    message: data.message || ''
  };
}

export async function pollOneDriveDeviceCode({
  clientId,
  tenant = 'common',
  scope = ONEDRIVE_DEFAULT_SCOPE,
  deviceCode,
  interval = 5,
  expiresIn = 900,
  proxyUrl,
  signal,
  onTick
} = {}) {
  const id = String(clientId || '').trim();
  if (!id || !deviceCode) throw new Error('设备代码授权参数不完整');
  const deadline = Date.now() + Math.max(30, Number(expiresIn) || 900) * 1000;
  let waitMs = Math.max(1, Number(interval) || 5) * 1000;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('已取消 OneDrive 授权');
    onTick?.();
    await sleep(waitMs);
    if (signal?.aborted) throw new Error('已取消 OneDrive 授权');
    try {
      const data = await postForm(
        onedriveTokenEndpoint(tenant),
        {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          client_id: id,
          device_code: deviceCode,
          scope
        },
        { proxyUrl, signal }
      );
      return normalizeTokenResponse(data);
    } catch (error) {
      if (error.code === 'authorization_pending') continue;
      if (error.code === 'slow_down') {
        waitMs += 5000;
        continue;
      }
      if (error.code === 'expired_token' || error.code === 'code_expired') {
        throw new Error('设备代码已过期，请重新点击“连接 OneDrive”');
      }
      if (error.code === 'authorization_declined') {
        throw new Error('OneDrive 授权被拒绝');
      }
      throw error;
    }
  }
  throw new Error('等待 OneDrive 授权超时，请重新连接');
}

export async function refreshOneDriveAccessToken({
  clientId,
  tenant = 'common',
  scope = ONEDRIVE_DEFAULT_SCOPE,
  refreshToken,
  proxyUrl,
  signal
} = {}) {
  const id = String(clientId || '').trim();
  if (!id) throw new Error('缺少 Azure 应用 client_id');
  if (!refreshToken) throw new Error('缺少 OneDrive refresh_token，请重新连接');
  const data = await postForm(
    onedriveTokenEndpoint(tenant),
    {
      grant_type: 'refresh_token',
      client_id: id,
      refresh_token: refreshToken,
      scope
    },
    { proxyUrl, signal }
  );
  const tokens = normalizeTokenResponse(data);
  // Microsoft 有时不返回新的 refresh_token，此时继续使用旧的。
  if (!tokens.refreshToken) tokens.refreshToken = refreshToken;
  return tokens;
}
