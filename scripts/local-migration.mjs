import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { legacyMigrationPaths, withLegacyMigrationLease, beginLegacyPreparationUnderLease, commitLegacySwapUnderLease, recoverLegacySwapUnderLease, recoverLegacySwap } from './local-migration-swap.mjs';
import { assertLegacyProcessesStopped } from './local-legacy-preflight.mjs';

const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
const inside = (parent, child) => { const rel = path.relative(normalize(parent), normalize(child)); return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
async function exists(file) { try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function prepareCandidate(source, stage, data, scratch) {
  const installer = path.join(source, 'scripts', 'install-local.mjs');
  const child = spawn(process.execPath, [installer, '--versioned', '--no-registration', '--install-dir', stage, '--data-dir', data, '--scratch-dir', scratch], { stdio: 'ignore', windowsHide: true });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 15 * 60_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  if (exit !== 0) throw new Error('The candidate installation could not be prepared. The existing installation was not changed.');
}
async function compatibilityEntrypoints(stage) {
  // Existing shortcuts and protocol handlers point to these stable root paths.
  await fs.writeFile(path.join(stage, 'local-home.mjs'), "process.argv.splice(2, 0, 'home'); await import('./local-bootstrap.mjs');\n", { flag: 'wx' });
  // Old login entries invoke this exact path with account-run. They may still
  // exist after the swap, so never let that legacy entry start a connection.
  // Explicit commands use the new di-local entry point instead.
  await fs.writeFile(path.join(stage, 'local-launcher.mjs'), "if (process.argv[2] === 'account-run') { console.error('Start connections manually from DI home or di-local.'); process.exit(1); }\nprocess.argv.splice(2, 0, 'command'); await import('./local-bootstrap.mjs');\n", { flag: 'wx' });
  if (process.platform === 'win32') {
    await fs.writeFile(path.join(stage, 'protocol-link.ps1'), 'param([string]$Link)\r\n& (Join-Path $PSScriptRoot "runtime\\node.exe") (Join-Path $PSScriptRoot "local-bootstrap.mjs") command protocol-link $Link\r\nRead-Host "Press Enter to close"\r\n', { flag: 'wx' });
  } else {
    const script = path.join(stage, 'protocol-link.sh');
    await fs.writeFile(script, '#!/bin/sh\napp_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n"$app_dir/runtime/node" "$app_dir/local-bootstrap.mjs" command protocol-link "$1"\nprintf "Press Enter to close: "\nread -r unused\n', { flag: 'wx', mode: 0o755 });
    await fs.chmod(script, 0o755);
  }
}
async function removeCreatedDirectory(directory, parent, expectedName) {
  const stat = await fs.lstat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return;
  const real = await fs.realpath(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || normalize(path.dirname(real)) !== normalize(parent) || path.basename(real) !== expectedName) throw new Error('A temporary migration directory needs manual attention.');
  await fs.rm(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** Prepare an isolated versioned candidate and commit it through the journaled
 * swap. The caller must require explicit confirmation that every computer using
 * the data directory has stopped DI. No connection is started by migration. */
export async function migrateLegacyInstallation({ installDirectory, sourceDirectory, confirmedQuiescent }, progress = async () => {}) {
  if (!confirmedQuiescent) throw new Error('Close DI on every computer using this data directory and confirm before migrating.');
  return withLegacyMigrationLease(installDirectory, async lease => {
  const recovered = await recoverLegacySwapUnderLease(lease, installDirectory);
  if (recovered?.outcome === 'completed') return { installDir: path.resolve(installDirectory), previousInstallation: recovered.previousInstallation, dataBackup: recovered.dataBackup, recovered: true };
  if (recovered?.outcome === 'restored') await progress({ phase: 'recovered' });
  const id = randomBytes(16).toString('hex'), paths = await legacyMigrationPaths(installDirectory, id);
  if (await exists(path.join(paths.root, 'release-state.json'))) throw new Error('This installation already uses versioned releases.');
  const stat = await fs.lstat(paths.root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The existing installation must be a regular directory.');
  const config = JSON.parse(await fs.readFile(path.join(paths.root, 'local-settings.json'), 'utf8'));
  if (typeof config.installDir !== 'string' || !path.isAbsolute(config.installDir) || typeof config.dataDir !== 'string' || !path.isAbsolute(config.dataDir)) throw new Error('The existing installation and data locations could not be determined.');
  const source = await fs.realpath(sourceDirectory), data = await fs.realpath(config.dataDir), old = await fs.realpath(paths.root);
  if (normalize(await fs.realpath(config.installDir)) !== normalize(old) || inside(old, data) || inside(data, old)) throw new Error('The existing installation and data must be separate, matching locations.');
  if (inside(old, source) || inside(source, old) || inside(data, source) || inside(source, data)) throw new Error('The candidate package must be separate from the existing installation and data.');
  await assertLegacyProcessesStopped([paths.root, data]);
  const dummyData = `${paths.stage}-data`, dummyScratch = `${paths.stage}-scratch`;
  const temporary = [paths.stage, dummyData, dummyScratch];
  if (await Promise.all(temporary.map(exists)).then(items => items.some(Boolean))) throw new Error('A temporary migration location already exists.');
  const created = [];
  let result, failure, failed = false, cleanupWarning, preparationAttempted = false;
  try {
    preparationAttempted = true;
    await beginLegacyPreparationUnderLease(lease, { installDirectory: paths.root, dataDirectory: data, id });
    for (const directory of temporary) { await fs.mkdir(directory); created.push(directory); }
    await progress({ phase: 'preparing' });
    await prepareCandidate(source, paths.stage, dummyData, dummyScratch);
    await compatibilityEntrypoints(paths.stage);
    await fs.writeFile(path.join(paths.stage, '.di-migration-pending'), JSON.stringify({ format: 1, id }), { flag: 'wx', mode: 0o600 });
    result = await commitLegacySwapUnderLease(lease, { installDirectory: paths.root, stageDirectory: paths.stage, id }, { progress });
  } catch (error) {
    failed = true;
    failure = error;
    if (preparationAttempted) {
      try {
        const outcome = await recoverLegacySwapUnderLease(lease, paths.root);
        if (outcome?.outcome === 'completed') { result = { installDir: paths.root, previousInstallation: outcome.previousInstallation, dataBackup: outcome.dataBackup }; failed = false; }
      } catch { failure = new Error('Migration was interrupted. Run the installer again to recover; no previous installation was deleted.', { cause: error }); }
    }
  } finally {
    // Do not remove any staged candidate needed by an unfinished journal.
    let journalPending = true;
    try { journalPending = await exists(paths.journal); }
    catch { cleanupWarning = 'Some temporary migration files remain beside the installation.'; }
    if (!journalPending) {
      for (const directory of created.reverse()) {
        try { await removeCreatedDirectory(directory, paths.parent, path.basename(directory)); }
        catch { cleanupWarning = 'Some temporary migration files remain beside the installation.'; }
      }
    }
  }
  if (failed) throw failure;
  if (recovered?.retainedStage) cleanupWarning = 'An earlier interrupted preparation remains beside the installation for review.';
  return cleanupWarning ? { ...result, cleanupWarning } : result;
  });
}
export { recoverLegacySwap };
