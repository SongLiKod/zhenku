import { decodeJson, formEncode, remoteRequest } from './remote-http.js';

export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
export const GOOGLE_DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';

export function googleRedirectUri(value) {
  const text = String(value || '').trim();
  return text || 'http://localhost';
}

export function buildGoogleDriveAuthUrl({
  clientId,
  redirectUri = 'http://localhost',
  scope = GOOGLE_DRIVE_SCOPE,
  state = ''
} = {}) {
  const id = String(clientId || '').trim();
  if (!id) throw new Error('请先填写 Google OAuth client_id');
  const params = new URLSearchParams({
    client_id: id,
    redirect_uri: googleRedirectUri(redirectUri),
    response_type: 'code',
    scope,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true'
  });
  if (state) params.set('state', state);
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export function normalizeGoogleTokenResponse(data) {
  if (!data?.access_token) throw new Error('Google 授权响应缺少 access_token');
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

async function postToken(values, { proxyUrl, signal } = {}) {
  const response = await remoteRequest({
    method: 'POST',
    url: GOOGLE_TOKEN_ENDPOINT,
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
    data?.error_description || data?.error || `Google 授权请求失败：HTTP ${response.status}`
  );
  error.code = data?.error || `HTTP_${response.status}`;
  error.status = response.status;
  throw error;
}

export async function exchangeGoogleAuthorizationCode({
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
  if (!id) throw new Error('缺少 Google OAuth client_id');
  if (!secret) throw new Error('缺少 Google OAuth client_secret');
  if (!authCode) throw new Error('缺少 Google 授权码');
  const data = await postToken({
    code: authCode,
    client_id: id,
    client_secret: secret,
    redirect_uri: googleRedirectUri(redirectUri),
    grant_type: 'authorization_code'
  }, { proxyUrl, signal });
  return normalizeGoogleTokenResponse(data);
}

export async function refreshGoogleAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  proxyUrl,
  signal
} = {}) {
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  if (!id) throw new Error('缺少 Google OAuth client_id');
  if (!secret) throw new Error('缺少 Google OAuth client_secret');
  if (!refreshToken) throw new Error('缺少 Google refresh_token，请重新授权');
  const data = await postToken({
    client_id: id,
    client_secret: secret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  }, { proxyUrl, signal });
  const tokens = normalizeGoogleTokenResponse(data);
  if (!tokens.refreshToken) tokens.refreshToken = refreshToken;
  return tokens;
}
