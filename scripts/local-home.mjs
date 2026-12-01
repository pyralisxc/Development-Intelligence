import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

// This small entry point uses only Node built-ins so it remains available when
// the DI engine or its dependencies need repair. It never reads account secrets.
const home = path.dirname(fileURLToPath(import.meta.url));
const token = randomBytes(32).toString('base64url');
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const settingsRoot = process.env.DEVINT_INSTALL_ROOT || home;
const settings = async () => JSON.parse(await fs.readFile(path.join(settingsRoot, 'local-settings.json'), 'utf8'));
const command = path.join(home, 'local-launcher.mjs');
function startWorkbench() {
  const child = spawn(process.execPath, [command, 'open', '--local'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}
async function connections(config) {
  if (!config.dataDir) return [];
  const root = path.join(config.dataDir, 'account'), profiles = path.join(root, 'profiles');
  let account;
  try { account = await import(pathToFileURL(path.join(home, 'dist', 'src', 'accounts', 'localComputer.js')).href); }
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
  const args = action === 'connect' ? ['protocol-link', url.href] : [action === 'unlink' ? 'account-unlink' : 'account-pause', '--workbench', item.origin];
  const child = spawn(process.execPath, [command, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let message = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { message = (message + String(chunk)).slice(-4000); });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  if (code !== 0) throw new Error(message.trim() || 'Could not start this connection.');
  return message.trim() || 'Connection requested.';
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
    if (action === 'connect' || action === 'pause' || action === 'unlink' || action === 'unlink-confirm') {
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
  let config, version, release, linked;
  try { config = await settings(); } catch { config = {}; }
  try { version = JSON.parse(await fs.readFile(path.join(home, 'package.json'), 'utf8')).version; } catch { version = null; }
  try { release = JSON.parse((await fs.readFile(path.join(home, 'release.json'), 'utf8')).replace(/^\uFEFF/u, '')); } catch { release = null; }
  try { linked = await connections(config); } catch { linked = [{ error: true }]; }
  const accountRows = linked.map(item => item.error ? '<p>Could not read a local account link. Check local permissions and retry.</p>' : item.pending ? '<p>Account access was revoked. Local link removal is waiting for its connection to stop; refresh this page afterward.</p>' : `<p><a href="${esc(item.origin)}">${esc(item.origin)}</a> — ${item.running ? 'Connection process running; online status not checked' : 'Not running on this computer'}</p><form method="post"><input type="hidden" name="origin" value="${esc(item.origin)}"><button name="action" value="connect">Connect</button> <button name="action" value="pause">Pause</button> <button name="action" value="unlink-confirm">Unlink</button></form>`).join('');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Development Intelligence</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#101927;color:#eef4fa;margin:0}main{max-width:52rem;margin:auto;padding:3rem 1.2rem}section{background:#1a293b;border:1px solid #354a61;border-radius:12px;padding:1.2rem;margin:1rem 0}h1,h2{margin:.2rem 0 .6rem}button{background:#b9e6f5;border:0;border-radius:8px;color:#102337;font-weight:700;padding:.8rem 1rem;cursor:pointer}a{color:#b9e6f5}.muted{color:#b9c9d8}</style></head><body><main><h1>Development Intelligence</h1><p class="muted">This computer</p><section><h2>Local Workbench</h2><p>Open DI on this computer. Local work is available without signing in.</p><form method="post"><button name="action" value="open">Open local Workbench</button></form></section><section><h2>Workbench connections</h2>${accountRows || '<p>No Workbench is linked. Choose Link a computer from your account Workbench.</p>'}<p class="muted">Current work may finish before a paused connection stops. Opening local DI does not start a connection.</p></section><section><h2>Local installation</h2><p>Version: ${version ? esc(version) : 'Unavailable'}</p><p>Build: ${release?.sourceRevision ? esc(release.sourceRevision.slice(0,12)) : 'Not recorded'}</p><p>Build channel: ${release?.track ? esc(release.track) : 'Not recorded'}</p><p>Project: ${config.project ? esc(config.project) : 'No project selected'}</p><p class="muted">Manage local projects, graph builds and settings in the Workbench.</p></section><form method="post"><button name="action" value="close">Close DI home</button></form></main></body></html>`);
});
server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/${token}`;
  if (process.argv.includes('--print-url')) { console.log(url); return; }
  const opener = process.platform === 'win32' ? spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }) : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  opener.on('error', () => console.error('Could not open the local DI home.')); opener.unref();
});
