import { decodeJson, remoteRequest } from './remote-http.js';

export const ALIYUN_DRIVE_SCOPE = 'user:base,file:all:read,file:all:write';
export const ALIYUN_AUTH_ENDPOINT = 'https://openapi.alipan.com/oauth/authorize';
export const ALIYUN_TOKEN_ENDPOINT = 'https://openapi.alipan.com/oauth/access_token';

export function aliyunRedirectUri(value) {
  return String(value || '').trim() || 'http://localhost';
}

export function buildAliyunDriveAuthUrl({
  clientId,
  redirectUri = 'http://localhost',
  scope = ALIYUN_DRIVE_SCOPE,
  state = ''
} = {}) {
  const id = String(clientId || '').trim();
  if (!id) throw new Error('请先填写阿里云盘开放平台 client_id');
  const params = new URLSearchParams({
    client_id: id,
    redirect_uri: aliyunRedirectUri(redirectUri),
    response_type: 'code',
    scope
  });
  if (state) params.set('state', state);
  return `${ALIYUN_AUTH_ENDPOINT}?${params.toString()}`;
}

export function normalizeAliyunTokenResponse(data) {
  if (!data?.access_token) throw new Error('阿里云盘授权响应缺少 access_token');
  const expiresIn = Number(data.expires_in) || 7200;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresIn,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: data.scope || '',
    tokenType: data.token_type || 'Bearer'
  };
}

async function postJson(values, { proxyUrl, signal } = {}) {
  const response = await remoteRequest({
    method: 'POST',
    url: ALIYUN_TOKEN_ENDPOINT,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(values),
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
    data?.message || data?.error_description || data?.error || `阿里云盘授权请求失败：HTTP ${response.status}`
  );
  error.code = data?.code || data?.error || `HTTP_${response.status}`;
  error.status = response.status;
  throw error;
}

export async function exchangeAliyunAuthorizationCode({
  clientId,
  clientSecret,
  code,
  redirectUri = 'http://localhost',
  proxyUrl,
  signal
} = {}) {
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  const authCode = String(code || '').trim();
  if (!id) throw new Error('缺少阿里云盘 client_id');
  if (!secret) throw new Error('缺少阿里云盘 client_secret');
  if (!authCode) throw new Error('缺少阿里云盘授权码');
  const data = await postJson({
    client_id: id,
    client_secret: secret,
    grant_type: 'authorization_code',
    code: authCode,
    redirect_uri: aliyunRedirectUri(redirectUri)
  }, { proxyUrl, signal });
  return normalizeAliyunTokenResponse(data);
}

export async function refreshAliyunAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  proxyUrl,
  signal
} = {}) {
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  if (!id) throw new Error('缺少阿里云盘 client_id');
  if (!secret) throw new Error('缺少阿里云盘 client_secret');
  if (!refreshToken) throw new Error('缺少阿里云盘 refresh_token，请重新授权');
  const data = await postJson({
    client_id: id,
    client_secret: secret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken
  }, { proxyUrl, signal });
  const tokens = normalizeAliyunTokenResponse(data);
  if (!tokens.refreshToken) tokens.refreshToken = refreshToken;
  return tokens;
}
