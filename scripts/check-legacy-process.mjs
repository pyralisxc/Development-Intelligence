import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, rename, rm, writeFile, readFile, access } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { assertLegacyProcessesStopped } from './local-legacy-preflight.mjs';

// An old runtime does not hold the launcher's lease. Exercise a real process,
// including the case where its installation directory has already moved.
const root = await mkdtemp(path.join(os.tmpdir(), 'di-legacy-check-'));
const original = path.join(root, 'old-installation'), moved = path.join(root, 'retained-installation');
let child;
try {
  await mkdir(path.join(original, 'runtime'), { recursive: true });
  await writeFile(path.join(original, 'local-settings.json'), JSON.stringify({ installDir: original, dataDir: path.join(root, 'data'), scratchDir: path.join(root, 'scratch') }));
  await writeFile(path.join(original, 'sentinel'), 'keep');
  const binary = path.join(original, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  await copyFile(process.execPath, binary);
  child = spawn(binary, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('Legacy fixture exited early'))); });
  await assert.rejects(assertLegacyProcessesStopped([original]), /Close the old DI Workbench/);
  const attempt = spawnSync(process.execPath, [path.resolve('scripts/install-local.mjs'), '--versioned', '--no-registration', '--install-dir', original], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(attempt.status, 0);
  assert.match(attempt.stderr, /Migration for existing installations is not available yet/);
  assert.match(attempt.stderr, /Close the old DI Workbench/);
  assert.equal(await readFile(path.join(original, 'sentinel'), 'utf8'), 'keep');
  await assert.rejects(access(path.join(root, 'data')), { code: 'ENOENT' });
  await rename(original, moved);
  await assert.rejects(assertLegacyProcessesStopped([original, moved]), /Close the old DI Workbench/);
  child.kill();
  await new Promise(resolve => child.once('exit', resolve));
  child = null;
  await assertLegacyProcessesStopped([original, moved]);
  console.log('Legacy process preflight detects a running runtime before and after its installation moves.');
} finally {
  if (child) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
