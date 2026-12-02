import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withReleaseLease, readReleaseState, releaseDirectory, renameWithRetry, migrationPathKey } from './local-release-state.mjs';
import { assertLegacyProcessesStopped } from './local-legacy-preflight.mjs';
import { createMigrationBackup, verifyMigrationBackup } from './local-migration-backup.mjs';
import { validateLegacyDataSnapshot } from './local-legacy-data-check.mjs';
import { probeStagedRelease } from './local-release-probe.mjs';

const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
const same = (left, right) => normalize(left) === normalize(right);
const marker = '.di-migration-pending';
const phases = ['staging', 'prepared', 'quarantined', 'backup-ready', 'installed', 'committed'];
const leaseKey = Symbol('legacy migration lease');
async function exists(file) { try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function syncDirectory(directory) {
  try { const handle = await fs.open(directory, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
  catch (error) { if (!['EINVAL', 'EPERM', 'EISDIR', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error; }
}
async function atomicFile(file, value, initial = false) {
  const target = initial ? file : `${file}.${randomBytes(12).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await fs.open(target, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); await handle.close(); handle = undefined;
    if (!initial) await renameWithRetry(target, file);
    await syncDirectory(path.dirname(file));
  } finally { if (handle) await handle.close(); if (!initial) await fs.rm(target, { force: true }); }
}
async function directory(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The migration path is not a safe directory');
}
async function safeFile(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('The migration record is invalid');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}
async function roots(installDirectory, id) {
  if (!path.isAbsolute(installDirectory) || !/^[a-f0-9]{32}$/u.test(id)) throw new Error('The migration path is invalid');
  const requested = path.resolve(installDirectory), parent = await fs.realpath(path.dirname(requested));
  if (!same(parent, path.dirname(requested)) || requested === path.parse(requested).root) throw new Error('Choose an installation directory without a linked parent');
  const root = path.join(parent, path.basename(requested));
  const key = migrationPathKey(root), prefix = `.di-migration-${key}-${id}`;
  return { root, parent, stage: path.join(parent, `${prefix}-stage`), previous: path.join(parent, `${prefix}-previous`), journal: path.join(parent, `.di-migration-${key}.json`) };
}
export async function legacyMigrationPaths(installDirectory, id) { return roots(installDirectory, id); }
async function markerMatches(root, id) {
  try { const value = await safeFile(path.join(root, marker)); return value?.format === 1 && value.id === id; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function legacySettings(root, expectedRoot) {
  await directory(root);
  const settings = await safeFile(path.join(root, 'local-settings.json'));
  if (typeof settings.installDir !== 'string' || !path.isAbsolute(settings.installDir) || !same(path.resolve(settings.installDir), expectedRoot) ||
      typeof settings.dataDir !== 'string' || !path.isAbsolute(settings.dataDir)) throw new Error('The legacy installation settings do not match this installation');
  return settings;
}
async function renameAbsent(source, destination) {
  if (await exists(destination)) throw new Error('A migration destination already exists');
  await renameWithRetry(source, destination);
  await syncDirectory(path.dirname(destination));
}
async function journalAt(installDirectory) {
  const dummy = await roots(installDirectory, '0'.repeat(32));
  let value;
  try { value = await safeFile(dummy.journal); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (value?.format !== 1 || !/^[a-f0-9]{32}$/u.test(value.id ?? '') || !phases.includes(value.phase) || typeof value.installDir !== 'string' || !same(path.resolve(value.installDir), dummy.root) || typeof value.dataDir !== 'string' || !path.isAbsolute(value.dataDir)) throw new Error('The migration record is invalid');
  return { value, paths: await roots(dummy.root, value.id) };
}
async function removeJournal(file) {
  await safeFile(file);
  await fs.rm(file);
  await syncDirectory(path.dirname(file));
}
async function recoverLocked(installDirectory) {
  const journal = await journalAt(installDirectory);
  if (!journal) return null;
  const { value, paths } = journal;
  const [rootExists, oldExists, stageExists] = await Promise.all([exists(paths.root), exists(paths.previous), exists(paths.stage)]);
  if (value.phase === 'staging' && rootExists && !oldExists) {
    await legacySettings(paths.root, paths.root);
    await assertLegacyProcessesStopped([paths.stage, `${paths.stage}-data`, `${paths.stage}-scratch`]);
    await removeJournal(paths.journal);
    return { outcome: 'restored', retainedStage: stageExists ? paths.stage : null, dataBackup: null };
  }
  if (oldExists) await legacySettings(paths.previous, paths.root);
  if (oldExists && rootExists && !await markerMatches(paths.root, value.id)) {
    if (value.phase !== 'committed') throw new Error('Migration recovery needs manual attention; no files were removed');
    await directory(paths.root);
    const state = await readReleaseState(paths.root), settings = await safeFile(path.join(paths.root, 'local-settings.json'));
    if (state.current !== value.candidate || !same(path.resolve(settings.installDir ?? ''), paths.root) || settings.migration?.id !== value.id || settings.migration?.dataBackup !== value.dataBackup) throw new Error('Migration recovery needs manual attention; no files were removed');
    await removeJournal(paths.journal);
    return { outcome: 'completed', previousInstallation: paths.previous, dataBackup: value.dataBackup };
  }
  if (oldExists && rootExists) {
    if (stageExists) throw new Error('Migration recovery needs manual attention; no files were removed');
    await assertLegacyProcessesStopped([paths.root, paths.previous, paths.stage, value.dataDir]);
    await renameAbsent(paths.root, paths.stage);
    await renameAbsent(paths.previous, paths.root);
  } else if (oldExists) {
    // Restoring the original name is safe even if the old runtime was caught
    // racing the quarantine: no candidate has been made available there.
    await renameAbsent(paths.previous, paths.root);
  } else if (rootExists && stageExists && !await markerMatches(paths.root, value.id)) {
    await legacySettings(paths.root, paths.root);
  } else throw new Error('Migration recovery needs manual attention; no files were removed');
  await removeJournal(paths.journal);
  return { outcome: 'restored', retainedStage: await exists(paths.stage) ? paths.stage : null, dataBackup: value.dataBackup || null };
}
/** Recover only the recorded installation, leaving every backup and staged
 * directory intact. A committed migration is never silently rolled back. */
export async function recoverLegacySwap(installDirectory) {
  return withLegacyMigrationLease(installDirectory, lease => recoverLegacySwapUnderLease(lease, installDirectory));
}

export async function withLegacyMigrationLease(installDirectory, operation) {
  const paths = await roots(installDirectory, '0'.repeat(32));
  return withReleaseLease(paths.parent, async () => {
    const lease = { [leaseKey]: true, root: paths.root, parent: paths.parent };
    try { return await operation(lease); }
    finally { lease[leaseKey] = false; }
  }, 'migration');
}
function requireLease(lease, paths) {
  if (!lease?.[leaseKey] || !same(lease.root, paths.root) || !same(lease.parent, paths.parent)) throw new Error('The migration lease is invalid');
}
export async function recoverLegacySwapUnderLease(lease, installDirectory) {
  const paths = await roots(installDirectory, '0'.repeat(32));
  requireLease(lease, paths);
  return recoverLocked(paths.root);
}
export async function beginLegacyPreparationUnderLease(lease, { installDirectory, dataDirectory, id }) {
  const paths = await roots(installDirectory, id);
  requireLease(lease, paths);
  if (await journalAt(paths.root)) throw new Error('An earlier migration needs recovery before trying again');
  const prior = await legacySettings(paths.root, paths.root), data = await fs.realpath(dataDirectory);
  if (!same(await fs.realpath(prior.dataDir), data)) throw new Error('The legacy data location changed');
  await assertLegacyProcessesStopped([paths.root, data]);
  await atomicFile(paths.journal, { format: 1, id, phase: 'staging', installDir: paths.root, dataDir: data, candidate: null, dataBackup: null }, true);
}

/** The isolated child runs while its parent holds the migration lease. It may
 * only prepare the exact disposable paths recorded by that parent. */
export async function assertRecordedMigrationStage({ installDirectory, stageDirectory, dataDirectory, scratchDirectory, id }) {
  const paths = await roots(installDirectory, id), record = await journalAt(paths.root);
  if (!record || record.value.id !== id || record.value.phase !== 'staging' ||
      !same(path.resolve(stageDirectory), paths.stage) || !same(path.resolve(dataDirectory), `${paths.stage}-data`) ||
      !same(path.resolve(scratchDirectory), `${paths.stage}-scratch`)) throw new Error('The migration preparation record is invalid');
}

/** Commit an already staged, gated candidate. The caller must have informed the
 * user to stop DI on every computer that can write this data directory. */
export async function commitLegacySwap({ installDirectory, stageDirectory, id }, { progress = async () => {}, afterPhase = async () => {} } = {}) {
  return withLegacyMigrationLease(installDirectory, lease => commitLegacySwapUnderLease(lease, { installDirectory, stageDirectory, id }, { progress, afterPhase }));
}
export async function commitLegacySwapUnderLease(lease, { installDirectory, stageDirectory, id }, { progress = async () => {}, afterPhase = async () => {} } = {}) {
    const paths = await roots(installDirectory, id);
    requireLease(lease, paths);
    if (!same(path.resolve(stageDirectory), paths.stage)) throw new Error('The staged migration path is invalid');
    const existing = await journalAt(paths.root);
    if (existing && (existing.value.phase !== 'staging' || existing.value.id !== id)) throw new Error('An earlier migration needs recovery before trying again');
    const prior = await legacySettings(paths.root, paths.root);
    if (await exists(path.join(paths.root, 'release-state.json'))) throw new Error('This installation already uses versioned releases');
    await directory(paths.stage);
    if (!await markerMatches(paths.stage, id) || await exists(paths.previous)) throw new Error('The staged migration record is invalid');
    const data = await fs.realpath(prior.dataDir), original = await fs.realpath(paths.root);
    const inside = (parent, child) => { const rel = path.relative(normalize(parent), normalize(child)); return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
    if (!same(original, paths.root) || inside(original, data) || inside(data, original)) throw new Error('The installation and data directories must be separate for migration');
    for (const key of ['repoPath', 'scratchDir', 'desktopDir']) {
      const value = prior[key];
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('The legacy installation settings contain an invalid location');
      let location;
      try { location = await fs.realpath(value); }
      catch (error) { if (error.code !== 'ENOENT') throw error; location = path.resolve(value); }
      if (inside(original, location) || inside(location, original)) throw new Error('Project, scratch, and shortcut locations must be separate from the installation for migration');
    }
    const state = await readReleaseState(paths.stage), engine = await releaseDirectory(paths.stage, state.current);
    await assertLegacyProcessesStopped([paths.root, data]);
    await probeStagedRelease(paths.stage, state.current);
    if (existing && !same(existing.value.dataDir, data)) throw new Error('The legacy data location changed');
    const journal = { format: 1, id, phase: 'prepared', installDir: paths.root, dataDir: data, candidate: state.current, dataBackup: null };
    await atomicFile(paths.journal, journal, !existing);
    try {
      await afterPhase('prepared');
      await renameAbsent(paths.root, paths.previous);
      await afterPhase('old-renamed');
      journal.phase = 'quarantined'; await atomicFile(paths.journal, journal);
      await assertLegacyProcessesStopped([paths.root, paths.previous, data]);
      await progress({ phase: 'backup' });
      const backup = await createMigrationBackup(data, item => progress({ phase: 'backup', ...item }));
      journal.dataBackup = backup; journal.phase = 'backup-ready'; await atomicFile(paths.journal, journal);
      await afterPhase('backup-ready');
      await progress({ phase: 'validation' });
      await validateLegacyDataSnapshot(backup, engine);
      await verifyMigrationBackup(data, backup);
      await assertLegacyProcessesStopped([paths.root, paths.previous, data]);
      const current = await safeFile(path.join(paths.stage, 'local-settings.json'));
      const settings = { ...current, ...prior, installDir: paths.root, dataDir: prior.dataDir,
        migration: { id, previousInstallation: paths.previous, dataBackup: backup } };
      await atomicFile(path.join(paths.stage, 'local-settings.json'), settings);
      await renameAbsent(paths.stage, paths.root);
      await afterPhase('candidate-renamed');
      journal.phase = 'installed'; await atomicFile(paths.journal, journal);
      await assertLegacyProcessesStopped([paths.root, paths.previous, data]);
      journal.phase = 'committed'; await atomicFile(paths.journal, journal);
      await afterPhase('journal-committed');
      if (!await markerMatches(paths.root, id)) throw new Error('The staged migration record changed');
      await fs.rm(path.join(paths.root, marker)); await syncDirectory(paths.root);
      await afterPhase('marker-cleared');
      await removeJournal(paths.journal);
      return { installDir: paths.root, previousInstallation: paths.previous, dataBackup: backup };
    } catch (error) {
      let recovered;
      try { recovered = await recoverLocked(paths.root); }
      catch { throw new Error('Migration was interrupted. Run the installer again to recover; no previous installation was deleted.', { cause: error }); }
      if (recovered?.outcome === 'completed') return { installDir: paths.root, previousInstallation: recovered.previousInstallation, dataBackup: recovered.dataBackup };
      throw error;
    }
}
