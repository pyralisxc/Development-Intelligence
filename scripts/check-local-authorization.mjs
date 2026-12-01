import assert from 'node:assert/strict';
import { mkdtemp, access, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { signInPreviewReleases, previewReleaseAccess, checkPreviewReleaseAccess, signOutPreviewReleases } from '../dist/launcher/release-auth.mjs';
import { linkComputer } from '../dist/src/accounts/localComputer.js';

// Exercise the real loopback callback and protected local storage while the
// identity provider and account service are simulated and contain no users.
const root = await mkdtemp(path.join(os.tmpdir(), 'di-auth-check-'));
const nativeFetch = globalThis.fetch;
let linked = 0;
let granted = true;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.origin === 'http://127.0.0.1:49177') return nativeFetch(input, init);
  if (url.pathname === '/account/client-config') return Response.json({ issuer: 'https://issuer.test', clientId: 'client' });
  if (url.pathname === '/.well-known/openid-configuration') return Response.json({ authorization_endpoint: 'https://issuer.test/authorize', token_endpoint: 'https://issuer.test/token' });
  if (url.pathname === '/token') return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
  if (url.pathname === '/account/releases/access') return Response.json({ allowed: granted });
  if (url.pathname === '/account/workspace') { linked++; return Response.json({ computer: { id: 'id', name: 'Test computer' }, secret: 'secret' }); }
  throw new Error(`Unexpected endpoint ${url.pathname}`);
};
const open = url => {
  const authorization = new URL(url), callback = new URL(authorization.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', authorization.searchParams.get('state'));
  callback.searchParams.set('code', 'test-code');
  void nativeFetch(callback).catch(() => {});
};
try {
  const release = path.join(root, 'release');
  await signInPreviewReleases(release, 'https://preview.test', open);
  assert.equal(linked, 0);
  const credential = await previewReleaseAccess(release);
  assert.equal(credential.origin, 'https://preview.test');
  assert.equal(credential.accessToken, 'access');
  granted = false;
  await assert.rejects(checkPreviewReleaseAccess(release), /access is unavailable or has been removed/);
  await signOutPreviewReleases(release);
  await assert.rejects(access(path.join(release, 'preview-release-account.json')));
  granted = false;
  await assert.rejects(signInPreviewReleases(release, 'https://preview.test', open), /not linked to an owner-granted/);
  await assert.rejects(access(path.join(release, 'preview-release-account.json')));
  granted = true;
  const computer = path.join(root, 'computer');
  await linkComputer(computer, 'https://preview.test', open);
  assert.equal(linked, 1);
  await access(path.join(computer, 'linked-account.json'));
  console.log('Preview release sign-in and computer linking remain independent.');
} finally { await rm(root, { recursive: true, force: true }); }
