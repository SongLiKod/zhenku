import { decodeJson, remoteRequest } from './remote-http.js';

export const BAIDU_DRIVE_SCOPE = 'basic,netdisk';
export const BAIDU_AUTH_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/authorize';
export const BAIDU_TOKEN_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/token';

export function baiduRedirectUri(value) {
  return String(value || '').trim() || 'http://localhost';
}

export function buildBaiduDriveAuthUrl({
  clientId,
  redirectUri = 'http://localhost',
  scope = BAIDU_DRIVE_SCOPE,
  state = ''
} = {}) {
  const id = String(clientId || '').trim();
  if (!id) throw new Error('请先填写百度网盘开放平台 API Key');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: id,
    redirect_uri: baiduRedirectUri(redirectUri),
    scope,
    display: 'page'
  });
  if (state) params.set('state', state);
  return `${BAIDU_AUTH_ENDPOINT}?${params.toString()}`;
}

export function normalizeBaiduTokenResponse(data) {
  if (!data?.access_token) {
    throw new Error(data?.error_description || data?.error || '百度网盘授权响应缺少 access_token');
  }
  const expiresIn = Number(data.expires_in) || 2592000;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresIn,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: data.scope || '',
    tokenType: data.token_type || 'Bearer'
  };
}

async function getToken(params, { proxyUrl, signal } = {}) {
  const url = new URL(BAIDU_TOKEN_ENDPOINT);
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(name, String(value));
  }
  const response = await remoteRequest({
    method: 'GET',
    url: url.toString(),
    proxyUrl,
    signal
  });
  let data = null;
  try {
    data = decodeJson(response);
  } catch {
    data = null;
  }
  if (response.status < 200 || response.status >= 300 || data?.error) {
    throw new Error(
      data?.error_description || data?.error || `百度网盘授权请求失败：HTTP ${response.status}`
    );
  }
  return normalizeBaiduTokenResponse(data || {});
}

export async function exchangeBaiduAuthorizationCode({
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
  if (!id) throw new Error('缺少百度网盘 API Key');
  if (!secret) throw new Error('缺少百度网盘 Secret Key');
  if (!authCode) throw new Error('缺少百度网盘授权码');
  return getToken({
    grant_type: 'authorization_code',
    code: authCode,
    client_id: id,
    client_secret: secret,
    redirect_uri: baiduRedirectUri(redirectUri)
  }, { proxyUrl, signal });
}

export async function refreshBaiduAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  proxyUrl,
  signal
} = {}) {
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  if (!id) throw new Error('缺少百度网盘 API Key');
  if (!secret) throw new Error('缺少百度网盘 Secret Key');
  if (!refreshToken) throw new Error('缺少百度网盘 refresh_token，请重新授权');
  const tokens = await getToken({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: id,
    client_secret: secret
  }, { proxyUrl, signal });
  if (!tokens.refreshToken) tokens.refreshToken = refreshToken;
  return tokens;
}
