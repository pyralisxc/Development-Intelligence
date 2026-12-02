import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { BOOTSTRAP_API_VERSION, readReleaseState, releaseDirectory, versionManifest } from './local-release-state.mjs';

// This entry point stays outside the version being replaced. Every launched
// process resolves one immutable engine generation before starting work.
const root = await fs.realpath(path.dirname(fileURLToPath(import.meta.url)));
try {
  await fs.lstat(path.join(root, '.di-migration-pending'));
  throw new Error('A DI migration is incomplete. Run the installer again to recover it.');
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const mode = process.argv[2];
if (mode !== 'home' && mode !== 'command') throw new Error('Choose the DI home or command entry point');
process.env.DEVINT_INSTALL_ROOT = root;
const guard = pathToFileURL(path.join(root, 'local-process-guard.mjs')).href;
await import(guard);
// Node descendants, including detached Workbenches, register before executing.
const guardOption = `--import=${guard}`;
if (!(process.env.NODE_OPTIONS || '').split(/\s+/u).includes(guardOption)) {
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${guardOption}`.trim();
}
const state = await readReleaseState(root);
const engine = await releaseDirectory(root, state.current), launcher = await releaseDirectory(root, state.launcher);
const engineInfo = await versionManifest(root, state.current), launcherInfo = await versionManifest(root, state.launcher);
if (!Number.isSafeInteger(launcherInfo.minimumBootstrap) || launcherInfo.minimumBootstrap < 1 || launcherInfo.minimumBootstrap > BOOTSTRAP_API_VERSION ||
    !Number.isSafeInteger(launcherInfo.launcherVersion) || launcherInfo.launcherVersion < 1 || !Number.isSafeInteger(engineInfo.minimumLauncher) || engineInfo.minimumLauncher < 1 || launcherInfo.launcherVersion < engineInfo.minimumLauncher ||
    !Number.isSafeInteger(engineInfo.engineAPI) || !Number.isSafeInteger(launcherInfo.launcherEngineMin) || !Number.isSafeInteger(launcherInfo.launcherEngineMax) ||
    engineInfo.engineAPI < launcherInfo.launcherEngineMin || engineInfo.engineAPI > launcherInfo.launcherEngineMax) throw new Error('The selected launcher and DI engine are not compatible');
process.env.DEVINT_ENGINE_ROOT = engine;
process.env.DEVINT_LAUNCHER_ROOT = launcher;
const entry = path.join(launcher, mode === 'home' ? 'local-home.mjs' : 'local-launcher.mjs');
const runtime = path.join(launcher, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
const child = spawn(runtime, [entry, ...process.argv.slice(3)], { stdio: 'inherit', windowsHide: true });
const outcome = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); });
process.exitCode = outcome.code ?? (outcome.signal ? 1 : 0);
