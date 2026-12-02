import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, access, rm, realpath } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { legacyMigrationPaths, commitLegacySwap, recoverLegacySwap, withLegacyMigrationLease, beginLegacyPreparationUnderLease } from './local-migration-swap.mjs';
import { readReleaseState } from './local-release-state.mjs';

if (process.argv[2] === '--interrupt') {
  const [installDirectory, stageDirectory, id, phase] = process.argv.slice(3);
  await commitLegacySwap({ installDirectory, stageDirectory, id }, { afterPhase: async value => { if (value === phase) process.exit(73); } });
  throw new Error('The interruption point was not reached');
}
if (process.argv[2] === '--interrupt-staging') {
  const [installDirectory, dataDirectory, id] = process.argv.slice(3);
  await withLegacyMigrationLease(installDirectory, async lease => {
    await beginLegacyPreparationUnderLease(lease, { installDirectory, dataDirectory, id });
    process.exit(73);
  });
}
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'di-migration-swap-')));
try {
  async function fixture(name) {
    const parent = path.join(root, name); await mkdir(parent);
    const installDirectory = path.join(parent, 'app'), data = path.join(parent, 'data'), id = randomBytes(16).toString('hex');
    await mkdir(installDirectory); await mkdir(data);
    await writeFile(path.join(installDirectory, 'legacy-marker'), 'old installation');
    await writeFile(path.join(installDirectory, 'local-settings.json'), JSON.stringify({ installDir: installDirectory, dataDir: data, scratchDir: path.join(parent, 'scratch') }));
    await writeFile(path.join(data, 'sentinel'), 'keep data');
    const paths = await legacyMigrationPaths(installDirectory, id), stage = paths.stage;
    const version = `${'a'.repeat(40)}-${'b'.repeat(16)}`, engine = path.join(stage, 'versions', version);
    for (const directory of ['runtime', 'dist/src/intelligence', 'dist/src']) await mkdir(path.join(engine, directory), { recursive: true });
    await mkdir(path.join(stage, 'runtime'));
    const node = process.platform === 'win32' ? 'node.exe' : 'node';
    await copyFile(process.execPath, path.join(stage, 'runtime', node)); await copyFile(process.execPath, path.join(engine, 'runtime', node));
    for (const file of ['local-bootstrap.mjs', 'local-process-guard.mjs', 'local-release-state.mjs']) await copyFile(path.join('scripts', file), path.join(stage, file));
    await writeFile(path.join(stage, '.di-migration-pending'), JSON.stringify({ format: 1, id }));
    await writeFile(path.join(stage, 'release-state.json'), JSON.stringify({ format: 1, current: version, launcher: version, previous: null, dataFormat: 1, highest: { main: 1, preview: 0 } }));
    await writeFile(path.join(stage, 'local-settings.json'), JSON.stringify({ installDir: stage, dataDir: path.join(parent, 'dummy') }));
    await writeFile(path.join(engine, 'package.json'), '{"type":"module"}');
    await writeFile(path.join(engine, 'release.json'), JSON.stringify({ sourceRevision: 'a'.repeat(40), version: '2.9.0', track: 'main', sequence: 1, platform: process.platform, architecture: process.arch,
      minimumLauncher: 1, launcherVersion: 1, minimumBootstrap: 1, engineAPI: 1, launcherEngineMin: 1, launcherEngineMax: 1, data: { readMin: 1, readMax: 1, write: 1 } }));
    await writeFile(path.join(engine, 'dist/src/intelligence/localGraphStore.js'), 'export async function localSourceGraphHistory(){}; export async function readLocalSourceGraph(){}');
    await writeFile(path.join(engine, 'dist/src/types.js'), 'export const GRAPH_SCHEMA_VERSION=2');
    await writeFile(path.join(engine, 'dist/src/http.js'), "import {createServer} from 'node:http'; export function createDevelopmentIntelligenceServer(){return createServer((_q,r)=>r.end('ok'))}");
    await writeFile(path.join(engine, 'local-home.mjs'), '');
    await writeFile(path.join(engine, 'local-launcher.mjs'), "console.log('new launcher')");
    return { installDirectory, stageDirectory: stage, data, id, paths, version };
  }
  async function recover(installDirectory) {
    for (let attempt = 0; ; attempt++) {
      try { return await recoverLegacySwap(installDirectory); }
      catch (error) { if (!(error instanceof Error) || !error.message.includes('lease is in use') || attempt === 30) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
  }
  const ok = await fixture('success');
  const staging = await fixture('interrupted-staging');
  const interrupted = spawnSync(process.execPath, [path.resolve('scripts/check-migration-swap.mjs'), '--interrupt-staging', staging.installDirectory, staging.data, staging.id], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(interrupted.status, 73, interrupted.stderr);
  const stagedNode = path.join(staging.stageDirectory, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  const orphan = spawn(stagedNode, ['-e', "console.log('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    await new Promise((resolve, reject) => { orphan.stdout.once('data', resolve); orphan.once('error', reject); orphan.once('exit', () => reject(new Error('Staged process exited early'))); });
    await assert.rejects(recover(staging.installDirectory), /Close the old DI Workbench/);
  } finally { orphan.kill(); await new Promise(resolve => orphan.once('exit', resolve)); }
  const stagingRecovery = await recover(staging.installDirectory);
  assert.equal(stagingRecovery.outcome, 'restored');
  assert.equal(stagingRecovery.retainedStage, staging.stageDirectory);
  assert.equal(await readFile(path.join(staging.installDirectory, 'legacy-marker'), 'utf8'), 'old installation');
  await access(path.join(staging.stageDirectory, '.di-migration-pending'));
  const forgedStage = spawnSync(process.execPath, [path.resolve('scripts/install-local.mjs'), '--versioned', '--no-registration', '--install-dir', staging.stageDirectory, '--data-dir', `${staging.stageDirectory}-data`, '--scratch-dir', `${staging.stageDirectory}-scratch`, '--migration-stage-root', staging.installDirectory, '--migration-stage-id', staging.id], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.notEqual(forgedStage.status, 0); assert.match(forgedStage.stderr, /migration preparation record is invalid/i);
  await withLegacyMigrationLease(staging.installDirectory, async () => {
    await assert.rejects(recoverLegacySwap(staging.installDirectory), /lease is in use/);
    const competingInstall = spawnSync(process.execPath, [path.resolve('scripts/install-local.mjs'), '--no-registration', '--install-dir', staging.installDirectory], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.notEqual(competingInstall.status, 0);
    assert.match(competingInstall.stderr, /lease is in use/);
    assert.equal(await readFile(path.join(staging.installDirectory, 'legacy-marker'), 'utf8'), 'old installation');
  });
  const gated = spawnSync(process.execPath, [path.join(ok.stageDirectory, 'local-bootstrap.mjs'), 'command', 'history'], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(gated.status, 0);
  assert.match(gated.stderr, /migration is incomplete/);
  const completed = await commitLegacySwap(ok);
  assert.equal(await readFile(path.join(ok.data, 'sentinel'), 'utf8'), 'keep data');
  assert.equal(await readFile(path.join(completed.dataBackup, 'sentinel'), 'utf8'), 'keep data');
  assert.equal(await readFile(path.join(completed.previousInstallation, 'legacy-marker'), 'utf8'), 'old installation');
  assert.equal((await readReleaseState(ok.installDirectory)).current, ok.version);
  await assert.rejects(access(path.join(ok.installDirectory, '.di-migration-pending')), { code: 'ENOENT' });
  const launched = spawnSync(process.execPath, [path.join(ok.installDirectory, 'local-bootstrap.mjs'), 'command', 'history'], { encoding: 'utf8', windowsHide: true });
  assert.equal(launched.status, 0, launched.stderr);
  assert.match(launched.stdout, /new launcher/);
  assert.equal(await recoverLegacySwap(ok.installDirectory), null);
  const failed = await fixture('failed-cutover');
  await assert.rejects(commitLegacySwap(failed, { afterPhase: async phase => { if (phase === 'candidate-renamed') throw new Error('fixture failure'); } }), /fixture failure/);
  assert.equal(await readFile(path.join(failed.installDirectory, 'legacy-marker'), 'utf8'), 'old installation');
  assert.equal(await readFile(path.join(failed.data, 'sentinel'), 'utf8'), 'keep data');
  const late = await fixture('late-error');
  const lateResult = await commitLegacySwap(late, { afterPhase: async phase => { if (phase === 'marker-cleared') throw new Error('late fixture failure'); } });
  assert.equal((await readReleaseState(late.installDirectory)).current, late.version);
  assert.equal(await readFile(path.join(lateResult.previousInstallation, 'legacy-marker'), 'utf8'), 'old installation');
  const unsupported = await fixture('unsupported-data');
  await mkdir(path.join(unsupported.data, 'source-graphs'));
  await writeFile(path.join(unsupported.data, 'source-graphs', 'unknown'), 'preserve');
  await assert.rejects(commitLegacySwap(unsupported), /unrecognized entry/);
  assert.equal(await readFile(path.join(unsupported.installDirectory, 'legacy-marker'), 'utf8'), 'old installation');
  assert.equal(await readFile(path.join(unsupported.data, 'source-graphs', 'unknown'), 'utf8'), 'preserve');
  for (const phase of ['prepared', 'old-renamed', 'backup-ready', 'candidate-renamed', 'journal-committed', 'marker-cleared']) {
    const item = await fixture(phase);
    const child = spawnSync(process.execPath, [path.resolve('scripts/check-migration-swap.mjs'), '--interrupt', item.installDirectory, item.stageDirectory, item.id, phase], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    assert.equal(child.status, 73, `${phase}: ${child.stderr}`);
    let result;
    if (phase === 'old-renamed') {
      const ordinaryInstall = spawnSync(process.execPath, [path.resolve('scripts/install-local.mjs'), '--no-registration', '--install-dir', item.installDirectory], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
      assert.notEqual(ordinaryInstall.status, 0);
      assert.match(ordinaryInstall.stderr, /migration is incomplete/i);
      await assert.rejects(access(item.installDirectory), { code: 'ENOENT' });
      assert.equal(await readFile(path.join(item.paths.previous, 'legacy-marker'), 'utf8'), 'old installation');
      let command;
      for (let attempt = 0; ; attempt++) {
        command = spawnSync(process.execPath, [path.resolve('scripts/install-local.mjs'), '--recover-migration', '--install-dir', item.installDirectory], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
        if (command.status === 0 || !command.stderr.includes('lease is in use') || attempt === 30) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(command.status, 0, command.stderr);
      result = JSON.parse(command.stdout);
      assert.equal(result.operation, 'migration-recovery');
    } else result = await recover(item.installDirectory);
    assert.equal(result.outcome, phase === 'marker-cleared' ? 'completed' : 'restored');
    assert.equal(await readFile(path.join(item.data, 'sentinel'), 'utf8'), 'keep data');
    if (phase === 'marker-cleared') {
      assert.equal((await readReleaseState(item.installDirectory)).current, item.version);
      assert.equal(await readFile(path.join(result.previousInstallation, 'legacy-marker'), 'utf8'), 'old installation');
      assert.equal(await readFile(path.join(result.dataBackup, 'sentinel'), 'utf8'), 'keep data');
    } else assert.equal(await readFile(path.join(item.installDirectory, 'legacy-marker'), 'utf8'), 'old installation');
    assert.equal(await recover(item.installDirectory), null);
  }
  const active = await fixture('active');
  await mkdir(path.join(active.installDirectory, 'runtime'));
  const oldNode = path.join(active.installDirectory, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  await copyFile(process.execPath, oldNode);
  const running = spawn(oldNode, ['-e', "console.log('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    await new Promise((resolve, reject) => { running.stdout.once('data', resolve); running.once('error', reject); running.once('exit', () => reject(new Error('Legacy process exited early'))); });
    await assert.rejects(commitLegacySwap(active), /Close the old DI Workbench/);
    assert.equal(await readFile(path.join(active.installDirectory, 'legacy-marker'), 'utf8'), 'old installation');
  } finally { running.kill(); await new Promise(resolve => running.once('exit', resolve)); }
  const racing = await fixture('racing');
  await mkdir(path.join(racing.installDirectory, 'runtime'));
  const runtimeName = process.platform === 'win32' ? 'node.exe' : 'node';
  await copyFile(process.execPath, path.join(racing.installDirectory, 'runtime', runtimeName));
  let racedProcess;
  try {
    await assert.rejects(commitLegacySwap(racing, { afterPhase: async phase => {
      if (phase !== 'old-renamed') return;
      racedProcess = spawn(path.join(racing.paths.previous, 'runtime', runtimeName), ['-e', "console.log('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      await new Promise((resolve, reject) => { racedProcess.stdout.once('data', resolve); racedProcess.once('error', reject); racedProcess.once('exit', () => reject(new Error('Racing legacy process exited early'))); });
    } }), /Close the old DI Workbench/);
    assert.equal(await readFile(path.join(racing.installDirectory, 'legacy-marker'), 'utf8'), 'old installation');
    assert.equal(await readFile(path.join(racing.data, 'sentinel'), 'utf8'), 'keep data');
  } finally { if (racedProcess) { racedProcess.kill(); await new Promise(resolve => racedProcess.once('exit', resolve)); } }
  console.log('Migration swap preserves backups and recovers after interruption at each cutover boundary.');
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
