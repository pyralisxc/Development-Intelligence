import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { readReleaseState } from './local-release-state.mjs';

// This entry point stays outside the version being replaced. Every launched
// process resolves one immutable engine generation before starting work.
const root = await fs.realpath(path.dirname(fileURLToPath(import.meta.url)));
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
const versions = await fs.realpath(path.join(root, 'versions'));
const engine = await fs.realpath(path.join(versions, state.current));
const relative = path.relative(versions, engine);
if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('The active DI engine is outside the version store');
const entry = path.join(engine, mode === 'home' ? 'local-home.mjs' : 'local-launcher.mjs');
const runtime = path.join(engine, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
const child = spawn(runtime, [entry, ...process.argv.slice(3)], { stdio: 'inherit', windowsHide: true });
const outcome = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); });
process.exitCode = outcome.code ?? (outcome.signal ? 1 : 0);
