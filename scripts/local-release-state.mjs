import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

// The launcher and all engines share this small activation record. Engine
// directories are immutable; changing the record never modifies user data.
const versionName = /^[a-f0-9]{40}-[a-f0-9]{16}$/u;
const stateName = 'release-state.json';
export const BOOTSTRAP_API_VERSION = 1;
export function migrationPathKey(root) {
  if (!path.isAbsolute(root)) throw new Error('The migration path is invalid');
  const resolved = path.resolve(root);
  return createHash('sha256').update(process.platform === 'win32' ? resolved.toLowerCase() : resolved).digest('hex').slice(0, 20);
}

function statePath(root) { return path.join(root, stateName); }
async function versionStore(root) {
  const base = await fs.realpath(root), expected = path.join(base, 'versions'), actual = await fs.realpath(expected);
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(actual) !== normalize(expected)) throw new Error('The version store must be inside the installation');
  return actual;
}
export async function renameWithRetry(source, destination) {
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(source, destination); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 29) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}
function checkState(state) {
  if (!state || state.format !== 1 || !versionName.test(state.current) || !versionName.test(state.launcher) ||
      (state.previous !== null && !versionName.test(state.previous)) ||
      state.current === state.previous ||
      !Number.isSafeInteger(state.dataFormat) || state.dataFormat < 1 ||
      !state.highest || !['main', 'preview'].every(track => Number.isSafeInteger(state.highest[track]) && state.highest[track] >= 0)) {
    throw new Error('The installed release record is invalid');
  }
  return state;
}

export async function readReleaseState(root) {
  const raw = await fs.readFile(statePath(root), 'utf8');
  return checkState(JSON.parse(raw));
}

