import assert from 'node:assert/strict';
import { mkdtemp, mkdir, cp, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { stageReleaseDirectory, activateStagedRelease, rollbackRelease, readReleaseState } from './local-release-state.mjs';
import { probeStagedRelease } from './local-release-probe.mjs';

// Exercise the built application, rather than the tiny simulated server used
// by the release-feed fixture. Everything lives in a disposable directory.
const root = await mkdtemp(path.join(os.tmpdir(), 'di-real-release-'));
try {
  const source = path.join(root, 'bundle'), app = path.join(root, 'app'), data = path.join(root, 'data'), repository = path.join(root, 'project');
  await mkdir(repository);
  await writeFile(path.join(repository, 'index.ts'), 'export function sample(value: number) { return value + 1 }\n');
  for (const args of [['init'], ['add', 'index.ts'], ['-c', 'user.name=DI Test', '-c', 'user.email=di-test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture']]) {
    const git = spawnSync('git', args, { cwd: repository, encoding: 'utf8', windowsHide: true });
    assert.equal(git.status, 0, git.stderr);
  }
  await mkdir(path.join(source, 'runtime'), { recursive: true });
  await cp('dist', path.join(source, 'dist'), { recursive: true });
  await cp('node_modules', path.join(source, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  await cp('scripts', path.join(source, 'scripts'), { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) await copyFile(file, path.join(source, file));
  await copyFile('packaging/release-trust.json', path.join(source, 'release-trust.json'));
  await copyFile(process.execPath, path.join(source, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'));
  const release = { version: '2.9.0', sourceRevision: 'a'.repeat(40), track: 'main', sequence: 1, minimumLauncher: 1, launcherVersion: 1,
    minimumBootstrap: 1, engineAPI: 1, launcherEngineMin: 1, launcherEngineMax: 1, platform: process.platform, architecture: process.arch,
    data: { readMin: 1, readMax: 1, write: 1 } };
  await writeFile(path.join(source, 'release.json'), JSON.stringify(release));
  const install = spawnSync(process.execPath, [path.join(source, 'scripts', 'install-local.mjs'), '--versioned', '--no-registration', '--install-dir', app,
    '--data-dir', data, '--scratch-dir', path.join(root, 'scratch'), '--repo-path', repository, '--project', 'fixture'], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
  assert.equal(install.status, 0, install.stderr);
  const run = command => spawnSync(process.execPath, [path.join(app, 'local-bootstrap.mjs'), 'command', command], { encoding: 'utf8', windowsHide: true, timeout: 300_000 });
  const build = run('build');
  assert.equal(build.status, 0, build.stderr);
  const originalHistory = run('history');
  assert.equal(originalHistory.status, 0, originalHistory.stderr);
  assert.match(originalHistory.stdout, /graphId/);
  await writeFile(path.join(data, 'sentinel'), 'preserve');
  const old = await readReleaseState(app), next = { ...release, sourceRevision: 'b'.repeat(40), sequence: 2 };
  await writeFile(path.join(source, 'release.json'), JSON.stringify(next));
  const id = await stageReleaseDirectory(app, source, next);
  await probeStagedRelease(app, id);
  await activateStagedRelease(app, id, next);
  assert.equal((await readReleaseState(app)).current, id);
  const updatedHistory = run('history');
  assert.equal(updatedHistory.status, 0, updatedHistory.stderr);
  assert.equal(updatedHistory.stdout, originalHistory.stdout);
  await rollbackRelease(app);
  const state = await readReleaseState(app);
  assert.equal(state.current, old.current);
  assert.equal(state.launcher, id);
  const restoredHistory = run('history');
  assert.equal(restoredHistory.status, 0, restoredHistory.stderr);
  assert.equal(restoredHistory.stdout, originalHistory.stdout);
  assert.equal(await readFile(path.join(data, 'sentinel'), 'utf8'), 'preserve');
  console.log('The built local Workbench passed a staged startup, activation, and rollback with preserved data.');
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); }
