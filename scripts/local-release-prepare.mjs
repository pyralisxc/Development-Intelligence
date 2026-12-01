import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { BOOTSTRAP_API_VERSION, readReleaseState, releaseDirectory, stageReleaseDirectory, withReleaseLease } from './local-release-state.mjs';
import { verifyReleaseEnvelope } from './local-release-verification.mjs';
import { downloadRelease, extractRelease } from './local-release-download.mjs';

function trustedOrigin(value) {
  const url = new URL(value);
  if (url.origin !== value || url.protocol !== 'https:' || url.username || url.password) throw new Error('The release service address is invalid');
  return url.origin;
}
async function boundedJson(response) {
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); throw new Error('Release information is unavailable'); }
  const reader = response.body.getReader(), chunks = []; let size = 0;
  try {
    for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 64 * 1024) throw new Error('Release information is too large'); chunks.push(part.value); }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Download and stage without changing the currently active engine or data. */
export async function prepareLocalRelease(root, track, progress = async () => {}, verifier = verifyReleaseEnvelope) {
  if (!['main', 'preview'].includes(track)) throw new Error('Choose Main or Preview releases');
  return withReleaseLease(root, async () => {
    const base = await fs.realpath(root), state = await readReleaseState(base), engine = await releaseDirectory(base, state.current), launcher = await releaseDirectory(base, state.launcher);
    const trust = JSON.parse(await fs.readFile(path.join(base, 'release-trust.json'), 'utf8'));
    if (trust?.format !== 2) throw new Error('Release verification is not configured for this installation');
    let origin, accessToken;
    if (track === 'main') origin = trustedOrigin(trust.mainOrigin);
    else {
      const settings = JSON.parse(await fs.readFile(path.join(base, 'local-settings.json'), 'utf8'));
      const account = await import(pathToFileURL(path.join(launcher, 'dist', 'launcher', 'release-auth.mjs')).href);
      const access = await account.previewReleaseAccess(path.join(settings.dataDir, 'release-account'));
      origin = trustedOrigin(access.origin); accessToken = access.accessToken;
      if (origin !== trustedOrigin(trust.previewOrigin)) throw new Error('Preview sign-in belongs to a different release service');
    }
    const endpoint = new URL('/account/releases/latest', origin);
    endpoint.search = new URLSearchParams({ platform: process.platform, architecture: process.arch }).toString();
    const response = await fetch(endpoint, { headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {}, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    const result = await boundedJson(response);
    const release = await verifier(result.envelope, { track, platform: process.platform, architecture: process.arch, minimumSequence: state.highest[track], bootstrapVersion: BOOTSTRAP_API_VERSION });
    const current = JSON.parse((await fs.readFile(path.join(engine, 'release.json'), 'utf8')).replace(/^\uFEFF/u, ''));
    if (current.track === track && current.sourceRevision === release.sourceRevision && current.sequence === release.sequence) {
      await fs.rm(path.join(base, 'pending-release.json'), { force: true });
      return { track, version: release.version, sourceRevision: release.sourceRevision, upToDate: true };
    }
    const temporary = await fs.mkdtemp(path.join(path.dirname(base), '.di-release-'));
    try {
      const archive = path.join(temporary, 'package');
      await downloadRelease(result.downloadUrl, release, archive, (completed, total) => progress('download', completed, total));
      await progress('staging', 0, 0);
      const extracted = path.join(temporary, 'extracted'); await fs.mkdir(extracted);
      const bundle = await extractRelease(archive, process.platform, extracted);
      const id = await stageReleaseDirectory(base, bundle, release);
      const pending = path.join(base, 'pending-release.json'), tmp = `${pending}.${randomBytes(12).toString('hex')}.tmp`;
      try { await fs.writeFile(tmp, JSON.stringify({ format: 1, id, envelope: result.envelope }) + '\n', { flag: 'wx', mode: 0o600 }); await fs.rename(tmp, pending); }
      finally { await fs.rm(tmp, { force: true }); }
      return { track, version: release.version, sourceRevision: release.sourceRevision, upToDate: false };
    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
  }, 'preparation');
}
