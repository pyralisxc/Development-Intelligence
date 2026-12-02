import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, readdir, rm, access, realpath } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { readReleaseState } from './local-release-state.mjs';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'di-migration-install-')));
let home;
try {
  const source = path.join(root, 'bundle'), legacy = path.join(root, 'legacy'), data = path.join(root, 'data'), scratch = path.join(root, 'scratch');
  for (const directory of ['runtime', 'scripts', 'node_modules', 'dist/src/intelligence', 'dist/src/accounts', 'dist/launcher']) await mkdir(path.join(source, directory), { recursive: true });
  await mkdir(legacy); await mkdir(data); await mkdir(scratch);
  const node = process.platform === 'win32' ? 'node.exe' : 'node';
  await copyFile(process.execPath, path.join(source, 'runtime', node));
  if (process.platform === 'win32') await copyFile(path.join('packaging', 'windows', 'Install-Local.ps1'), path.join(source, 'Install-Local.ps1'));
  for (const name of ['install-local.mjs', 'local-release-state.mjs', 'local-legacy-preflight.mjs', 'local-legacy-data-check.mjs', 'local-migration-backup.mjs', 'local-migration-swap.mjs', 'local-migration.mjs', 'local-release-probe.mjs', 'local-bootstrap.mjs', 'local-process-guard.mjs', 'local-home.mjs', 'local-launcher.mjs']) await copyFile(path.join('scripts', name), path.join(source, 'scripts', name));
  await writeFile(path.join(source, 'package.json'), '{"type":"module","version":"2.9.0"}');
  await writeFile(path.join(source, 'package-lock.json'), '{}');
  await writeFile(path.join(source, 'release.json'), JSON.stringify({ version: '2.9.0', sourceRevision: 'a'.repeat(40), track: 'preview', sequence: 1, platform: process.platform, architecture: process.arch,
    minimumLauncher: 1, launcherVersion: 1, minimumBootstrap: 1, engineAPI: 1, launcherEngineMin: 1, launcherEngineMax: 1, data: { readMin: 1, readMax: 1, write: 1 } }));
  await writeFile(path.join(source, 'release-trust.json'), JSON.stringify({ format: 2, mainOrigin: 'https://main.test', previewOrigin: 'https://preview.test' }));
  await writeFile(path.join(source, 'dist/src/graphCli.js'), "console.log('history-ok')");
  await writeFile(path.join(source, 'dist/src/http.js'), "import {createServer} from 'node:http'; export function createDevelopmentIntelligenceServer(){return createServer((_q,r)=>r.end('ok'))}");
  await writeFile(path.join(source, 'dist/src/intelligence/localGraphStore.js'), 'export async function localSourceGraphHistory(){}; export async function readLocalSourceGraph(){}');
  await writeFile(path.join(source, 'dist/src/types.js'), 'export const GRAPH_SCHEMA_VERSION=2');
  await writeFile(path.join(source, 'dist/src/accounts/localComputer.js'), `import {readFile} from 'node:fs/promises'; import path from 'node:path';
    export async function completePendingUnlink(){return true}
    export async function accountComputerIdentity(home){return JSON.parse(await readFile(path.join(home,'linked-account.json'),'utf8'))}
    export async function accountWorkbenchOrigin(home){return (await accountComputerIdentity(home)).origin}
    export async function computerHeartbeat(home){await accountComputerIdentity(home);await readFile(path.join(home,'reachable'));console.log('fixture is linked; connection is paused.')}`);
  await writeFile(path.join(source, 'dist/launcher/release-auth.mjs'), "export async function previewReleaseAccountOrigin(){throw Object.assign(Error('missing'),{code:'ENOENT'})}");
  await writeFile(path.join(legacy, 'local-settings.json'), JSON.stringify({ installDir: legacy, dataDir: data, scratchDir: scratch, desktopDir: path.join(root, 'shortcuts'), retain: 3, cacheSize: 3, port: 18787 }));
  await writeFile(path.join(legacy, 'legacy-marker'), 'keep old installation');
  await writeFile(path.join(data, 'sentinel'), 'keep data');
  const cli = [path.join(source, 'scripts', 'install-local.mjs'), '--migrate', '--install-dir', legacy];
  const refused = spawnSync(process.execPath, cli, { encoding: 'utf8', windowsHide: true });
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /confirm before migrating/);
  assert.equal(await readFile(path.join(legacy, 'legacy-marker'), 'utf8'), 'keep old installation');
  const migrated = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(source, 'Install-Local.ps1'), '-Migrate', '-ConfirmQuiescent', '-InstallDir', legacy], { encoding: 'utf8', windowsHide: true, timeout: 180_000 })
    : spawnSync(process.execPath, [...cli, '--confirm-quiescent'], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
  assert.equal(migrated.status, 0, migrated.stderr);
  const result = JSON.parse(migrated.stdout.split(/\r?\nMigration completed\./u)[0]);
  assert.equal(await readFile(path.join(result.previousInstallation, 'legacy-marker'), 'utf8'), 'keep old installation');
  assert.equal(await readFile(path.join(result.dataBackup, 'sentinel'), 'utf8'), 'keep data');
  assert.equal(await readFile(path.join(data, 'sentinel'), 'utf8'), 'keep data');
  assert.equal((await readReleaseState(legacy)).previous, null);
  const settings = JSON.parse(await readFile(path.join(legacy, 'local-settings.json'), 'utf8'));
  assert.equal(settings.dataDir, data); assert.equal(settings.scratchDir, scratch);
  const legacyCommand = spawnSync(process.execPath, [path.join(legacy, 'local-launcher.mjs'), 'history'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(legacyCommand.status, 0, legacyCommand.stderr); assert.match(legacyCommand.stdout, /history-ok/);
  const oldAutostart = spawnSync(process.execPath, [path.join(legacy, 'local-launcher.mjs'), 'account-run'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.notEqual(oldAutostart.status, 0); assert.match(oldAutostart.stderr, /Start connections manually/);
  const account = path.join(data, 'account'); await mkdir(account);
  await writeFile(path.join(account, 'linked-account.json'), JSON.stringify({ origin: 'https://preview.test', computerId: 'fixture' }));
  await access(path.join(legacy, process.platform === 'win32' ? 'protocol-link.ps1' : 'protocol-link.sh'));
  home = spawn(process.execPath, [path.join(legacy, 'local-home.mjs'), '--print-url'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const url = await new Promise((resolve, reject) => { home.stdout.once('data', chunk => resolve(String(chunk).trim())); home.once('error', reject); home.once('exit', () => reject(new Error('Migrated home exited early'))); });
  const page = await fetch(url); assert.equal(page.status, 200); const html = await page.text(); assert.match(html, /Local Workbench/); assert.match(html, /Check Workbench/);
  assert.match(html, /Selected track: Main/); assert.match(html, /Build channel: preview/); assert.match(html, /Not signed in for Preview releases/);
  const check = () => fetch(url, { method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'check', origin: 'https://preview.test' }) });
  const offline = await check(); assert.equal(offline.status, 400); assert.doesNotMatch(await offline.text(), /Workbench reached/);
  await writeFile(path.join(account, 'reachable'), 'yes');
  const online = await check(); assert.equal(online.status, 200); assert.match(await online.text(), /Workbench reached/);
  await fetch(url, { method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=close' });
  await new Promise(resolve => home.once('exit', resolve)); home = null;
  const leftovers = await readdir(root);
  assert.equal(leftovers.some(name => /-stage(?:-data|-scratch)?$/u.test(name)), false);
  console.log('A legacy installation migrated with its data, previous installation, and existing entry points preserved.');
} finally { if (home) home.kill(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
