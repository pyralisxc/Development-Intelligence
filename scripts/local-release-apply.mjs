import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BOOTSTRAP_API_VERSION, readReleaseState, releaseDirectory, activateStagedRelease, withReleaseLease } from './local-release-state.mjs';
import { verifyReleaseEnvelope } from './local-release-verification.mjs';
import { probeStagedRelease } from './local-release-probe.mjs';

/** Apply only the still-signed, staged release after all engine processes stop. */
export async function applyPendingLocalRelease(root, verifier = verifyReleaseEnvelope) {
  return withReleaseLease(root, async () => {
    const base = await fs.realpath(root), pendingPath = path.join(base, 'pending-release.json');
    const pending = JSON.parse(await fs.readFile(pendingPath, 'utf8'));
    if (pending?.format !== 1 || typeof pending.id !== 'string' || typeof pending.envelope?.payload !== 'string') throw new Error('The staged release record is invalid');
    const state = await readReleaseState(base);
    if (pending.id === state.current) { await fs.rm(pendingPath, { force: true }); return { alreadyActive: true }; }
    let track;
    try { track = JSON.parse(Buffer.from(pending.envelope.payload, 'base64url').toString('utf8')).track; }
    catch { throw new Error('The staged release record is invalid'); }
    if (!['main', 'preview'].includes(track)) throw new Error('The staged release track is invalid');
    let selected = 'main';
    try { selected = JSON.parse(await fs.readFile(path.join(base, 'release-settings.json'), 'utf8')).track; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!['main', 'preview'].includes(selected) || selected !== track) throw new Error('Select the prepared release track before applying it');
    const trust = JSON.parse(await fs.readFile(path.join(base, 'release-trust.json'), 'utf8'));
    if (trust?.format !== 2) throw new Error('Release verification is not configured for this installation');
    const release = await verifier(pending.envelope, { track, platform: process.platform, architecture: process.arch, minimumSequence: state.highest[track], bootstrapVersion: BOOTSTRAP_API_VERSION });
    if (track === 'preview') {
      const settings = JSON.parse(await fs.readFile(path.join(base, 'local-settings.json'), 'utf8'));
      const launcher = await releaseDirectory(base, state.launcher);
      const account = await import(pathToFileURL(path.join(launcher, 'dist', 'launcher', 'release-auth.mjs')).href);
      const origin = await account.checkPreviewReleaseAccess(path.join(settings.dataDir, 'release-account'));
      if (origin !== trust.previewOrigin) throw new Error('Preview sign-in belongs to a different release service');
    }
    await probeStagedRelease(base, pending.id);
    await activateStagedRelease(base, pending.id, release);
    await fs.rm(pendingPath, { force: true });
    return { track, version: release.version, sourceRevision: release.sourceRevision };
  }, 'preparation');
}
