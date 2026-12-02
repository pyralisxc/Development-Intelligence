import { get, issueSignedToken, presignUrl } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';

type Track = 'main' | 'preview';

/** Release objects have their own private Blob store, separate from graph data. */
export async function latestLocalRelease(track: Track, platform: string, architecture: string, storage = { get, issueSignedToken, presignUrl }, identity = getVercelOidcToken): Promise<{ envelope: unknown; downloadUrl: string }> {
  if (!['win32', 'linux'].includes(platform) || !['x64', 'arm64'].includes(architecture)) throw new Error('This computer platform is not supported');
  const token = process.env.DEVINT_RELEASE_BLOB_TOKEN?.trim();
  const storeId = process.env.DEVINT_RELEASE_BLOB_STORE_ID?.trim();
  let auth: { token: string } | { storeId: string; oidcToken: string };
  if (storeId) {
    if (!/^store_[A-Za-z0-9]+$/u.test(storeId)) throw new Error('Release storage configuration is invalid');
    const oidcToken = (await identity()).trim();
    if (!oidcToken) throw new Error('Release storage identity is unavailable');
    auth = { storeId, oidcToken };
  } else if (token) auth = { token };
  else throw new Error('Release downloads are not configured');
  const prefix = `releases/${track}/${platform}/${architecture}`;
  const result = await storage.get(`${prefix}/latest.json`, { access: 'private', ...auth, useCache: false, abortSignal: AbortSignal.timeout(15_000) });
  if (!result || result.statusCode !== 200 || !result.stream) throw new Error('No release is available for this computer');
  const reader = result.stream.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 64 * 1024) throw new Error('Release metadata is too large');
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  let envelope: any, release: any;
  try {
    envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof envelope.payload !== 'string' || !/^[A-Za-z0-9_-]{1,32768}$/u.test(envelope.payload) || !envelope.bundle || typeof envelope.bundle !== 'object') throw new Error();
    release = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
  } catch { throw new Error('Release metadata is invalid'); }
  if (release?.track !== track || release.platform !== platform || release.architecture !== architecture ||
      !/^[a-f0-9]{40}$/u.test(release.sourceRevision ?? '') || !/^[a-f0-9]{64}$/u.test(release.sha256 ?? '')) throw new Error('Release metadata does not match this computer');
  // The service constructs the object path; metadata cannot choose arbitrary
  // files in the store. The launcher independently verifies the signature/hash.
  const pathname = `${prefix}/${release.sourceRevision}-${release.sha256}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
  const validUntil = Date.now() + 2 * 60_000;
  const signing = await storage.issueSignedToken({ pathname, operations: ['get'], validUntil, ...auth, abortSignal: AbortSignal.timeout(15_000) });
  const { presignedUrl } = await storage.presignUrl(signing, { operation: 'get', pathname, access: 'private', validUntil });
  return { envelope, downloadUrl: presignedUrl };
}
