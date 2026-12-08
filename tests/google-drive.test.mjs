import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  googleDriveContentUrl,
  googleDriveFileUrl,
  googleDriveFileName,
  parseGoogleDriveKey,
  sanitizeGoogleSegment
} from '../app/adapters/google-drive.js';
import {
  GOOGLE_DRIVE_SCOPE,
  buildGoogleDriveAuthUrl,
  googleRedirectUri,
  normalizeGoogleTokenResponse
} from '../app/adapters/google-drive-auth.js';

test('Google Drive path and key helpers', () => {
  assert.equal(sanitizeGoogleSegment('a/b:c*?"<>|'), 'a_b_c_');
  assert.equal(sanitizeGoogleSegment('   '), 'media');
  assert.equal(sanitizeGoogleSegment('', 'fallback'), 'fallback');

  assert.deepEqual(
    parseGoogleDriveKey('bk_1::media_2::seg::7'),
    { backendId: 'bk_1', mediaId: 'media_2', kind: 'seg', index: '7' }
  );
  assert.equal(googleDriveFileName('bk::m::manifest::0'), 'manifest.json');
  assert.equal(googleDriveFileName('bk::m::poster::0'), 'poster.jpg');
  assert.equal(googleDriveFileName('bk::m::seg::3'), 'seg_0003.bin');
  assert.equal(googleDriveFileName('bk::m::other::0'), 'blob.bin');
  assert.equal(googleDriveFileName('bk::m::seg::0', { remoteName: 'a1b2c3d4.bin' }), 'a1b2c3d4.bin');
});

test('Google Drive URLs encode file ids', () => {
  assert.equal(
    googleDriveFileUrl('file id/1'),
    'https://www.googleapis.com/drive/v3/files/file%20id%2F1'
  );
  assert.equal(
    googleDriveContentUrl('file id/1'),
    'https://www.googleapis.com/drive/v3/files/file%20id%2F1?alt=media'
  );
});

test('Google OAuth URL and token normalization', () => {
  assert.equal(googleRedirectUri(''), 'http://localhost');
  assert.equal(googleRedirectUri('http://localhost:8080/callback'), 'http://localhost:8080/callback');

  const url = new URL(buildGoogleDriveAuthUrl({
    clientId: 'client.apps.googleusercontent.com',
    redirectUri: 'http://localhost',
    scope: GOOGLE_DRIVE_SCOPE,
    state: 'state-1'
  }));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('client_id'), 'client.apps.googleusercontent.com');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('scope'), GOOGLE_DRIVE_SCOPE);
  assert.equal(url.searchParams.get('state'), 'state-1');
  assert.throws(() => buildGoogleDriveAuthUrl({}), /client_id/);

  const before = Date.now();
  const tokens = normalizeGoogleTokenResponse({
    access_token: 'access',
    refresh_token: 'refresh',
    expires_in: 3600,
    scope: GOOGLE_DRIVE_SCOPE
  });
  assert.equal(tokens.accessToken, 'access');
  assert.equal(tokens.refreshToken, 'refresh');
  assert.equal(tokens.expiresIn, 3600);
  assert.ok(tokens.expiresAt >= before + 3600 * 1000);
  assert.throws(() => normalizeGoogleTokenResponse({}), /access_token/);
});
