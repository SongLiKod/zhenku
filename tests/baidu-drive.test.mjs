import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  baiduFileName,
  parseBaiduKey,
  sanitizeBaiduSegment
} from '../app/adapters/baidu-drive.js';
import {
  BAIDU_DRIVE_SCOPE,
  baiduRedirectUri,
  buildBaiduDriveAuthUrl,
  normalizeBaiduTokenResponse
} from '../app/adapters/baidu-drive-auth.js';

test('Baidu Drive path and key helpers', () => {
  assert.equal(sanitizeBaiduSegment('a/b:c*?"<>|'), 'a_b_c_');
  assert.equal(sanitizeBaiduSegment('   '), 'media');
  assert.equal(sanitizeBaiduSegment('', 'fallback'), 'fallback');

  assert.deepEqual(
    parseBaiduKey('bk_1::media_2::seg::7'),
    { backendId: 'bk_1', mediaId: 'media_2', kind: 'seg', index: '7' }
  );
  assert.equal(baiduFileName('bk::m::manifest::0'), 'manifest.json');
  assert.equal(baiduFileName('bk::m::poster::0'), 'poster.jpg');
  assert.equal(baiduFileName('bk::m::seg::3'), 'seg_0003.bin');
  assert.equal(baiduFileName('bk::m::other::0'), 'blob.bin');
  assert.equal(baiduFileName('bk::m::seg::0', { remoteName: 'a1b2c3d4.bin' }), 'a1b2c3d4.bin');
});

test('Baidu Drive OAuth URL and token normalization', () => {
  assert.equal(baiduRedirectUri(''), 'http://localhost');
  assert.equal(baiduRedirectUri('http://localhost:8080/callback'), 'http://localhost:8080/callback');

  const url = new URL(buildBaiduDriveAuthUrl({
    clientId: 'api-key',
    redirectUri: 'http://localhost',
    state: 'state-1'
  }));
  assert.equal(url.origin, 'https://openapi.baidu.com');
  assert.equal(url.pathname, '/oauth/2.0/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), 'api-key');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost');
  assert.equal(url.searchParams.get('scope'), BAIDU_DRIVE_SCOPE);
  assert.equal(url.searchParams.get('state'), 'state-1');
  assert.throws(() => buildBaiduDriveAuthUrl({}), /API Key/);

  const before = Date.now();
  const tokens = normalizeBaiduTokenResponse({
    access_token: 'access',
    refresh_token: 'refresh',
    expires_in: 2592000,
    scope: BAIDU_DRIVE_SCOPE
  });
  assert.equal(tokens.accessToken, 'access');
  assert.equal(tokens.refreshToken, 'refresh');
  assert.equal(tokens.expiresIn, 2592000);
  assert.ok(tokens.expiresAt >= before + 2592000 * 1000);
  assert.throws(() => normalizeBaiduTokenResponse({}), /access_token/);
});
