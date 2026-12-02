import assert from 'node:assert/strict';
import { mkdtemp, mkdir, cp, copyFile, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { stageReleaseDirectory, activateStagedRelease, rollbackRelease, readReleaseState } from './local-release-state.mjs';
import { probeStagedRelease } from './local-release-probe.mjs';
import { validateLegacyDataSnapshot } from './local-legacy-data-check.mjs';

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
  const snapshot = path.join(root, 'snapshot');
  await mkdir(snapshot);
  await cp(path.join(data, 'source-graphs'), path.join(snapshot, 'source-graphs'), { recursive: true });
  const priorReadOnly = process.env.DEVINT_GRAPH_READ_ONLY_SNAPSHOT;
  assert.deepEqual(await validateLegacyDataSnapshot(snapshot, source), { projects: 1, generations: 1, linkedComputers: 0 });
  assert.equal(process.env.DEVINT_GRAPH_READ_ONLY_SNAPSHOT, priorReadOnly);
  const [projectDirectory] = (await readdir(path.join(snapshot, 'source-graphs'))).filter(name => /^[a-f0-9]{64}$/u.test(name));
  const graphDirectory = path.join(snapshot, 'source-graphs', projectDirectory);
  const catalog = JSON.parse(await readFile(path.join(graphDirectory, 'catalog.json'), 'utf8'));
  const generationDirectory = path.join(graphDirectory, catalog.entries[0].generation);
  const manifestPath = path.join(generationDirectory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.ok(manifest.parts.length);
  const partPath = path.join(generationDirectory, manifest.parts[0].file), bytes = await readFile(partPath);
  await writeFile(partPath, Buffer.concat([bytes, Buffer.from(' ')]));
  await assert.rejects(validateLegacyDataSnapshot(snapshot, source), /part changed/);
  await writeFile(partPath, bytes);
  const originalSchema = manifest.graph.schemaVersion;
  manifest.graph.schemaVersion = 999;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(validateLegacyDataSnapshot(snapshot, source), /legacy graph schema/);
  manifest.graph.schemaVersion = originalSchema;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const legacy = path.join(root, 'legacy');
  await mkdir(legacy);
  const legacySettings = JSON.parse(await readFile(path.join(app, 'local-settings.json'), 'utf8'));
  await writeFile(path.join(legacy, 'local-settings.json'), JSON.stringify({ ...legacySettings, installDir: legacy, dataDir: snapshot, scratchDir: path.join(root, 'legacy-scratch') }));
  await writeFile(path.join(legacy, 'sentinel'), 'keep');
  const preflight = spawnSync(process.execPath, [path.join(source, 'scripts', 'install-local.mjs'), '--versioned', '--migration-preflight', '--install-dir', legacy], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
  assert.equal(preflight.status, 0, preflight.stderr);
  const observed = JSON.parse(preflight.stdout);
  assert.equal(observed.migrationAvailable, false);
  assert.deepEqual(observed.graphs, { projects: 1, generations: 1 });
  assert.equal(observed.linkedComputers, 0);
  assert.equal(await readFile(path.join(legacy, 'sentinel'), 'utf8'), 'keep');
  const migration = spawnSync(process.execPath, [path.join(source, 'scripts', 'install-local.mjs'), '--migrate', '--confirm-quiescent', '--install-dir', legacy], { encoding: 'utf8', windowsHide: true, timeout: 900_000 });
  assert.equal(migration.status, 0, migration.stderr);
  const migrated = JSON.parse(migration.stdout);
  assert.equal(await readFile(path.join(migrated.previousInstallation, 'sentinel'), 'utf8'), 'keep');
  assert.deepEqual(await validateLegacyDataSnapshot(migrated.dataBackup, source), { projects: 1, generations: 1, linkedComputers: 0 });
  const migratedHistory = spawnSync(process.execPath, [path.join(legacy, 'local-launcher.mjs'), 'history'], { encoding: 'utf8', windowsHide: true, timeout: 300_000 });
  assert.equal(migratedHistory.status, 0, migratedHistory.stderr);
  assert.equal(migratedHistory.stdout, originalHistory.stdout);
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
  console.log('The built local Workbench preserved a real graph across migration, activation, and rollback.');
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); }
