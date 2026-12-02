import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';

// This small entry point uses only Node built-ins so it remains available when
// the DI engine or its dependencies need repair. It never reads account secrets.
const home = path.dirname(fileURLToPath(import.meta.url));
const engineHome = process.env.DEVINT_ENGINE_ROOT || home;
const token = randomBytes(32).toString('base64url');
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const settingsRoot = process.env.DEVINT_INSTALL_ROOT || home;
let releaseSignIn = null;
let releaseSignInChild = null;
const settings = async () => JSON.parse(await fs.readFile(path.join(settingsRoot, 'local-settings.json'), 'utf8'));
const releaseSettingsPath = path.join(settingsRoot, 'release-settings.json');
async function releaseTrack() {
  try { const value = JSON.parse(await fs.readFile(releaseSettingsPath, 'utf8')); if (!['main', 'preview'].includes(value.track)) throw new Error('Invalid release track'); return value.track; }
  catch (error) { if (error.code === 'ENOENT') return 'main'; throw error; }
}
async function setReleaseTrack(track) {
  if (!['main', 'preview'].includes(track)) throw new Error('Choose Main or Preview.');
  const write = async () => {
    const temporary = `${releaseSettingsPath}.${randomBytes(12).toString('hex')}.tmp`;
    try { await fs.writeFile(temporary, JSON.stringify({ track }) + '\n', { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, releaseSettingsPath); }
    finally { await fs.rm(temporary, { force: true }); }
  };
  if (process.env.DEVINT_INSTALL_ROOT) {
    const { withReleaseLease } = await import(pathToFileURL(path.join(home, 'scripts', 'local-release-state.mjs')).href);
    await withReleaseLease(settingsRoot, write, 'preparation');
  } else await write();
}
const command = path.join(home, 'local-launcher.mjs');
function startWorkbench() {
  const child = spawn(process.execPath, [command, 'open', '--local'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}
async function connections(config) {
  if (!config.dataDir) return [];
  const root = path.join(config.dataDir, 'account'), profiles = path.join(root, 'profiles');
  let account;
  try { account = await import(pathToFileURL(path.join(engineHome, 'dist', 'src', 'accounts', 'localComputer.js')).href); }
  catch { return [{ error: true }]; }
  const entries = await fs.readdir(profiles, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const found = [];
  for (const dir of [root, ...entries.filter(entry => entry.isDirectory()).map(entry => path.join(profiles, entry.name))]) {
    try {
      if (!await account.completePendingUnlink(dir)) { found.push({ pending: true }); continue; }
      const identity = await account.accountComputerIdentity(dir);
      let running = false;
      try { const pid = Number(await fs.readFile(path.join(dir, 'computer.lock'), 'utf8')); if (Number.isSafeInteger(pid) && pid > 0) { process.kill(pid, 0); running = true; } } catch { /* Availability cannot be inferred from a local process check. */ }
      found.push({ ...identity, running });
    } catch (error) { if (error.code !== 'ENOENT') found.push({ error: true }); }
  }
  return found;
}
async function changeConnection(item, action) {
  const url = new URL('devint://connect'); url.searchParams.set('workbench', item.origin); url.searchParams.set('computer', item.computerId);
  const args = action === 'connect' ? ['protocol-link', url.href] : [action === 'unlink' ? 'account-unlink' : action === 'check' ? 'account-check-workbench' : 'account-pause', '--workbench', item.origin];
  const child = spawn(process.execPath, [command, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let message = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { message = (message + String(chunk)).slice(-4000); });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  if (code !== 0) throw new Error(message.trim() || 'Could not start this connection.');
  return action === 'check' ? `Workbench reached. ${message.trim()}` : message.trim() || 'Connection requested.';
}
async function releaseAccount(config) {
  if (!config.dataDir) return null;
  const account = await import(pathToFileURL(path.join(home, 'dist', 'launcher', 'release-auth.mjs')).href);
  try { return await account.previewReleaseAccountOrigin(path.join(config.dataDir, 'release-account')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function releaseCommand(action) {
  const child = spawn(process.execPath, [command, action], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let message = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { message = (message + String(chunk)).slice(-4000); });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  if (code !== 0) throw new Error(message.trim() || 'Release account operation failed.');
  return message.trim();
}
function startReleaseTask(operation, argument, unguarded = false) {
  const options = { ...process.env };
  if (unguarded) {
    const guard = `--import=${pathToFileURL(path.join(settingsRoot, 'local-process-guard.mjs')).href}`;
    options.NODE_OPTIONS = (options.NODE_OPTIONS || '').replaceAll(guard, '').trim();
  }
  const child = spawn(process.execPath, [path.join(home, 'scripts', 'local-release-task.mjs'), operation, settingsRoot, String(argument)], { env: options, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); child.unref();
}
async function startUninstall() {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'di-uninstall-'));
  try {
    const executable = path.join(temporary, process.platform === 'win32' ? 'node.exe' : 'node');
    await fs.copyFile(process.execPath, executable);
    for (const name of ['local-uninstall-helper.mjs', 'local-release-state.mjs']) await fs.copyFile(path.join(home, 'scripts', name), path.join(temporary, name));
    const options = { ...process.env }, guard = `--import=${pathToFileURL(path.join(settingsRoot, 'local-process-guard.mjs')).href}`;
    options.NODE_OPTIONS = (options.NODE_OPTIONS || '').replaceAll(guard, '').trim();
    const child = spawn(executable, [path.join(temporary, 'local-uninstall-helper.mjs'), settingsRoot, String(process.pid)], { env: options, detached: true, stdio: 'ignore', windowsHide: true });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
  } catch (error) { await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); throw error; }
}
const server = createServer(async (req, res) => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (req.headers.host !== `127.0.0.1:${server.address().port}` || req.url !== `/${token}`) { res.writeHead(404); res.end(); return; }
  if (req.method === 'POST') {
    if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/x-www-form-urlencoded') { res.writeHead(403); res.end(); return; }
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1024) { res.writeHead(413); res.end(); return; } }
    const action = new URLSearchParams(body).get('action');
    if (action === 'open') { startWorkbench(); res.writeHead(303, { location: `/${token}`, 'cache-control': 'no-store' }); res.end(); return; }
    if (action === 'uninstall-confirm' || action === 'uninstall') {
      try {
        await fs.access(path.join(settingsRoot, 'release-state.json'));
        const config = await settings();
        if (action === 'uninstall-confirm') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
          res.end(`<h1>Remove DI from this computer?</h1><p>The installation directory ${esc(settingsRoot)} and DI's matching shortcut and link handler will be removed. Files inside that installation directory will be removed.</p><p>Project source, graph data at ${esc(config.dataDir)} and account links remain. Close Workbenches and pause connected computers first.</p><form method="post"><button name="action" value="uninstall">Remove DI</button></form><p><a href="/${token}">Cancel</a></p>`); return;
        }
        await startUninstall();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end('DI home is closing. Removal will continue after it exits.'); server.close(); return;
      } catch (error) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end(`<p>${esc(error.message)}</p><p><a href="/${token}">Return to DI home</a></p>`); return;
      }
    }
    if (['release-download', 'release-apply-confirm', 'release-rollback-confirm', 'release-apply', 'release-rollback'].includes(action)) {
      try {
        await fs.access(path.join(settingsRoot, 'release-state.json'));
        await fs.access(path.join(settingsRoot, 'release-trust.json'));
        if (action === 'release-apply-confirm' || action === 'release-rollback-confirm') {
          const rollback = action === 'release-rollback-confirm';
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
          res.end(`<h1>${rollback ? 'Return to the previous release?' : 'Apply the prepared release?'}</h1><p>DI home will close. Close local Workbenches and pause connected computers first; a running DI process prevents the change. Your projects and graph data remain in their data directory.</p><form method="post"><button name="action" value="${rollback ? 'release-rollback' : 'release-apply'}">Continue</button></form><p><a href="/${token}">Cancel</a></p>`); return;
        }
        if (action === 'release-download') {
          startReleaseTask('prepare', await releaseTrack());
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
          res.end(`<p>Release preparation started. Return to DI home and refresh to check its status.</p><p><a href="/${token}">Return to DI home</a></p>`); return;
        }
        startReleaseTask(action === 'release-apply' ? 'apply' : 'rollback', process.pid, true);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end('DI home is closing. Reopen it from your application menu to see the result.'); server.close(); return;
      } catch (error) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end(`<p>${esc(error.message)}</p><p><a href="/${token}">Return to DI home</a></p>`); return;
      }
    }
    if (['release-signin', 'release-signin-cancel', 'release-signout', 'release-track'].includes(action)) {
      try {
        let message;
        if (action === 'release-signin') {
          if (releaseSignIn === 'running' || releaseSignIn === 'cancelling') throw new Error('Preview sign-in is already in progress.');
          const child = spawn(process.execPath, [command, 'release-signin'], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
          await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
          releaseSignIn = 'running';
          releaseSignInChild = child;
          child.once('exit', code => { releaseSignInChild = null; releaseSignIn = code === 0 ? 'complete' : releaseSignIn === 'cancelling' ? 'cancelled' : 'failed'; });
          child.unref();
          message = 'Preview sign-in started. Complete it in your browser, then return here and refresh.';
        } else if (action === 'release-signin-cancel') {
          if (!releaseSignInChild || releaseSignIn !== 'running') throw new Error('There is no Preview sign-in to cancel.');
          const child = releaseSignInChild;
          if (!child.connected) throw new Error('Preview sign-in is already finishing. Refresh to see its result.');
          releaseSignIn = 'cancelling';
          await new Promise((resolve, reject) => { child.send({ type: 'cancel-signin' }, error => error ? reject(error) : resolve()); });
          message = 'Cancelling Preview sign-in. Refresh to see its result.';
        } else if (action === 'release-signout') {
          if (releaseSignIn === 'running' || releaseSignIn === 'cancelling') throw new Error('Finish or cancel Preview sign-in before signing out.');
          await releaseCommand('release-signout'); await setReleaseTrack('main');
          releaseSignIn = null;
          message = 'Signed out of the Preview release account. This installation now selects Main releases.';
        } else {
          const selected = new URLSearchParams(body).get('track');
          if (selected === 'preview') await releaseCommand('release-check');
          await setReleaseTrack(selected);
          message = `Selected ${selected === 'preview' ? 'Preview' : 'Main'} releases.`;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end(`<p>${esc(message)}</p><p><a href="/${token}">Return to DI home</a></p>`); return;
      } catch (error) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end(`<p>${esc(error.message)}</p><p><a href="/${token}">Return to DI home</a></p>`); return;
      }
    }
    if (action === 'connect' || action === 'pause' || action === 'check' || action === 'unlink' || action === 'unlink-confirm') {
      try {
        const origin = new URLSearchParams(body).get('origin');
        const item = (await connections(await settings())).find(value => value.origin === origin);
        if (!item) throw new Error('This Workbench is not linked to the installation.');
        if (action === 'unlink-confirm') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
          res.end(`<h1>Unlink this computer?</h1><p>${esc(item.origin)} will lose access to this computer. Active or pending account work may fail, and graphs stored here may become unavailable to that account. Local graph files and source files remain.</p><form method="post"><input type="hidden" name="origin" value="${esc(item.origin)}"><button name="action" value="unlink">Unlink computer</button></form><p><a href="/${token}">Cancel</a></p>`); return;
        }
        const message = await changeConnection(item, action);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end(`<p>${esc(message)}</p><p><a href="/${token}">Return to DI home</a></p>`); return;
      } catch (error) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end(`<p>${esc(error.message)}</p><p><a href="/${token}">Return to DI home</a></p>`); return;
      }
    }
    if (action === 'close') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('DI home is closed. Your Workbench and connections are unchanged.'); server.close(); return; }
    res.writeHead(400); res.end(); return;
  }
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
  let config, version, release, launcherRelease, linked, track, releaseOrigin, releaseStatus, updateAvailable = false, versionedInstallation = false;
  try { config = await settings(); } catch { config = {}; }
  try { version = JSON.parse(await fs.readFile(path.join(engineHome, 'package.json'), 'utf8')).version; } catch { version = null; }
  try { release = JSON.parse((await fs.readFile(path.join(engineHome, 'release.json'), 'utf8')).replace(/^\uFEFF/u, '')); } catch { release = null; }
  try { launcherRelease = JSON.parse((await fs.readFile(path.join(home, 'release.json'), 'utf8')).replace(/^\uFEFF/u, '')); } catch { launcherRelease = null; }
  try { linked = await connections(config); } catch { linked = [{ error: true }]; }
  try { track = await releaseTrack(); } catch { track = null; }
  try { releaseOrigin = await releaseAccount(config); } catch { releaseOrigin = undefined; }
  try { await fs.access(path.join(settingsRoot, 'release-state.json')); versionedInstallation = true; await fs.access(path.join(settingsRoot, 'release-trust.json')); updateAvailable = true; } catch { /* Legacy or unconfigured installation. */ }
  try { releaseStatus = JSON.parse(await fs.readFile(path.join(settingsRoot, 'release-operation.json'), 'utf8')); } catch { releaseStatus = null; }
  const accountRows = linked.map(item => item.error ? '<p>Could not read a local account link. Check local permissions and retry.</p>' : item.pending ? '<p>Account access was revoked. Local link removal is waiting for its connection to stop; refresh this page afterward.</p>' : `<p><a href="${esc(item.origin)}">${esc(item.origin)}</a> — ${item.running ? 'Connection process running; online status not checked' : 'Not running on this computer'}</p><form method="post"><input type="hidden" name="origin" value="${esc(item.origin)}"><button name="action" value="connect">Connect</button> <button name="action" value="pause">Pause</button> <button name="action" value="check">Check Workbench</button> <button name="action" value="unlink-confirm">Unlink</button></form>`).join('');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Development Intelligence</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#101927;color:#eef4fa;margin:0}main{max-width:52rem;margin:auto;padding:3rem 1.2rem}section{background:#1a293b;border:1px solid #354a61;border-radius:12px;padding:1.2rem;margin:1rem 0}h1,h2{margin:.2rem 0 .6rem}button{background:#b9e6f5;border:0;border-radius:8px;color:#102337;font-weight:700;padding:.8rem 1rem;cursor:pointer}a{color:#b9e6f5}.muted{color:#b9c9d8}</style></head><body><main><h1>Development Intelligence</h1><p class="muted">This computer</p><section><h2>Local Workbench</h2><p>Open DI on this computer. Local work is available without signing in.</p><form method="post"><button name="action" value="open">Open local Workbench</button></form></section><section><h2>Workbench connections</h2>${accountRows || '<p>No Workbench is linked. Choose Link a computer from your account Workbench.</p>'}<p class="muted">Current work may finish before a paused connection stops. Opening local DI does not start a connection.</p></section><section><h2>Software releases</h2>${updateAvailable ? `<p role="status">${releaseStatus?.message ? esc(releaseStatus.message) : 'Choose a track, then download a release.'}${releaseStatus?.state === 'ready' ? ' ' + esc(releaseStatus.track) + ' ' + esc(releaseStatus.version) + ' (' + esc(String(releaseStatus.sourceRevision || '').slice(0, 12)) + ')' : ''}</p><form method="post"><button name="action" value="release-download">Download selected release</button></form>${releaseStatus?.state === 'ready' ? '<form method="post"><button name="action" value="release-apply-confirm">Apply prepared release</button></form>' : ''}<form method="post"><button name="action" value="release-rollback-confirm">Return to previous release</button></form>` : '<p>Updates are not yet configured for this installation.</p>'}${updateAvailable ? `<p>Selected track: ${track === 'preview' ? 'Preview' : track === 'main' ? 'Main' : 'Unavailable'}</p><p>${releaseOrigin === undefined ? 'Could not read Preview release sign-in.' : releaseOrigin ? 'Preview release account: ' + esc(releaseOrigin) + ' (access not yet checked)' : 'Not signed in for Preview releases.'}</p><form method="post"><label>Release track <select name="track"><option value="main" ${track === 'main' ? 'selected' : ''}>Main</option><option value="preview" ${track === 'preview' ? 'selected' : ''}>Preview</option></select></label> <button name="action" value="release-track">Select track</button></form><p class="muted">Preview releases require a developer grant and explicitly linked Main and Preview accounts. Release sign-in does not connect this computer.</p>${releaseSignIn ? `<p role="status">${releaseSignIn === 'running' ? 'Preview sign-in is in progress.' : releaseSignIn === 'cancelling' ? 'Cancelling Preview sign-in.' : releaseSignIn === 'complete' ? 'Preview sign-in completed.' : releaseSignIn === 'cancelled' ? 'Preview sign-in cancelled.' : 'Preview sign-in did not complete. Check developer access and try again.'}</p>` : ''}${releaseSignIn === 'running' ? '<form method="post"><button name="action" value="release-signin-cancel">Cancel Preview sign-in</button></form>' : releaseSignIn === 'cancelling' ? '' : '<form method="post"><button name="action" value="release-signin">Sign in for Preview</button></form>'}${releaseOrigin ? '<form method="post"><button name="action" value="release-signout">Sign out of Preview releases</button></form>' : ''}` : ''}</section><section><h2>Local installation</h2><p>DI version: ${version ? esc(version) : 'Unavailable'}</p><p>Launcher version: ${launcherRelease?.version ? esc(launcherRelease.version) : 'Not recorded'}</p><p>Build: ${release?.sourceRevision ? esc(release.sourceRevision.slice(0,12)) : 'Not recorded'}</p><p>Build channel: ${release?.track ? esc(release.track) : 'Not recorded'}</p><p>Project: ${config.project ? esc(config.project) : 'No project selected'}</p><p class="muted">Manage local projects, graph builds and settings in the Workbench.</p></section>${versionedInstallation ? '<form method="post"><button name="action" value="uninstall-confirm">Remove DI from this computer</button></form>' : ''}<form method="post"><button name="action" value="close">Close DI home</button></form></main></body></html>`);
});
server.on('close', () => { if (releaseSignInChild?.connected) releaseSignInChild.disconnect(); });
server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/${token}`;
  if (process.argv.includes('--print-url')) { console.log(url); return; }
  const opener = process.platform === 'win32' ? spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }) : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  opener.on('error', () => console.error('Could not open the local DI home.')); opener.unref();
});
