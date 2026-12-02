import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { BOOTSTRAP_API_VERSION, stageReleaseDirectory, initializeReleaseState, migrationPathKey, withReleaseLease } from './local-release-state.mjs';
import { assertLegacyProcessesStopped } from './local-legacy-preflight.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const migrate = args.includes('--migrate');
const recoverMigration = args.includes('--recover-migration');
let versioned = args.includes('--versioned') || migrate || recoverMigration;
const migrationPreflight = args.includes('--migration-preflight');
const noRegistration = args.includes('--no-registration');
const option = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1] ?? (() => { throw new Error(`${name} needs a value`); })(); };
if (args.includes('--help')) {
  console.log('node scripts/install-local.mjs [--versioned] [--migration-preflight | --migrate --confirm-quiescent | --recover-migration] [--no-registration] [--repo-path PATH] [--project NAME] [--install-dir PATH] [--data-dir PATH] [--scratch-dir PATH] [--retain COUNT] [--cache-size COUNT] [--graph-worker-heap-mb MB] [--scip-heap-mb MB] [--port PORT]');
  process.exit(0);
}
if (!['linux', 'win32'].includes(process.platform)) throw new Error('Local installation currently supports Linux and Windows');
if (migrationPreflight && !versioned) throw new Error('Migration preflight requires --versioned.');
if ([migrationPreflight, migrate, recoverMigration].filter(Boolean).length > 1) throw new Error('Choose one migration operation.');
const [nodeMajor, nodeMinor, nodePatch] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && (nodeMinor < 23 || (nodeMinor === 23 && nodePatch < 4))) || (nodeMajor === 23 && nodeMinor < 4)) throw new Error('Node.js 22.23.4 or 23.4 (or a later supported version) is required to install');
const appData = process.platform === 'win32' ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local') : process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const installDir = path.resolve(option('--install-dir', path.join(appData, 'development-intelligence-local')));
const stageRoot = option('--migration-stage-root', null), stageId = option('--migration-stage-id', null);
if ((stageRoot === null) !== (stageId === null) || (stageRoot !== null && (migrate || recoverMigration || migrationPreflight || !args.includes('--versioned') || !noRegistration || !args.includes('--data-dir') || !args.includes('--scratch-dir')))) throw new Error('The migration preparation options are invalid.');
if ((migrate || recoverMigration) && ['--data-dir', '--scratch-dir', '--repo-path', '--project', '--desktop-dir', '--retain', '--cache-size', '--graph-worker-heap-mb', '--scip-heap-mb', '--port'].some(flag => args.includes(flag))) throw new Error('Migration preserves the existing settings; change them after migration instead.');
if (recoverMigration) {
  const { recoverLegacySwap } = await import('./local-migration.mjs');
  const result = await recoverLegacySwap(installDir);
  console.log(JSON.stringify({ operation: 'migration-recovery', ...(result || { outcome: 'nothing-to-recover' }) }, null, 2));
  process.exit(0);
}
async function checkPendingMigration() {
  let parent;
  try { parent = await fs.realpath(path.dirname(installDir)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (parent) {
    const canonicalRoot = path.join(parent, path.basename(installDir));
    const journal = path.join(parent, `.di-migration-${migrationPathKey(canonicalRoot)}.json`);
    const pending = await fs.lstat(journal).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
    if (pending) throw new Error('A migration is incomplete. Run this installer with the recovery option before installing again. No installation or data files were changed.');
  }
}
if (migrate) {
  const { migrateLegacyInstallation } = await import('./local-migration.mjs');
  let lastPhase = '', lastReport = 0;
  const result = await migrateLegacyInstallation({ installDirectory: installDir, sourceDirectory: source, confirmedQuiescent: args.includes('--confirm-quiescent') }, async progress => {
    if (progress.phase !== lastPhase || Date.now() - lastReport >= 5000) {
      lastPhase = progress.phase; lastReport = Date.now();
      const message = progress.phase === 'preparing' ? 'Preparing the new local installation.' : progress.phase === 'backup' ? 'Backing up local DI data.' : progress.phase === 'validation' ? 'Checking the backup and candidate compatibility.' : 'Recovered the previous installation.';
      process.stderr.write(`${message}\n`);
    }
  });
  const settings = JSON.parse(await fs.readFile(path.join(installDir, 'local-settings.json'), 'utf8'));
  console.log(JSON.stringify({ installed: installDir, launcher: path.join(installDir, process.platform === 'win32' ? 'di-local.cmd' : 'di-local'), dataDir: settings.dataDir, scratchDir: settings.scratchDir, ...result }, null, 2));
  process.exit(0);
}
const performInstall = async () => {
await checkPendingMigration();
let prior = {}, priorExists = false;
try { prior = JSON.parse(await fs.readFile(path.join(installDir, 'local-settings.json'), 'utf8')); priorExists = true; }
catch (error) { if (error.code !== 'ENOENT') throw error; }
// Release packages enter the versioned launcher for fresh installs. Development
// bundles keep their existing workflow; an existing install is never silently
// migrated or overwritten by this path.
if (!versioned) {
  try {
    const release = JSON.parse((await fs.readFile(path.join(source, 'release.json'), 'utf8')).replace(/^\uFEFF/u, ''));
    versioned = release?.track !== 'development';
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const trustExists = await fs.access(path.join(source, 'release-trust.json')).then(() => true, missing => { if (missing.code === 'ENOENT') return false; throw missing; });
    if (trustExists) throw new Error('The package release metadata is missing. No installation or data files were changed.');
  }
}
if (!versioned && priorExists) throw new Error('This installation already exists. Update it from DI home, or use the installer migration option for an older installation. No installation or data files were changed.');
const dataDir = path.resolve(option('--data-dir', prior.dataDir || path.join(appData, 'development-intelligence-data')));
const scratchDir = path.resolve(option('--scratch-dir', prior.scratchDir || path.join(dataDir, 'scratch')));
const requestedRepo = option('--repo-path', prior.repoPath || '');
const repoPath = requestedRepo ? path.resolve(requestedRepo) : '';
const project = option('--project', prior.project || (repoPath ? path.basename(repoPath) : ''));
const retain = Number(option('--retain', prior.retain ?? '3'));
const cacheSize = Number(option('--cache-size', prior.cacheSize ?? '3'));
const port = Number(option('--port', prior.port ?? '8787'));
const optionalHeap = (flag, previous, minimum) => {
  const raw = option(flag, previous);
  if (raw === undefined || raw === null || raw === '' || raw === 'default') return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${flag} must be at least ${minimum} MiB or default`);
  return value;
};
const graphWorkerHeapMB = optionalHeap('--graph-worker-heap-mb', prior.graphWorkerHeapMB, 128);
const scipHeapMB = optionalHeap('--scip-heap-mb', prior.scipHeapMB, 1);
const desktopDir = path.resolve(option('--desktop-dir', prior.desktopDir || (process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs') : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications'))));
if ((repoPath && !project) || (!repoPath && project) || !Number.isSafeInteger(retain) || retain < 1 || !Number.isSafeInteger(cacheSize) || cacheSize < 0 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Specify a project only with a repository, positive retention, a non-negative cache size and a port from 1 to 65535');
if (installDir === source || installDir === dataDir || source.startsWith(`${installDir}${path.sep}`)) throw new Error('Choose an install directory separate from the source and data directories');
if (versioned) {
  if (priorExists) {
    if (migrationPreflight) {
      try { await fs.access(path.join(installDir, 'release-state.json')); throw new Error('This installation already uses versioned releases.'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (typeof prior.installDir !== 'string' || !path.isAbsolute(prior.installDir) || typeof prior.dataDir !== 'string' || !path.isAbsolute(prior.dataDir)) throw new Error('The existing installation does not identify its installation and data locations.');
      const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
      if (normalize(await fs.realpath(prior.installDir)) !== normalize(await fs.realpath(installDir)) || normalize(await fs.realpath(prior.dataDir)) !== normalize(await fs.realpath(dataDir))) throw new Error('Migration preflight must use the existing installation and its configured data location.');
      await assertLegacyProcessesStopped([installDir]);
      const { validateLegacyDataSnapshot } = await import('./local-legacy-data-check.mjs');
      const { linkedComputers, ...graphs } = await validateLegacyDataSnapshot(dataDir, source);
      await assertLegacyProcessesStopped([installDir]);
      console.log(JSON.stringify({ migrationAvailable: true, observedLegacyProcesses: 'stopped', graphs, linkedComputers,
        notice: 'This read-only observation holds no lock and changed no files. Before migrating, close DI on every computer using this data and confirm that it is stopped. Migration performs its own checks and retains a backup.' }, null, 2));
      process.exit(0);
    }
    let preflight = '';
    try { await assertLegacyProcessesStopped([installDir]); }
    catch (error) { preflight = error instanceof Error ? ` ${error.message}.` : ''; }
    throw new Error(`This installation already exists. Update it from DI home, or use the installer migration option for an older installation.${preflight} No installation or data files were changed.`);
  }
  if (migrationPreflight) throw new Error('No existing installation was found for migration preflight.');
  const within = (parent, child) => { const relative = path.relative(parent, child); return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); };
  if (within(installDir, dataDir) || within(dataDir, installDir) || within(installDir, scratchDir) || within(scratchDir, installDir)) throw new Error('Choose separate installation, data and scratch directories.');
  const existingInstall = await fs.readdir(installDir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (existingInstall.length) throw new Error('A new versioned installation needs an empty installation directory.');
  const existingData = await fs.readdir(dataDir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (existingData.length) throw new Error('A new versioned installation needs an empty data directory.');
}
await fs.access(path.join(source, 'dist', 'src', 'graphCli.js'));
await fs.access(path.join(source, 'node_modules'));
if (repoPath) await fs.access(repoPath);
await fs.mkdir(installDir, { recursive: true });
await fs.mkdir(dataDir, { recursive: true });
await fs.mkdir(scratchDir, { recursive: true });
let initialRelease, initialId;
if (versioned) {
  initialRelease = JSON.parse((await fs.readFile(path.join(source, 'release.json'), 'utf8')).replace(/^\uFEFF/u, ''));
  const trust = JSON.parse(await fs.readFile(path.join(source, 'release-trust.json'), 'utf8'));
  if (!['main', 'preview'].includes(initialRelease.track) || !Number.isSafeInteger(initialRelease.sequence) || initialRelease.sequence < 1 ||
      initialRelease.platform !== process.platform || initialRelease.architecture !== process.arch ||
      !Number.isSafeInteger(initialRelease.minimumLauncher) || initialRelease.minimumLauncher < 1 ||
      !Number.isSafeInteger(initialRelease.launcherVersion) || initialRelease.launcherVersion < initialRelease.minimumLauncher ||
      !Number.isSafeInteger(initialRelease.minimumBootstrap) || initialRelease.minimumBootstrap < 1 || initialRelease.minimumBootstrap > BOOTSTRAP_API_VERSION ||
    !Number.isSafeInteger(initialRelease.engineAPI) || !Number.isSafeInteger(initialRelease.launcherEngineMin) || !Number.isSafeInteger(initialRelease.launcherEngineMax) || initialRelease.launcherEngineMin < 1 || initialRelease.engineAPI < initialRelease.launcherEngineMin || initialRelease.engineAPI > initialRelease.launcherEngineMax ||
      trust?.format !== 2) throw new Error('This package is not configured as a versioned release for this computer.');
  try {
    for (const value of [trust.mainOrigin, trust.previewOrigin]) {
      const origin = new URL(value);
      if (origin.protocol !== 'https:' || origin.origin !== value || origin.username || origin.password) throw new Error();
    }
  } catch { throw new Error('The package release trust configuration is invalid.'); }
  initialId = await stageReleaseDirectory(installDir, source, initialRelease);
  for (const file of ['local-bootstrap.mjs', 'local-process-guard.mjs', 'local-release-state.mjs']) await fs.copyFile(path.join(source, 'scripts', file), path.join(installDir, file));
  // Legacy shortcuts use these paths; old login entries must not reconnect.
  await fs.writeFile(path.join(installDir, 'local-home.mjs'), "process.argv.splice(2, 0, 'home'); await import('./local-bootstrap.mjs');\n", { flag: 'wx' });
  await fs.writeFile(path.join(installDir, 'local-launcher.mjs'), "if (process.argv[2] === 'account-run') { console.error('Start connections manually from DI home or di-local.'); process.exit(1); }\nprocess.argv.splice(2, 0, 'command'); await import('./local-bootstrap.mjs');\n", { flag: 'wx' });
  await fs.copyFile(path.join(source, 'release-trust.json'), path.join(installDir, 'release-trust.json'));
} else {
await fs.cp(path.join(source, 'dist'), path.join(installDir, 'dist'), { recursive: true });
// Stage dependencies separately: copying over an existing installation can
// follow old absolute links back into the source checkout, and can leave stale
// packages behind. Keep relative package links relative to the installation.
const dependencies = path.join(installDir, 'node_modules');
const sourceDependencies = await fs.realpath(path.join(source, 'node_modules'));
const dependencyStage = path.join(installDir, `.node-modules-${randomUUID()}`);
const dependencyBackup = path.join(installDir, `.node-modules-${randomUUID()}`);
let backedUpDependencies = false;
try {
  await fs.cp(sourceDependencies, dependencyStage, { recursive: true, verbatimSymlinks: true });
  try { await fs.rename(dependencies, dependencyBackup); backedUpDependencies = true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { await fs.rename(dependencyStage, dependencies); }
  catch (error) {
    if (backedUpDependencies) await fs.rename(dependencyBackup, dependencies);
    throw error;
  }
  if (backedUpDependencies) await fs.rm(dependencyBackup, { recursive: true, force: true });
} finally {
  await fs.rm(dependencyStage, { recursive: true, force: true });
}
await fs.copyFile(path.join(source, 'package.json'), path.join(installDir, 'package.json'));
// Retain the installed dependency manifest alongside the packaged engine.
await fs.copyFile(path.join(source, 'package-lock.json'), path.join(installDir, 'package-lock.json'));
try { await fs.copyFile(path.join(source, 'release.json'), path.join(installDir, 'release.json')); }
catch (error) { if (error.code !== 'ENOENT') throw error; await fs.rm(path.join(installDir, 'release.json'), { force: true }); }
await fs.copyFile(path.join(source, 'scripts', 'local-launcher.mjs'), path.join(installDir, 'local-launcher.mjs'));
await fs.copyFile(path.join(source, 'scripts', 'local-home.mjs'), path.join(installDir, 'local-home.mjs'));
await fs.mkdir(path.join(installDir, 'scripts'), { recursive: true });
for (const script of ['run-oss-understanding.mjs', 'node-test-events-reporter.mjs']) {
  await fs.copyFile(path.join(source, 'scripts', script), path.join(installDir, 'scripts', script));
}
}
await fs.mkdir(path.join(installDir, 'runtime'), { recursive: true });
const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
const installedRuntime = path.join(installDir, 'runtime', nodeName);
let sameRuntime = false;
try { sameRuntime = (await fs.readFile(process.execPath)).equals(await fs.readFile(installedRuntime)); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
if (!sameRuntime) {
  const stagedRuntime = path.join(installDir, 'runtime', `.node-${randomUUID()}${process.platform === 'win32' ? '.exe' : ''}`);
  try {
    await fs.copyFile(process.execPath, stagedRuntime);
    await fs.rename(stagedRuntime, installedRuntime);
  } finally { await fs.rm(stagedRuntime, { force: true }); }
}
await fs.writeFile(path.join(installDir, 'local-settings.json'), JSON.stringify({ ...prior, installDir, dataDir, scratchDir, desktopDir, repoPath, project, retain, cacheSize, port, graphWorkerHeapMB, scipHeapMB }, null, 2));
if (versioned) await initializeReleaseState(installDir, initialId, initialRelease, 1);
// Older releases registered a linked worker at login. Connections are now started explicitly.
const priorStartupDir = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart');
if (!versioned && !noRegistration) await fs.rm(path.join(priorStartupDir, process.platform === 'win32' ? 'Development Intelligence Linked Computer.vbs' : 'development-intelligence-linked-computer.desktop'), { force: true });
if (!noRegistration) await fs.mkdir(desktopDir, { recursive: true });
let desktop = null;
if (process.platform === 'win32') {
  await fs.writeFile(path.join(installDir, 'di-local.cmd'), versioned ? '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0local-bootstrap.mjs" command %*\r\n' : '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0local-launcher.mjs" %*\r\n');
  if (!noRegistration) {
  desktop = path.join(desktopDir, 'Development Intelligence Local.lnk');
  const psString = value => `'${value.replace(/'/g, "''")}'`;
  const script = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${psString(desktop)});$s.TargetPath=${psString(path.join(installDir, 'runtime', 'node.exe'))};$s.Arguments=${psString(versioned ? `"${path.join(installDir, 'local-bootstrap.mjs')}" home` : `"${path.join(installDir, 'local-home.mjs')}"`)};$s.WorkingDirectory=${psString(installDir)};$s.Save()`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Could not create Start Menu shortcut: ${result.stderr || result.error?.message || result.status}`);
  const protocolScript = path.join(installDir, 'protocol-link.ps1');
  await fs.writeFile(protocolScript, versioned ? 'param([string]$Link)\r\n& (Join-Path $PSScriptRoot "runtime\\node.exe") (Join-Path $PSScriptRoot "local-bootstrap.mjs") command protocol-link $Link\r\nRead-Host "Press Enter to close"\r\n' : 'param([string]$Link)\r\n& (Join-Path $PSScriptRoot "runtime\\node.exe") (Join-Path $PSScriptRoot "local-launcher.mjs") protocol-link $Link\r\nRead-Host "Press Enter to close"\r\n');
  const command = `"${path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')}" -NoProfile -ExecutionPolicy Bypass -File "${protocolScript}" "%1"`;
  const register = `$p='HKCU:\\Software\\Classes\\devint';New-Item -Path $p -Force | Out-Null;Set-Item -LiteralPath $p -Value 'URL:Development Intelligence';New-ItemProperty -LiteralPath $p -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null;New-Item -Path "$p\\shell\\open\\command" -Force | Out-Null;Set-Item -LiteralPath "$p\\shell\\open\\command" -Value ${psString(command)}`;
  const registered = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(register, 'utf16le').toString('base64')], { encoding: 'utf8' });
  if (registered.status !== 0) throw new Error(`Could not register the computer link: ${registered.stderr || registered.error?.message || registered.status}`);
  }
} else {
  const launcher = path.join(installDir, 'di-local');
  await fs.writeFile(launcher, versioned ? '#!/bin/sh\napp_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$app_dir/runtime/node" "$app_dir/local-bootstrap.mjs" command "$@"\n' : '#!/bin/sh\napp_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$app_dir/runtime/node" "$app_dir/local-launcher.mjs" "$@"\n', { mode: 0o755 });
  await fs.chmod(launcher, 0o755);
  if (!noRegistration) {
  desktop = path.join(desktopDir, 'development-intelligence-local.desktop');
  const desktopQuote = value => `"${value.replace(/%/g, '%%').replace(/[\\"`$]/g, '\\$&')}"`;
  await fs.writeFile(desktop, `[Desktop Entry]\nType=Application\nName=Development Intelligence Local\nExec=${desktopQuote(installedRuntime)} ${desktopQuote(path.join(installDir, versioned ? 'local-bootstrap.mjs' : 'local-home.mjs'))}${versioned ? ' home' : ''}\nTerminal=false\nCategories=Development;\n`);
  const protocolScript = path.join(installDir, 'protocol-link.sh');
  await fs.writeFile(protocolScript, versioned ? '#!/bin/sh\napp_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$app_dir/runtime/node" "$app_dir/local-bootstrap.mjs" command protocol-link "$1"\nprintf "Press Enter to close: "\nread -r unused\n' : '#!/bin/sh\napp_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$app_dir/runtime/node" "$app_dir/local-launcher.mjs" protocol-link "$1"\nprintf "Press Enter to close: "\nread -r unused\n', { mode: 0o755 });
  await fs.chmod(protocolScript, 0o755);
  const applications = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications');
  await fs.mkdir(applications, { recursive: true });
  const protocolExec = protocolScript.replace(/%/g, '%%').replace(/[\\"`$]/g, '\\$&');
  const handler = path.join(applications, 'development-intelligence-link.desktop');
  await fs.writeFile(handler, `[Desktop Entry]\nType=Application\nName=Link Development Intelligence\nExec="${protocolExec}" %u\nTerminal=true\nNoDisplay=true\nMimeType=x-scheme-handler/devint;\n`);
  const indexed = spawnSync('update-desktop-database', [applications], { encoding: 'utf8' });
  if (indexed.status !== 0) console.warn('The desktop application index could not be updated. Computer link discovery may be unavailable until it is refreshed.');
  const registered = spawnSync('xdg-mime', ['default', 'development-intelligence-link.desktop', 'x-scheme-handler/devint'], { encoding: 'utf8' });
  if (registered.status !== 0) console.warn('Direct computer linking could not be registered. The command shown in the Workbench remains available.');
  }
}
console.log(JSON.stringify({ installed: installDir, launcher: path.join(installDir, process.platform === 'win32' ? 'di-local.cmd' : 'di-local'), desktop, dataDir, scratchDir, project, repoPath, retain, cacheSize, port, graphWorkerHeapMB, scipHeapMB }, null, 2));
};
if (stageRoot !== null) {
  const { assertRecordedMigrationStage } = await import('./local-migration-swap.mjs');
  await assertRecordedMigrationStage({ installDirectory: stageRoot, stageDirectory: installDir, dataDirectory: option('--data-dir', ''), scratchDirectory: option('--scratch-dir', ''), id: stageId });
  await performInstall();
} else {
  const parent = path.dirname(installDir);
  await fs.mkdir(parent, { recursive: true });
  await withReleaseLease(parent, performInstall, 'migration');
}
