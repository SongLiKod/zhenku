import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aliyunFileName,
  parseAliyunKey,
  sanitizeAliyunSegment
} from '../app/adapters/aliyun-drive.js';
import {
  ALIYUN_DRIVE_SCOPE,
  aliyunRedirectUri,
  buildAliyunDriveAuthUrl,
  normalizeAliyunTokenResponse
} from '../app/adapters/aliyun-drive-auth.js';

test('Aliyun Drive path and key helpers', () => {
  assert.equal(sanitizeAliyunSegment('a/b:c*?"<>|'), 'a_b_c_');
  assert.equal(sanitizeAliyunSegment('   '), 'media');
  assert.equal(sanitizeAliyunSegment('', 'fallback'), 'fallback');

  assert.deepEqual(
    parseAliyunKey('bk_1::media_2::seg::7'),
    { backendId: 'bk_1', mediaId: 'media_2', kind: 'seg', index: '7' }
  );
  assert.equal(aliyunFileName('bk::m::manifest::0'), 'manifest.json');
  assert.equal(aliyunFileName('bk::m::poster::0'), 'poster.jpg');
  assert.equal(aliyunFileName('bk::m::seg::3'), 'seg_0003.bin');
  assert.equal(aliyunFileName('bk::m::other::0'), 'blob.bin');
  assert.equal(aliyunFileName('bk::m::seg::0', { remoteName: 'a1b2c3d4.bin' }), 'a1b2c3d4.bin');
});

test('Aliyun Drive OAuth URL and token normalization', () => {
  assert.equal(aliyunRedirectUri(''), 'http://localhost');
  assert.equal(aliyunRedirectUri('http://localhost:8080/callback'), 'http://localhost:8080/callback');

  const url = new URL(buildAliyunDriveAuthUrl({
    clientId: 'client-id',
    redirectUri: 'http://localhost',
    state: 'state-1'
  }));
  assert.equal(url.origin, 'https://openapi.alipan.com');
  assert.equal(url.pathname, '/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'client-id');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), ALIYUN_DRIVE_SCOPE);
  assert.equal(url.searchParams.get('state'), 'state-1');
  assert.throws(() => buildAliyunDriveAuthUrl({}), /client_id/);

  const before = Date.now();
  const tokens = normalizeAliyunTokenResponse({
    access_token: 'access',
    refresh_token: 'refresh',
    expires_in: 7200,
    scope: ALIYUN_DRIVE_SCOPE
  });
  assert.equal(tokens.accessToken, 'access');
  assert.equal(tokens.refreshToken, 'refresh');
  assert.equal(tokens.expiresIn, 7200);
  assert.ok(tokens.expiresAt >= before + 7200 * 1000);
  assert.throws(() => normalizeAliyunTokenResponse({}), /access_token/);
});
