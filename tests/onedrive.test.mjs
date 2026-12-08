import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  oneDriveChildrenUrl,
  oneDriveContentUrl,
  oneDriveFileName,
  oneDriveItemUrl,
  parseOneDriveKey,
  sanitizeOneDrivePath,
  sanitizeOneDriveSegment
} from '../app/adapters/onedrive.js';
import {
  normalizeTenant,
  normalizeTokenResponse,
  onedriveDeviceCodeEndpoint,
  onedriveTokenEndpoint
} from '../app/adapters/onedrive-auth.js';

test('OneDrive path and key helpers', () => {
  assert.equal(sanitizeOneDriveSegment('a/b:c*?"<>|'), 'a_b_c_');
  assert.equal(sanitizeOneDriveSegment('   '), 'media');
  assert.equal(sanitizeOneDriveSegment('', 'fallback'), 'fallback');
  assert.equal(sanitizeOneDrivePath('/Zhenku//媒体 1/'), 'Zhenku/媒体 1');

  const key = parseOneDriveKey('bk_1::media_2::seg::7');
  assert.deepEqual(key, { backendId: 'bk_1', mediaId: 'media_2', kind: 'seg', index: '7' });
  assert.equal(oneDriveFileName('bk::m::manifest::0'), 'manifest.json');
  assert.equal(oneDriveFileName('bk::m::poster::0'), 'poster.jpg');
  assert.equal(oneDriveFileName('bk::m::seg::3'), 'seg_0003.bin');
  assert.equal(oneDriveFileName('bk::m::other::0'), 'blob.bin');
  assert.equal(oneDriveFileName('bk::m::seg::0', { remoteName: 'a1b2c3d4.bin' }), 'a1b2c3d4.bin');
});

test('OneDrive Graph URLs encode path segments', () => {
  assert.equal(
    oneDriveItemUrl('Zhenku/media 1'),
    'https://graph.microsoft.com/v1.0/me/drive/root:/Zhenku/media%201'
  );
  assert.equal(
    oneDriveContentUrl('Zhenku/media 1/seg_0000.bin'),
    'https://graph.microsoft.com/v1.0/me/drive/root:/Zhenku/media%201/seg_0000.bin:/content'
  );
  assert.equal(
    oneDriveChildrenUrl('Zhenku/media 1'),
    'https://graph.microsoft.com/v1.0/me/drive/root:/Zhenku/media%201:/children'
  );
});

test('OneDrive OAuth endpoints and token normalization', () => {
  assert.equal(normalizeTenant(''), 'common');
  assert.equal(normalizeTenant('consumers'), 'consumers');
  assert.equal(
    onedriveDeviceCodeEndpoint('consumers'),
    'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode'
  );
  assert.equal(
    onedriveTokenEndpoint('common'),
    'https://login.microsoftonline.com/common/oauth2/v2.0/token'
  );

  const before = Date.now();
  const tokens = normalizeTokenResponse({
    access_token: 'access',
    refresh_token: 'refresh',
    expires_in: 3600,
    scope: 'Files.ReadWrite'
  });
  assert.equal(tokens.accessToken, 'access');
  assert.equal(tokens.refreshToken, 'refresh');
  assert.equal(tokens.expiresIn, 3600);
  assert.ok(tokens.expiresAt >= before + 3600 * 1000);
  assert.equal(tokens.scope, 'Files.ReadWrite');
  assert.throws(() => normalizeTokenResponse({}), /access_token/);
});
