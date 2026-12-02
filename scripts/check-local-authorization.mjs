import assert from 'node:assert/strict';
import { mkdtemp, access, rm, mkdir, copyFile, writeFile, readFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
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
let heldAccess;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.origin === 'http://127.0.0.1:49177') return nativeFetch(input, init);
  if (url.pathname === '/account/client-config') return Response.json({ issuer: 'https://issuer.test', clientId: 'client' });
  if (url.pathname === '/.well-known/openid-configuration') return Response.json({ authorization_endpoint: 'https://issuer.test/authorize', token_endpoint: 'https://issuer.test/token' });
  if (url.pathname === '/token') return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
  if (url.pathname === '/account/releases/access') {
    if (heldAccess) { heldAccess.entered(); return { ok: true, json: () => heldAccess.response }; }
    return Response.json({ allowed: granted });
  }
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
  const existingCredential = await readFile(path.join(release, 'preview-release-account.json'), 'utf8');
  const cancellation = new AbortController();
  let opened;
  const browserOpened = new Promise(resolve => { opened = resolve; });
  const waiting = signInPreviewReleases(release, 'https://preview.test', () => opened(), cancellation.signal);
  await browserOpened;
  cancellation.abort();
  await assert.rejects(waiting, /Sign-in cancelled/);
  assert.equal(await readFile(path.join(release, 'preview-release-account.json'), 'utf8'), existingCredential);
  await assert.rejects(access(path.join(release, '.release-credential.lock')), { code: 'ENOENT' });
  granted = true;
  let entered, respond;
  const accessEntered = new Promise(resolve => { entered = resolve; });
  const accessResponse = new Promise(resolve => { respond = resolve; });
  heldAccess = { entered, response: accessResponse };
  const duringAccess = new AbortController();
  const checking = signInPreviewReleases(release, 'https://preview.test', open, duringAccess.signal);
  await accessEntered;
  duringAccess.abort();
  respond({ allowed: true });
  await assert.rejects(checking);
  heldAccess = null;
  assert.equal(await readFile(path.join(release, 'preview-release-account.json'), 'utf8'), existingCredential);
  await assert.rejects(access(path.join(release, '.release-credential.lock')), { code: 'ENOENT' });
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
  // A release sign-in must be initiated against the installation's configured
  // Preview origin before opening a browser or accepting any credentials.
  const launcher = path.join(root, 'launcher');
  await mkdir(path.join(launcher, 'dist', 'launcher'), { recursive: true });
  await mkdir(path.join(launcher, 'scripts'));
  await copyFile(path.join('scripts', 'local-launcher.mjs'), path.join(launcher, 'local-launcher.mjs'));
  await copyFile(path.join('scripts', 'local-release-state.mjs'), path.join(launcher, 'scripts', 'local-release-state.mjs'));
  await writeFile(path.join(launcher, 'local-settings.json'), JSON.stringify({ dataDir: root }));
  await writeFile(path.join(launcher, 'release-trust.json'), JSON.stringify({ format: 2, previewOrigin: 'https://preview.test' }));
  await writeFile(path.join(launcher, 'dist', 'launcher', 'release-auth.mjs'), `export async function signInPreviewReleases(_home, origin) { console.log(origin); if (process.env.DI_TEST_HOLD) await new Promise(() => {}) }
export async function signOutPreviewReleases() {}`);
  const cli = [path.join(launcher, 'local-launcher.mjs'), 'release-signin'];
  const denied = spawnSync(process.execPath, [...cli, 'https://other.test'], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /configured release service/);
  const accepted = spawnSync(process.execPath, cli, { encoding: 'utf8', windowsHide: true });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /https:\/\/preview\.test/);
  const env = { ...process.env, DEVINT_INSTALL_ROOT: launcher, DI_TEST_HOLD: '1' };
  const pending = spawn(process.execPath, cli, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    await new Promise((resolve, reject) => { pending.stdout.once('data', resolve); pending.once('error', reject); pending.once('exit', () => reject(new Error('Sign-in exited early'))); });
    const concurrent = spawnSync(process.execPath, [cli[0], 'release-signout'], { env, encoding: 'utf8', windowsHide: true });
    assert.notEqual(concurrent.status, 0);
    assert.match(concurrent.stderr, /sign-in or sign-out is in progress/);
  } finally { pending.kill(); await new Promise(resolve => pending.once('exit', resolve)); }
  const signout = spawnSync(process.execPath, [cli[0], 'release-signout'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(signout.status, 0, signout.stderr);
  console.log('Preview release sign-in and computer linking remain independent.');
} finally { await rm(root, { recursive: true, force: true }); }
