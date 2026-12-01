import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';

// Verify the exact signed bytes rather than reconstructing JSON before checking
// its signature. The public key comes from the installed launcher, never the
// downloaded metadata or the package being verified.
export function verifyReleaseEnvelope(envelope, publicKey, target, now = Date.now()) {
  if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string' ||
      envelope.payload.length > 32_768 || !/^[A-Za-z0-9_-]+$/u.test(envelope.payload) ||
      !/^[A-Za-z0-9_-]+$/u.test(envelope.signature)) throw new Error('Invalid release metadata');
  const payload = Buffer.from(envelope.payload, 'base64url');
  const signature = Buffer.from(envelope.signature, 'base64url');
  let key;
  try { key = createPublicKey(publicKey); } catch { throw new Error('The launcher release key is invalid'); }
  if (key.asymmetricKeyType !== 'ed25519' || signature.length !== 64 || !verify(null, payload, key, signature)) {
    throw new Error('Release metadata signature could not be verified');
  }
  let release;
  try { release = JSON.parse(payload.toString('utf8')); } catch { throw new Error('Invalid signed release metadata'); }
  if (release?.format !== 1 || !['main', 'preview'].includes(release.track) || release.track !== target.track ||
      release.platform !== target.platform || release.architecture !== target.architecture ||
      typeof release.version !== 'string' || !/^[0-9A-Za-z.+-]{1,80}$/u.test(release.version) ||
      typeof release.sourceRevision !== 'string' || !/^[a-f0-9]{40}$/u.test(release.sourceRevision) ||
      typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(release.sha256) ||
      !Number.isSafeInteger(release.size) || release.size < 1 || release.size > 4 * 1024 ** 3 ||
      !Number.isSafeInteger(target.minimumSequence) || target.minimumSequence < 0 ||
      !Number.isSafeInteger(release.sequence) || release.sequence < target.minimumSequence ||
      !Number.isSafeInteger(release.issuedAt) || release.issuedAt > now + 5 * 60_000 ||
      !Number.isSafeInteger(release.expiresAt) || release.expiresAt <= now ||
      release.expiresAt <= release.issuedAt || release.expiresAt - release.issuedAt > 366 * 24 * 60 * 60_000 ||
      !Number.isSafeInteger(release.data?.readMin) || release.data.readMin < 1 ||
      !Number.isSafeInteger(release.data?.readMax) || release.data.readMax < release.data.readMin ||
      !Number.isSafeInteger(release.data?.write) || release.data.write < release.data.readMin || release.data.write > release.data.readMax) {
    throw new Error('Release metadata does not match this installation or has expired');
  }
  return release;
}

export async function verifyReleasePackage(file, release) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size !== release.size) throw new Error('Release package size does not match its metadata');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== release.sha256) throw new Error('Release package integrity check failed');
}
