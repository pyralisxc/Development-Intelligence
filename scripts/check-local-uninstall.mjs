import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, access, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { writeReleaseState } from './local-release-state.mjs';

const temporary = await mkdtemp(path.join(os.tmpdir(), 'di-uninstall-check-'));
try {
  async function fixture(name, nestedProject = false, active = false) {
    const base = path.join(temporary, name); await mkdir(base);
    const app = path.join(base, 'app'), data = path.join(base, 'data'), scratch = path.join(base, 'scratch'), desktop = path.join(base, 'shortcuts');
    for (const directory of [app, data, scratch, desktop]) await mkdir(directory);
    const repo = path.join(nestedProject ? app : base, 'project'); await mkdir(repo);
    const id = 'a'.repeat(40) + '-' + '1'.repeat(16);
    await mkdir(path.join(app, 'versions', id), { recursive: true }); await mkdir(path.join(app, 'runtime'));
    await writeFile(path.join(app, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'), '');
    for (const file of ['local-bootstrap.mjs', 'local-process-guard.mjs']) await writeFile(path.join(app, file), '');
    await writeFile(path.join(data, 'graph'), 'keep'); await writeFile(path.join(repo, 'source'), 'keep');
    await writeFile(path.join(app, 'local-settings.json'), JSON.stringify({ installDir: app, dataDir: data, scratchDir: scratch, repoPath: repo, desktopDir: desktop }));
    await writeReleaseState(app, { format: 1, current: id, launcher: id, previous: null, dataFormat: 1, highest: { main: 1, preview: 0 } });
    if (active) { await mkdir(path.join(app, 'running')); await writeFile(path.join(app, 'running', 'a'.repeat(32) + '.json'), JSON.stringify({ pid: process.pid })); }
    const home = spawn(process.execPath, ['-e', 'setTimeout(()=>{},250)'], { windowsHide: true });
    const helper = spawn(process.execPath, ['scripts/local-uninstall-helper.mjs', app, String(home.pid)], { cwd: process.cwd(), stdio: 'inherit', windowsHide: true });
    await new Promise((resolve, reject) => { helper.once('error', reject); helper.once('exit', resolve); });
    await access(path.join(data, 'graph')); await access(path.join(repo, 'source'));
    return app;
  }
  const removed = await fixture('removed'); await assert.rejects(access(removed));
  const nested = await fixture('nested', true); assert.match(JSON.parse(await readFile(path.join(nested, 'release-operation.json'), 'utf8')).message, /Project source is inside/);
  const active = await fixture('active', false, true); assert.match(JSON.parse(await readFile(path.join(active, 'release-operation.json'), 'utf8')).message, /Close the local Workbench/);
  console.log('Uninstall preserves user files and refuses nested source or active processes.');
} finally { await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