/** The OS releases this installation's update lease even if its holder crashes. */
export async function withReleaseLease(root, operation, kind = 'activation') {
  const resolved = await fs.realpath(root);
  if (!['activation', 'preparation', 'task', 'authentication', 'migration'].includes(kind)) throw new Error('Invalid release operation');
  const digest = createHash('sha256').update(`${kind}:${process.platform === 'win32' ? resolved.toLowerCase() : resolved}`).digest('hex');
  // Local sockets are released on exit and cannot collide with network ports.
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\di-release-${digest}` : `\0di-release-${digest}`;
  const server = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE' ? new Error('Another release operation is active or its local lease is in use') : error));
    server.listen({ path: address, exclusive: true }, resolve);
  });
  try { return await operation(); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

/** Call only while holding the release lease; active engine processes register under it. */
export async function assertNoRunningEngines(root) {
  const dir = path.join(root, 'running');
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{32}\.json$/u.test(entry.name)) throw new Error('The local process registry needs attention');
    const file = path.join(dir, entry.name);
    let item;
    try { item = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw new Error('The local process registry needs attention'); }
    if (!Number.isSafeInteger(item?.pid) || item.pid < 1) throw new Error('The local process registry needs attention');
    try { process.kill(item.pid, 0); throw new Error('Close the local Workbench and pause connected computers before changing the installed release'); }
    catch (error) {
      if (error.code === 'ESRCH') { await fs.rm(file, { force: true }); continue; }
      throw error;
    }
  }
}

/** Stage an already verified release outside the active engine directory. */
export async function stageReleaseDirectory(root, source, release) {
  const base = await fs.realpath(root), input = await fs.realpath(source);
  const relative = path.relative(base, input), reverse = path.relative(input, base);
  const inside = value => !value || (!value.startsWith('..' + path.sep) && value !== '..' && !path.isAbsolute(value));
  if (inside(relative) || inside(reverse)) {
    throw new Error('A release must be staged from outside the installation');
  }
  if (!/^[a-f0-9]{40}$/u.test(release?.sourceRevision ?? '')) throw new Error('Invalid release revision');
  const manifest = JSON.parse((await fs.readFile(path.join(input, 'release.json'), 'utf8')).replace(/^\uFEFF/u, ''));
  for (const field of ['sourceRevision', 'version', 'track', 'sequence', 'platform', 'architecture', 'minimumLauncher', 'launcherVersion', 'minimumBootstrap', 'engineAPI', 'launcherEngineMin', 'launcherEngineMax']) {
    if (manifest[field] !== release[field]) throw new Error(`Package ${field} does not match signed metadata`);
  }
  for (const field of ['readMin', 'readMax', 'write']) {
    if (!Number.isSafeInteger(release.data?.[field]) || release.data[field] < 1 || manifest.data?.[field] !== release.data[field]) {
      throw new Error('Package data compatibility does not match signed metadata');
    }
  }
  for (const file of ['package.json', 'dist/src/graphCli.js', 'dist/src/http.js', 'dist/launcher/release-auth.mjs', 'scripts/local-home.mjs', 'scripts/local-launcher.mjs', 'node_modules', release.platform === 'win32' ? 'runtime/node.exe' : 'runtime/node']) {
    await fs.access(path.join(input, file));
  }
  const checkLinks = async directory => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = await fs.realpath(target), fromPackage = path.relative(input, resolved);
        if (!fromPackage || fromPackage === '..' || fromPackage.startsWith(`..${path.sep}`) || path.isAbsolute(fromPackage)) throw new Error('Release package contains a link outside its bundle');
      } else if (entry.isDirectory()) await checkLinks(target);
      else if (!entry.isFile()) throw new Error('Release package contains an unsupported filesystem entry');
    }
  };
  await checkLinks(input);
  const versions = path.join(base, 'versions');
  await fs.mkdir(versions, { recursive: true });
  await versionStore(base);
  const id = `${release.sourceRevision}-${randomBytes(8).toString('hex')}`;
  const staging = path.join(versions, `.${id}.staging`), final = path.join(versions, id);
  let ownsStaging = false;
  try {
    await fs.mkdir(staging);
    ownsStaging = true;
    for (const entry of await fs.readdir(input)) {
      await fs.cp(path.join(input, entry), path.join(staging, entry), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    }
    for (const name of ['local-home.mjs', 'local-launcher.mjs']) {
      await fs.copyFile(path.join(staging, 'scripts', name), path.join(staging, name));
    }
    await renameWithRetry(staging, final);
  } finally { if (ownsStaging) await fs.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  return id;
}

/** A candidate may write only a format that the retained rollback engine reads. */
export function compatibleRelease(candidate, currentFormat, rollback) {
  const range = candidate?.data;
  const retained = rollback?.data;
  const valid = value => Number.isSafeInteger(value) && value > 0;
  if (!valid(currentFormat) || !range || !valid(range.readMin) || !valid(range.readMax) ||
      !valid(range.write) || range.readMin > range.readMax || range.write < range.readMin || range.write > range.readMax) return false;
  if (currentFormat < range.readMin || currentFormat > range.readMax || range.write < currentFormat) return false;
  if (!retained || !valid(retained.readMin) || !valid(retained.readMax) || retained.readMin > retained.readMax) return false;
  return currentFormat >= retained.readMin && currentFormat <= retained.readMax &&
    range.write >= retained.readMin && range.write <= retained.readMax;
}

/** Replace the pointer only after the caller has verified and staged the engine. */
export async function writeReleaseState(root, state) {
  checkState(state);
  const dir = path.resolve(root);
  const tmp = path.join(dir, `.${stateName}.${randomBytes(12).toString('hex')}.tmp`);
  await fs.mkdir(dir, { recursive: true });
  let file;
  try {
    file = await fs.open(tmp, 'wx', 0o600);
    await file.writeFile(`${JSON.stringify(state)}\n`);
    await file.sync();
    await file.close(); file = null;
    await renameWithRetry(tmp, statePath(dir));
  } finally {
    await file?.close();
    await fs.rm(tmp, { force: true });
  }
}

export async function releaseDirectory(root, id) {
  if (!versionName.test(id)) throw new Error('Invalid staged release identity');
  const versions = await versionStore(root);
  const engine = await fs.realpath(path.join(versions, id));
  const relative = path.relative(versions, engine);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('Staged release is outside the version store');
  return engine;
}

export async function versionManifest(root, id) {
  const engine = await releaseDirectory(root, id);
  return JSON.parse((await fs.readFile(path.join(engine, 'release.json'), 'utf8')).replace(/^\uFEFF/u, ''));
}

/** Initialize only a new version store after its first package has been verified. */
export async function initializeReleaseState(root, id, release, dataFormat) {
  return withReleaseLease(root, async () => {
    await assertNoRunningEngines(root);
    try { await fs.access(statePath(root)); throw new Error('This installation already has a release record'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const staged = await versionManifest(root, id);
    for (const field of ['sourceRevision', 'version', 'track', 'sequence', 'platform', 'architecture', 'minimumLauncher', 'launcherVersion', 'minimumBootstrap', 'engineAPI', 'launcherEngineMin', 'launcherEngineMax']) {
      if (staged[field] !== release[field]) throw new Error('Staged release identity changed');
    }
    for (const field of ['readMin', 'readMax', 'write']) {
      if (!Number.isSafeInteger(staged.data?.[field]) || staged.data[field] !== release.data?.[field]) throw new Error('Staged release compatibility changed');
    }
    if (!['main', 'preview'].includes(release.track) || !Number.isSafeInteger(release.sequence) || release.sequence < 1 ||
        !Number.isSafeInteger(release.minimumLauncher) || release.minimumLauncher < 1 || !Number.isSafeInteger(release.launcherVersion) || release.launcherVersion < release.minimumLauncher ||
        !Number.isSafeInteger(release.minimumBootstrap) || release.minimumBootstrap < 1 || release.minimumBootstrap > BOOTSTRAP_API_VERSION ||
        !Number.isSafeInteger(release.engineAPI) || !Number.isSafeInteger(release.launcherEngineMin) || !Number.isSafeInteger(release.launcherEngineMax) ||
        release.launcherEngineMin < 1 || release.engineAPI < release.launcherEngineMin || release.engineAPI > release.launcherEngineMax ||
        !Number.isSafeInteger(dataFormat) || dataFormat < staged.data.readMin || dataFormat > staged.data.readMax ||
        staged.data.write < dataFormat || staged.data.write > staged.data.readMax) throw new Error('This release cannot safely use the installation data');
    const state = { format: 1, current: id, launcher: id, previous: null, dataFormat: staged.data.write, highest: { main: 0, preview: 0, [release.track]: release.sequence } };
    await writeReleaseState(root, state);
    return state;
  });
}

/** Caller must verify the signed metadata and package before staging. */
export async function activateStagedRelease(root, id, release) {
  return withReleaseLease(root, async () => {
    await assertNoRunningEngines(root);
    const state = await readReleaseState(root);
    if (state.current === id) throw new Error('This release is already active');
    if (!['main', 'preview'].includes(release.track) || !Number.isSafeInteger(release.sequence) || release.sequence < state.highest[release.track]) throw new Error('This release is older than the highest verified release for its track');
    if (!Number.isSafeInteger(release.minimumLauncher) || release.minimumLauncher < 1 || !Number.isSafeInteger(release.launcherVersion) || release.launcherVersion < release.minimumLauncher ||
        !Number.isSafeInteger(release.minimumBootstrap) || release.minimumBootstrap < 1 || release.minimumBootstrap > BOOTSTRAP_API_VERSION ||
        !Number.isSafeInteger(release.engineAPI) || !Number.isSafeInteger(release.launcherEngineMin) || !Number.isSafeInteger(release.launcherEngineMax) ||
        release.launcherEngineMin < 1 || release.engineAPI < release.launcherEngineMin || release.engineAPI > release.launcherEngineMax) throw new Error('This release needs a compatible launcher bootstrap');
    const staged = await versionManifest(root, id), current = await versionManifest(root, state.current);
    for (const field of ['sourceRevision', 'version', 'track', 'sequence', 'platform', 'architecture', 'minimumLauncher', 'launcherVersion', 'minimumBootstrap', 'engineAPI', 'launcherEngineMin', 'launcherEngineMax']) {
      if (staged[field] !== release[field]) throw new Error('Staged release identity changed');
    }
    for (const field of ['readMin', 'readMax', 'write']) {
      if (staged.data?.[field] !== release.data?.[field]) throw new Error('Staged release compatibility changed');
    }
    if (!compatibleRelease(staged, state.dataFormat, current) || !Number.isSafeInteger(current.minimumLauncher) || staged.launcherVersion < current.minimumLauncher ||
        !Number.isSafeInteger(current.engineAPI) || current.engineAPI < staged.launcherEngineMin || current.engineAPI > staged.launcherEngineMax) throw new Error('This update cannot preserve a compatible rollback');
    const next = { format: 1, current: id, launcher: id, previous: state.current, dataFormat: staged.data.write, highest: { ...state.highest, [release.track]: release.sequence } };
    await writeReleaseState(root, next);
    return next;
  });
}

export async function rollbackRelease(root) {
  return withReleaseLease(root, async () => {
    await assertNoRunningEngines(root);
    const state = await readReleaseState(root);
    if (!state.previous) throw new Error('No previous release is available');
    const prior = await versionManifest(root, state.previous), launcher = await versionManifest(root, state.launcher), range = prior.data;
    if (!Number.isSafeInteger(prior.minimumLauncher) || !Number.isSafeInteger(launcher.launcherVersion) || launcher.launcherVersion < prior.minimumLauncher ||
        !Number.isSafeInteger(prior.engineAPI) || !Number.isSafeInteger(launcher.launcherEngineMin) || !Number.isSafeInteger(launcher.launcherEngineMax) ||
        prior.engineAPI < launcher.launcherEngineMin || prior.engineAPI > launcher.launcherEngineMax) throw new Error('The previous release needs an incompatible launcher');
    if (!range || !Number.isSafeInteger(range.readMin) || !Number.isSafeInteger(range.readMax) ||
        !Number.isSafeInteger(range.write) || state.dataFormat < range.readMin || state.dataFormat > range.readMax ||
        range.write < state.dataFormat || range.write > range.readMax) throw new Error('The previous release cannot safely read the current data format');
    const next = { format: 1, current: state.previous, launcher: state.launcher, previous: state.current, dataFormat: range.write, highest: state.highest };
    await writeReleaseState(root, next);
    return next;
  });
}
