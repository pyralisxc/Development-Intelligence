import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { stageReleaseDirectory, initializeReleaseState, readReleaseState, activateStagedRelease, rollbackRelease, withReleaseLease } from './local-release-state.mjs';
import { verifyReleaseEnvelope, verifyReleasePackage } from './local-release-verification.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'di-release-check-'));
try {
  const app = path.join(root, 'app');
  await mkdir(app);
  async function packageDirectory(name, char) {
    const source = path.join(root, name);
    for (const dir of ['dist/src', 'scripts', 'node_modules']) await mkdir(path.join(source, dir), { recursive: true });
    const release = { sourceRevision: char.repeat(40), track: 'main', version: '2.9.0', platform: process.platform, architecture: process.arch, data: { readMin: 1, readMax: 1, write: 1 } };
    await writeFile(path.join(source, 'release.json'), JSON.stringify(release));
    for (const file of ['package.json', 'dist/src/graphCli.js', 'scripts/local-home.mjs']) await writeFile(path.join(source, file), '');
    await writeFile(path.join(source, 'scripts/local-launcher.mjs'), `import { spawn } from 'node:child_process';
if (process.argv[2] === 'hold') { console.log('ready'); setInterval(() => {}, 1000) }
else if (process.argv[2] === 'detach') {
  const child = spawn(process.execPath, ['-e', "console.log('ready');setInterval(()=>{},1000)"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  child.stdout.once('data', () => { console.log(child.pid); child.stdout.destroy(); child.unref() });
} else console.log(JSON.stringify(process.argv.slice(2)))`);
    return [await stageReleaseDirectory(app, source, release), release];
  }
  const [prior, priorRelease] = await packageDirectory('prior', 'a');
  const [candidate, release] = await packageDirectory('candidate', 'b');
  priorRelease.sequence = 1;
  release.sequence = 2;
  await initializeReleaseState(app, prior, priorRelease, 1);
  await assert.rejects(initializeReleaseState(app, prior, priorRelease, 1), /already has a release record/);
  await withReleaseLease(app, async () => assert.rejects(withReleaseLease(app, async () => {}), /lease is in use/));
  await activateStagedRelease(app, candidate, release);
  assert.equal((await readReleaseState(app)).current, candidate);
  for (const file of ['local-bootstrap.mjs', 'local-process-guard.mjs', 'local-release-state.mjs']) await copyFile(path.join('scripts', file), path.join(app, file));
  const invoked = spawnSync(process.execPath, [path.join(app, 'local-bootstrap.mjs'), 'command', 'history'], { encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.deepEqual(JSON.parse(invoked.stdout), ['history']);
  const active = spawn(process.execPath, [path.join(app, 'local-bootstrap.mjs'), 'command', 'hold'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    await new Promise((resolve, reject) => { active.stdout.once('data', resolve); active.once('error', reject); active.once('exit', () => reject(new Error('The test engine exited early'))); });
    await assert.rejects(rollbackRelease(app), /Close the local Workbench/);
  } finally {
    active.kill();
    await new Promise(resolve => active.once('exit', resolve));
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
  const bytes = Buffer.from('release bytes'), file = path.join(root, 'archive');
  await writeFile(file, bytes);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const payload = Buffer.from(JSON.stringify({ ...release, format: 1, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, sequence: 2, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }));
  const envelope = { payload: payload.toString('base64url'), signature: sign(null, payload, privateKey).toString('base64url') };
  const key = publicKey.export({ type: 'spki', format: 'pem' });
  const target = { track: 'main', platform: process.platform, architecture: process.arch, minimumSequence: 2 };
  const verified = verifyReleaseEnvelope(envelope, key, target);
  await verifyReleasePackage(file, verified);
  assert.throws(() => verifyReleaseEnvelope(envelope, key, { ...target, track: 'preview' }));
  assert.throws(() => verifyReleaseEnvelope(envelope, key, { ...target, minimumSequence: 3 }));
  await writeFile(file, 'tampered');
  await assert.rejects(verifyReleasePackage(file, verified));
  console.log('Release signature, staging, activation, bootstrap and rollback checks passed.');
} finally { await rm(root, { recursive: true, force: true }); }
