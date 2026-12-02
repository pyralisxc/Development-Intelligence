import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { verify as verifySigstore } from 'sigstore';

// The trusted identity is the immutable GitHub repository ID plus the exact
// branch, commit and platform workflow, checked against Sigstore's trust root.
const repositoryId = '1370465340';
const repository = 'pyralisxc/Development-Intelligence';
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const der = value => { if (Buffer.byteLength(value) > 127) throw new Error('Release identity is invalid'); return `\x0c${String.fromCharCode(Buffer.byteLength(value))}${value}`; };
export async function verifyReleaseEnvelope(envelope, target, now = Date.now(), allowExpired = false, verifier = verifySigstore) {
  if (!envelope || typeof envelope.payload !== 'string' || !envelope.bundle || typeof envelope.bundle !== 'object' ||
      envelope.payload.length > 32_768 || !/^[A-Za-z0-9_-]+$/u.test(envelope.payload) || JSON.stringify(envelope.bundle).length > 128 * 1024) throw new Error('Invalid release metadata');
  const payload = Buffer.from(envelope.payload, 'base64url');
  let release;
  try { release = JSON.parse(payload.toString('utf8')); } catch { throw new Error('Invalid signed release metadata'); }
  if (release?.format !== 1 || !['main', 'preview'].includes(release.track) || release.track !== target.track ||
      !['win32', 'linux'].includes(release.platform) || !['x64', 'arm64'].includes(release.architecture) ||
      release.platform !== target.platform || release.architecture !== target.architecture ||
      typeof release.version !== 'string' || !/^[0-9A-Za-z.+-]{1,80}$/u.test(release.version) ||
      typeof release.sourceRevision !== 'string' || !/^[a-f0-9]{40}$/u.test(release.sourceRevision) ||
      typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(release.sha256) ||
      !Number.isSafeInteger(release.size) || release.size < 1 || release.size > 4 * 1024 ** 3 ||
      !Number.isSafeInteger(target.bootstrapVersion) || !Number.isSafeInteger(release.minimumLauncher) || release.minimumLauncher < 1 ||
      !Number.isSafeInteger(release.launcherVersion) || release.launcherVersion < release.minimumLauncher ||
      !Number.isSafeInteger(release.minimumBootstrap) || release.minimumBootstrap < 1 ||
    !Number.isSafeInteger(release.engineAPI) || !Number.isSafeInteger(release.launcherEngineMin) || !Number.isSafeInteger(release.launcherEngineMax) || release.launcherEngineMin < 1 || release.engineAPI < release.launcherEngineMin || release.engineAPI > release.launcherEngineMax ||
      !Number.isSafeInteger(target.minimumSequence) || target.minimumSequence < 0 ||
      !Number.isSafeInteger(release.sequence) || release.sequence < target.minimumSequence ||
      !Number.isSafeInteger(release.issuedAt) || release.issuedAt > now + 5 * 60_000 ||
      !Number.isSafeInteger(release.expiresAt) || (!allowExpired && release.expiresAt <= now) ||
      release.expiresAt <= release.issuedAt || release.expiresAt - release.issuedAt > 366 * 24 * 60 * 60_000 ||
      !Number.isSafeInteger(release.data?.readMin) || release.data.readMin < 1 ||
      !Number.isSafeInteger(release.data?.readMax) || release.data.readMax < release.data.readMin ||
      !Number.isSafeInteger(release.data?.write) || release.data.write < release.data.readMin || release.data.write > release.data.readMax) {
    throw new Error('Release metadata does not match this installation or has expired');
  }
  const ref = `refs/heads/${release.track}`;
  const workflow = release.platform === 'win32' ? 'windows-package.yml' : 'local-linux.yml';
  const identity = `https://github.com/${repository}/.github/workflows/${workflow}@${ref}`;
  try {
    await verifier(envelope.bundle, payload, { certificateIssuer: 'https://token.actions.githubusercontent.com', certificateIdentityURI: `^${escape(identity)}$`,
      certificateOIDs: { '1.3.6.1.4.1.57264.1.15': der(repositoryId), '1.3.6.1.4.1.57264.1.14': der(ref), '1.3.6.1.4.1.57264.1.13': der(release.sourceRevision) } });
  } catch { throw new Error('Release metadata signature or workflow identity could not be verified'); }
  if (release.minimumBootstrap > target.bootstrapVersion) throw new Error('This release needs a newer launcher bootstrap');
  return release;
}

export async function verifyReleasePackage(file, release) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size !== release.size) throw new Error('Release package size does not match its metadata');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== release.sha256) throw new Error('Release package integrity check failed');
}
