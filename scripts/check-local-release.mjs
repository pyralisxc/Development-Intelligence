import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify, createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, cp, symlink, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { create as createTar } from 'tar';
import yazl from 'yazl';
import os from 'node:os';
import path from 'node:path';
import { stageReleaseDirectory, initializeReleaseState, readReleaseState, activateStagedRelease, rollbackRelease, withReleaseLease, compatibleRelease } from './local-release-state.mjs';
import { verifyReleaseEnvelope, verifyReleasePackage } from './local-release-verification.mjs';
import { latestLocalRelease } from '../dist/src/accounts/releases.js';
import { publishLocalRelease, createLocalReleaseEnvelope } from './publish-local-release.mjs';
import { downloadRelease, extractRelease } from './local-release-download.mjs';
import { prepareLocalRelease } from './local-release-prepare.mjs';
import { applyPendingLocalRelease } from './local-release-apply.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'di-release-check-'));
try {
  const app = path.join(root, 'app');
  await mkdir(app);
  async function packageDirectory(name, char, track = 'main') {
    const source = path.join(root, name);
    for (const dir of ['dist/src/accounts', 'dist/launcher', 'scripts', 'node_modules', 'runtime']) await mkdir(path.join(source, dir), { recursive: true });
    await copyFile(process.execPath, path.join(source, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'));
    const release = { sourceRevision: char.repeat(40), track, sequence: char === 'b' ? 2 : 1, minimumLauncher: 1, launcherVersion: 1, minimumBootstrap: 1, engineAPI: 1, launcherEngineMin: 1, launcherEngineMax: 1, version: '2.9.0', platform: process.platform, architecture: process.arch, data: { readMin: 1, readMax: 1, write: 1 } };
    await writeFile(path.join(source, 'release.json'), JSON.stringify(release));
    await writeFile(path.join(source, 'package.json'), '{"type":"module"}');
    for (const file of ['dist/src/graphCli.js', 'scripts/local-home.mjs']) await writeFile(path.join(source, file), '');
    await writeFile(path.join(source, 'dist/src/http.js'), `import { createServer } from 'node:http'; export function createDevelopmentIntelligenceServer() { return createServer((_req, res) => res.end('ok')) }`);
    await writeFile(path.join(source, 'dist/launcher/release-auth.mjs'), `export async function checkPreviewReleaseAccess() { if (!globalThis.testPreviewAllowed) throw Error('Preview access removed'); return 'https://preview.test' }`);
    await writeFile(path.join(source, 'scripts/local-launcher.mjs'), `import { spawn } from 'node:child_process';
if (process.argv[2] === 'hold') { console.log('ready ' + process.pid); setInterval(() => {}, 1000) }
else if (process.argv[2] === 'detach') {
  const child = spawn(process.execPath, ['-e', "console.log('ready');setInterval(()=>{},1000)"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  child.stdout.once('data', () => { console.log(child.pid); child.stdout.destroy(); child.unref() });
} else console.log(JSON.stringify(process.argv.slice(2)))`);
    return [await stageReleaseDirectory(app, source, release), release];
  }
  const [prior, priorRelease] = await packageDirectory('prior', 'a');
  const [candidate, release] = await packageDirectory('candidate', 'b');
  await initializeReleaseState(app, prior, priorRelease, 1);
  await assert.rejects(initializeReleaseState(app, prior, priorRelease, 1), /already has a release record/);
  await withReleaseLease(app, async () => assert.rejects(withReleaseLease(app, async () => {}), /lease is in use/));
  const candidateManifest = path.join(app, 'versions', candidate, 'release.json');
  const incompatibleLauncher = { ...release, engineAPI: 2, launcherEngineMin: 2, launcherEngineMax: 2 };
  await writeFile(candidateManifest, JSON.stringify(incompatibleLauncher));
  await assert.rejects(activateStagedRelease(app, candidate, incompatibleLauncher), /cannot preserve a compatible rollback/);
  assert.equal((await readReleaseState(app)).current, prior);
  await writeFile(candidateManifest, JSON.stringify(release));
  await activateStagedRelease(app, candidate, release);
  assert.equal((await readReleaseState(app)).current, candidate);
  for (const file of ['local-bootstrap.mjs', 'local-process-guard.mjs', 'local-release-state.mjs']) await copyFile(path.join('scripts', file), path.join(app, file));
  const invoked = spawnSync(process.execPath, [path.join(app, 'local-bootstrap.mjs'), 'command', 'history'], { encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.deepEqual(JSON.parse(invoked.stdout), ['history']);
  const active = spawn(process.execPath, [path.join(app, 'local-bootstrap.mjs'), 'command', 'hold'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let enginePid;
  try {
    const message = await new Promise((resolve, reject) => { active.stdout.once('data', chunk => resolve(String(chunk))); active.once('error', reject); active.once('exit', () => reject(new Error('The test engine exited early'))); });
    enginePid = Number(message.trim().split(' ')[1]);
    await assert.rejects(rollbackRelease(app), /Close the local Workbench/);
  } finally {
    if (enginePid) try { process.kill(enginePid); } catch {}
    active.kill();
    await new Promise(resolve => active.once('exit', resolve));
  }
  if (enginePid) for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(enginePid, 0); await new Promise(resolve => setTimeout(resolve, 100)); }
    catch (error) { if (error.code === 'ESRCH') break; throw error; }
  }
  const detached = spawnSync(process.execPath, [path.join(app, 'local-bootstrap.mjs'), 'command', 'detach'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(detached.status, 0, detached.stderr);
  const detachedPid = Number(detached.stdout.trim());
  assert.ok(Number.isSafeInteger(detachedPid) && detachedPid > 0);
  try { await assert.rejects(rollbackRelease(app), /Close the local Workbench/); }
  finally { try { process.kill(detachedPid); } catch {} }
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(detachedPid, 0); await new Promise(resolve => setTimeout(resolve, 100)); }
    catch (error) { if (error.code === 'ESRCH') break; throw error; }
  }
  await rollbackRelease(app);
  assert.equal((await readReleaseState(app)).current, prior);
  assert.equal((await readReleaseState(app)).launcher, candidate);
  await assert.rejects(activateStagedRelease(app, candidate, { ...release, sequence: 1 }), /older than the highest/);
  assert.equal(compatibleRelease({ data: { readMin: 1, readMax: 2, write: 2 } }, 1, priorRelease), false);
  const bytes = Buffer.from('release bytes'), file = path.join(root, 'archive');
  await writeFile(file, bytes);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const fixtureSigner = async bytes => ({ fixtureSignature: sign(null, bytes, privateKey).toString('base64url') });
  const fixtureSignatureVerifier = async (bundle, bytes) => { if (!verify(null, bytes, publicKey, Buffer.from(bundle.fixtureSignature || '', 'base64url'))) throw new Error('Invalid fixture signature'); };
  const fixtureVerifier = (item, target, now = Date.now(), allowExpired = false) => verifyReleaseEnvelope(item, target, now, allowExpired, fixtureSignatureVerifier);
  const payload = Buffer.from(JSON.stringify({ ...release, format: 1, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, sequence: 2, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }));
  const envelope = { payload: payload.toString('base64url'), bundle: await fixtureSigner(payload) };
  const target = { track: 'main', platform: process.platform, architecture: process.arch, minimumSequence: 2, bootstrapVersion: 1 };
  const verified = await fixtureVerifier(envelope, target);
  await verifyReleasePackage(file, verified);
  await assert.rejects(fixtureVerifier(envelope, { ...target, track: 'preview' }));
  await assert.rejects(fixtureVerifier(envelope, { ...target, minimumSequence: 3 }));
  const incompatiblePayload = Buffer.from(JSON.stringify({ ...JSON.parse(payload.toString('utf8')), minimumBootstrap: 2 }));
  await assert.rejects(fixtureVerifier({ payload: incompatiblePayload.toString('base64url'), bundle: await fixtureSigner(incompatiblePayload) }, target));
  await assert.rejects(fixtureVerifier({ ...envelope, bundle: { fixtureSignature: '' } }, target));
  await writeFile(file, Buffer.alloc(bytes.length, 0));
  await assert.rejects(verifyReleasePackage(file, verified));
  process.env.DEVINT_RELEASE_BLOB_TOKEN = 'test-only';
  let issued, readOptions;
  const storage = {
    get: async (_path, options) => { readOptions = options; return { statusCode: 200, stream: new Response(JSON.stringify(envelope)).body }; },
    issueSignedToken: async options => { issued = options; return {}; },
    presignUrl: async (_token, options) => ({ presignedUrl: `https://blob.example/${options.pathname}` }),
  };
  const served = await latestLocalRelease('main', process.platform, process.arch, storage);
  assert.deepEqual(served.envelope, envelope);
  assert.deepEqual(issued.operations, ['get']);
  assert.match(issued.pathname, new RegExp(`^releases/main/${process.platform}/${process.arch}/`));
  assert.ok(issued.validUntil - Date.now() <= 120_000);
  assert.equal(readOptions.token, 'test-only');
  const priorStore = process.env.DEVINT_RELEASE_BLOB_STORE_ID, priorGraphStore = process.env.BLOB_STORE_ID, priorGraphToken = process.env.BLOB_READ_WRITE_TOKEN;
  try {
    process.env.DEVINT_RELEASE_BLOB_STORE_ID = 'store_release123';
    process.env.BLOB_STORE_ID = 'store_graph123'; process.env.BLOB_READ_WRITE_TOKEN = 'graph-token';
    await latestLocalRelease('main', process.platform, process.arch, storage, async () => 'release-oidc');
    assert.equal(readOptions.storeId, 'store_release123'); assert.equal(readOptions.oidcToken, 'release-oidc'); assert.equal(readOptions.token, undefined);
    assert.equal(issued.storeId, 'store_release123'); assert.equal(issued.oidcToken, 'release-oidc'); assert.equal(issued.token, undefined);
    readOptions = null;
    await assert.rejects(latestLocalRelease('main', process.platform, process.arch, storage, async () => ''), /identity is unavailable/);
    assert.equal(readOptions, null);
    process.env.DEVINT_RELEASE_BLOB_STORE_ID = 'invalid';
    await assert.rejects(latestLocalRelease('main', process.platform, process.arch, storage, async () => 'release-oidc'), /configuration is invalid/);
  } finally {
    for (const [name, value] of [['DEVINT_RELEASE_BLOB_STORE_ID', priorStore], ['BLOB_STORE_ID', priorGraphStore], ['BLOB_READ_WRITE_TOKEN', priorGraphToken]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
  await assert.rejects(latestLocalRelease('preview', process.platform, process.arch, storage), /does not match/);
  // Exercise conditional publication with out-of-order jobs using an isolated
  // in-memory store. Real provider acceptance remains a separate check.
  const objects = new Map(); let serial = 0;
  const publisherStore = {
    get: async name => { const item = objects.get(name); return item ? { statusCode: 200, blob: { etag: item.etag }, stream: new Response(item.body).body } : null; },
    put: async (name, body, options) => {
      const previous = objects.get(name);
      if (previous && !options.allowOverwrite) throw new Error('already exists');
      if (options.ifMatch && previous?.etag !== options.ifMatch) throw new Error('precondition failed');
      const chunks = [];
      if (typeof body === 'string') chunks.push(Buffer.from(body)); else for await (const chunk of body) chunks.push(chunk);
      objects.set(name, { body: Buffer.concat(chunks), etag: String(++serial) });
    },
  };
  const releaseFile = path.join(root, 'release.json');
  await writeFile(releaseFile, JSON.stringify(release));
  const releaseFiles = new Map([['2', releaseFile]]);
  for (const sequence of ['1', '3', '4']) {
    const file = path.join(root, `release-${sequence}.json`);
    await writeFile(file, JSON.stringify({ ...release, sequence: Number(sequence) })); releaseFiles.set(sequence, file);
  }
  await writeFile(file, bytes);
  const publishEnv = { DEVINT_RELEASE_BLOB_TOKEN: 'test-only',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: release.sourceRevision, GITHUB_RUN_NUMBER: '2' };
  const { envelope: artifactEnvelope, target: artifactTarget } = await createLocalReleaseEnvelope({ archive: file, metadataPath: releaseFile, env: { ...publishEnv, DEVINT_RELEASE_BLOB_TOKEN: '' }, signer: fixtureSigner, verifier: fixtureVerifier });
  const artifactRelease = await fixtureVerifier(artifactEnvelope, artifactTarget);
  await verifyReleasePackage(file, artifactRelease);
  const signedPayloads = [];
  const conflictedSigner = async payloadBytes => { signedPayloads.push(payloadBytes.toString('utf8')); if (signedPayloads.length === 1) throw Object.assign(new Error('transparency conflict'), { code: 'TLOG_CREATE_ENTRY_ERROR', cause: { statusCode: 409 } }); return fixtureSigner(payloadBytes); };
  const retried = await createLocalReleaseEnvelope({ archive: file, metadataPath: releaseFile, env: publishEnv, signer: conflictedSigner, verifier: fixtureVerifier });
  assert.equal(signedPayloads.length, 2); assert.notEqual(signedPayloads[0], signedPayloads[1]);
  await fixtureVerifier(retried.envelope, retried.target);
  let failures = 0;
  await assert.rejects(createLocalReleaseEnvelope({ archive: file, metadataPath: releaseFile, env: publishEnv, signer: async () => { failures++; throw Object.assign(new Error('denied'), { code: 'TLOG_CREATE_ENTRY_ERROR', cause: { statusCode: 403 } }); }, verifier: fixtureVerifier }), /denied/);
  assert.equal(failures, 1);
  failures = 0;
  await assert.rejects(createLocalReleaseEnvelope({ archive: file, metadataPath: releaseFile, env: publishEnv, signer: async () => { failures++; throw Object.assign(new Error('persistent conflict'), { code: 'TLOG_CREATE_ENTRY_ERROR', cause: { statusCode: 409 } }); }, verifier: fixtureVerifier }), /persistent conflict/);
  assert.equal(failures, 3);
  await writeFile(file, Buffer.concat([bytes, Buffer.from('changed')]));
  await assert.rejects(verifyReleasePackage(file, artifactRelease), /size/);
  await writeFile(file, bytes);
  await assert.rejects(createLocalReleaseEnvelope({ archive: file, metadataPath: releaseFile, env: { ...publishEnv, GITHUB_REF: 'refs/heads/preview' }, signer: fixtureSigner, verifier: fixtureVerifier }), /identity/);
  await publishLocalRelease({ archive: file, metadataPath: releaseFile, env: publishEnv, storage: publisherStore, signer: fixtureSigner, verifier: fixtureVerifier });
  await Promise.all(['3', '4'].map(sequence => publishLocalRelease({ archive: file, metadataPath: releaseFiles.get(sequence), env: { ...publishEnv, GITHUB_RUN_NUMBER: sequence }, storage: publisherStore, signer: fixtureSigner, verifier: fixtureVerifier })));
  await publishLocalRelease({ archive: file, metadataPath: releaseFiles.get('1'), env: { ...publishEnv, GITHUB_RUN_NUMBER: '1' }, storage: publisherStore, signer: fixtureSigner, verifier: fixtureVerifier });
  const latestName = `releases/main/${process.platform}/${process.arch}/latest.json`;
  const published = JSON.parse(objects.get(latestName).body.toString('utf8'));
  assert.equal(JSON.parse(Buffer.from(published.payload, 'base64url').toString('utf8')).sequence, 4);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(bytes);
    const fetched = path.join(root, 'fetched');
    await downloadRelease('https://test.private.blob.vercel-storage.com/package', verified, fetched);
    assert.deepEqual(await readFile(fetched), bytes);
    await assert.rejects(downloadRelease('https://other.example/package', verified, path.join(root, 'unsafe-download')), /not trusted/);
    globalThis.fetch = async () => new Response(Buffer.alloc(bytes.length));
    await assert.rejects(downloadRelease('https://test.private.blob.vercel-storage.com/package', verified, path.join(root, 'bad-download')), /integrity/);
  } finally { globalThis.fetch = originalFetch; }
  const bundle = path.join(root, 'Development-Intelligence-Local');
  await mkdir(bundle); await writeFile(path.join(bundle, 'package.json'), '{"name":"fixture"}');
  const tarFile = path.join(root, 'fixture.tar.gz');
  await createTar({ cwd: root, file: tarFile, gzip: true }, ['Development-Intelligence-Local']);
  const tarOut = path.join(root, 'tar-out'); await mkdir(tarOut);
  await extractRelease(tarFile, 'linux', tarOut);
  assert.equal(await readFile(path.join(tarOut, 'Development-Intelligence-Local', 'package.json'), 'utf8'), '{"name":"fixture"}');
  if (process.platform === 'linux') {
    await symlink('/tmp/not-a-release-file', path.join(bundle, 'unsafe-link'));
    const unsafeTar = path.join(root, 'unsafe.tar.gz');
    await createTar({ cwd: root, file: unsafeTar, gzip: true }, ['Development-Intelligence-Local']);
    const unsafeTarOut = path.join(root, 'unsafe-tar-out'); await mkdir(unsafeTarOut);
    await assert.rejects(extractRelease(unsafeTar, 'linux', unsafeTarOut));
  }
  const zipFile = path.join(root, 'fixture.zip'), zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from('{"name":"fixture"}'), 'Development-Intelligence-Local/package.json');
  zip.end(); await pipeline(zip.outputStream, createWriteStream(zipFile));
  const zipOut = path.join(root, 'zip-out'); await mkdir(zipOut);
  await extractRelease(zipFile, 'win32', zipOut);
  assert.equal(await readFile(path.join(zipOut, 'Development-Intelligence-Local', 'package.json'), 'utf8'), '{"name":"fixture"}');
  const unsafeZip = path.join(root, 'unsafe.zip'), fixture = new yazl.ZipFile();
  const goodName = 'Development-Intelligence-Local/xx/evil', badName = 'Development-Intelligence-Local/../evil';
  fixture.addBuffer(Buffer.from('no'), goodName); fixture.end(); await pipeline(fixture.outputStream, createWriteStream(unsafeZip));
  const unsafeBytes = await readFile(unsafeZip), needle = Buffer.from(goodName), replacement = Buffer.from(badName);
  let found = 0, at = 0;
  while ((at = unsafeBytes.indexOf(needle, at)) !== -1) { replacement.copy(unsafeBytes, at); at += needle.length; found++; }
  assert.ok(found >= 2); await writeFile(unsafeZip, unsafeBytes);
  const unsafeOut = path.join(root, 'unsafe-out'); await mkdir(unsafeOut);
  await assert.rejects(extractRelease(unsafeZip, 'win32', unsafeOut));
  await assert.rejects(readFile(path.join(root, 'evil')));
  const fullRoot = path.join(root, 'full'), fullBundle = path.join(fullRoot, 'Development-Intelligence-Local');
  await mkdir(fullRoot); await cp(path.join(root, 'candidate'), fullBundle, { recursive: true });
  await writeFile(path.join(fullBundle, 'release.json'), JSON.stringify({ ...release, sequence: 5 }));
  const fullArchive = path.join(root, 'full-package');
  if (process.platform === 'win32') {
    const fullZip = new yazl.ZipFile();
    fullZip.addEmptyDirectory('Development-Intelligence-Local/node_modules/');
    for (const name of ['release.json', 'package.json', 'dist/src/graphCli.js', 'dist/src/http.js', 'dist/launcher/release-auth.mjs', 'scripts/local-home.mjs', 'scripts/local-launcher.mjs', 'runtime/node.exe']) {
      fullZip.addFile(path.join(fullBundle, name), `Development-Intelligence-Local/${name}`);
    }
    fullZip.end(); await pipeline(fullZip.outputStream, createWriteStream(fullArchive));
  } else await createTar({ cwd: fullRoot, file: fullArchive, gzip: true }, ['Development-Intelligence-Local']);
  const fullBytes = await readFile(fullArchive), fullPayload = Buffer.from(JSON.stringify({ ...release, format: 1, sequence: 5,
    sha256: createHash('sha256').update(fullBytes).digest('hex'), size: fullBytes.length, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }));
  const fullEnvelope = { payload: fullPayload.toString('base64url'), bundle: await fixtureSigner(fullPayload) };
  await writeFile(path.join(app, 'release-trust.json'), JSON.stringify({ format: 2, mainOrigin: 'https://main.test', previewOrigin: 'https://preview.test' }));
  try {
    globalThis.fetch = async input => new URL(input).hostname === 'main.test'
      ? Response.json({ envelope: fullEnvelope, downloadUrl: 'https://test.private.blob.vercel-storage.com/package' }) : new Response(fullBytes);
    const prepared = await prepareLocalRelease(app, 'main', undefined, fixtureVerifier);
    assert.equal(prepared.sourceRevision, release.sourceRevision);
    assert.equal((await readReleaseState(app)).current, prior);
    assert.equal(JSON.parse(await readFile(path.join(app, 'pending-release.json'), 'utf8')).envelope.payload, fullEnvelope.payload);
    await writeFile(path.join(app, 'release-settings.json'), JSON.stringify({ track: 'preview' }));
    await assert.rejects(applyPendingLocalRelease(app, fixtureVerifier), /Select the prepared release track/);
    await writeFile(path.join(app, 'release-settings.json'), JSON.stringify({ track: 'main' }));
    const applied = await applyPendingLocalRelease(app, fixtureVerifier);
    assert.equal(applied.sourceRevision, release.sourceRevision);
    assert.notEqual((await readReleaseState(app)).current, prior);
    assert.equal((await prepareLocalRelease(app, 'main', undefined, fixtureVerifier)).upToDate, true);
    const activatedState = await readReleaseState(app);
    await rollbackRelease(app);
    const rolledBackState = await readReleaseState(app);
    assert.equal(rolledBackState.current, prior);
    assert.equal(rolledBackState.launcher, activatedState.launcher);
    const launcherManifestPath = path.join(app, 'versions', rolledBackState.launcher, 'release.json');
    const launcherManifest = JSON.parse(await readFile(launcherManifestPath, 'utf8'));
    await writeFile(launcherManifestPath, JSON.stringify({ ...launcherManifest, launcherEngineMin: 2, launcherEngineMax: 2 }));
    await assert.rejects(rollbackRelease(app), /incompatible launcher/);
    await writeFile(launcherManifestPath, JSON.stringify(launcherManifest));
    const [previewId, previewRelease] = await packageDirectory('preview-package', 'c', 'preview');
    const previewPayload = Buffer.from(JSON.stringify({ ...previewRelease, format: 1, sequence: 1, sha256: 'd'.repeat(64), size: 1, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }));
    const previewEnvelope = { payload: previewPayload.toString('base64url'), bundle: await fixtureSigner(previewPayload) };
    await writeFile(path.join(app, 'release-trust.json'), JSON.stringify({ format: 2, mainOrigin: 'https://main.test', previewOrigin: 'https://preview.test' }));
    await writeFile(path.join(app, 'local-settings.json'), JSON.stringify({ dataDir: root }));
    await writeFile(path.join(app, 'release-settings.json'), JSON.stringify({ track: 'preview' }));
    await writeFile(path.join(app, 'pending-release.json'), JSON.stringify({ format: 1, id: previewId, envelope: previewEnvelope }));
    globalThis.testPreviewAllowed = false;
    await assert.rejects(applyPendingLocalRelease(app, fixtureVerifier), /Preview access removed/);
    assert.equal((await readReleaseState(app)).current, prior);
    globalThis.testPreviewAllowed = true;
    const previewHttp = path.join(app, 'versions', previewId, 'dist', 'src', 'http.js');
    await writeFile(previewHttp, 'throw Error("unhealthy candidate")');
    await assert.rejects(applyPendingLocalRelease(app, fixtureVerifier), /candidate could not start/);
    assert.equal((await readReleaseState(app)).current, prior);
    await copyFile(path.join(app, 'versions', prior, 'dist', 'src', 'http.js'), previewHttp);
    await applyPendingLocalRelease(app, fixtureVerifier);
    assert.equal((await readReleaseState(app)).current, previewId);
    await rollbackRelease(app);
  } finally { globalThis.fetch = originalFetch; }
  console.log('Release signature, staging, activation, bootstrap and rollback checks passed.');
} finally { await rm(root, { recursive: true, force: true }); }
