import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { get, put } from '@vercel/blob';
import { pathToFileURL } from 'node:url';

// Run only in a protected release job. The signing key and dedicated private
// release-store token stay in the job environment and never enter the package.
export async function publishLocalRelease({ archive, metadataPath, env = process.env, storage = { get, put } }) {
const token = env.DEVINT_RELEASE_BLOB_TOKEN?.trim();
const privateKeyText = env.DEVINT_RELEASE_SIGNING_KEY?.trim();
const ref = env.GITHUB_REF, revision = env.GITHUB_SHA;
const sequence = Number(env.GITHUB_RUN_NUMBER);
if (!archive || !metadataPath || !token || !privateKeyText || !['refs/heads/main', 'refs/heads/preview'].includes(ref) ||
    !/^[a-f0-9]{40}$/u.test(revision ?? '') || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Release job configuration is incomplete');
const track = ref === 'refs/heads/main' ? 'main' : 'preview';
const packageMetadata = JSON.parse((await fs.readFile(metadataPath, 'utf8')).replace(/^\uFEFF/u, ''));
if (packageMetadata.track !== track || packageMetadata.sourceRevision !== revision || packageMetadata.sequence !== sequence ||
    !['win32', 'linux'].includes(packageMetadata.platform) || !['x64', 'arm64'].includes(packageMetadata.architecture) ||
    typeof packageMetadata.version !== 'string' || !/^[0-9A-Za-z.+-]{1,80}$/u.test(packageMetadata.version)) throw new Error('Package identity does not match the release job');
const data = packageMetadata.data;
if (!data || !['readMin', 'readMax', 'write'].every(field => Number.isSafeInteger(data[field]) && data[field] > 0) ||
    data.readMin > data.readMax || data.write < data.readMin || data.write > data.readMax) throw new Error('Package compatibility metadata is invalid');
const key = createPrivateKey(privateKeyText);
if (key.asymmetricKeyType !== 'ed25519') throw new Error('Release signing key must be Ed25519');
const stat = await fs.stat(archive), size = stat.size;
if (!stat.isFile() || !Number.isSafeInteger(size) || size < 1 || size > 4 * 1024 ** 3) throw new Error('Release package size is invalid');
const hash = createHash('sha256');
for await (const chunk of createReadStream(archive)) hash.update(chunk);
const sha256 = hash.digest('hex');
const prefix = `releases/${track}/${packageMetadata.platform}/${packageMetadata.architecture}`;
const object = `${prefix}/${revision}-${sha256}.${packageMetadata.platform === 'win32' ? 'zip' : 'tar.gz'}`;
const payload = Buffer.from(JSON.stringify({ format: 1, track, platform: packageMetadata.platform, architecture: packageMetadata.architecture,
  version: packageMetadata.version, sourceRevision: revision, data, sequence, sha256, size, issuedAt: Date.now(), expiresAt: Date.now() + 365 * 24 * 60 * 60_000 }));
const envelope = { payload: payload.toString('base64url'), signature: sign(null, payload, key).toString('base64url') };

// Immutable content-addressed objects may already exist during a retry.
try { await storage.put(object, createReadStream(archive), { access: 'private', token, multipart: true, addRandomSuffix: false, allowOverwrite: false }); }
catch (error) { if (!(error instanceof Error) || !/already exists/i.test(error.message)) throw error; }

// A newer job may finish first. Compare signed sequence numbers and use the
// provider's ETag precondition, retrying only if the listing changed.
const latest = `${prefix}/latest.json`;
for (let attempt = 0; attempt < 8; attempt++) {
  const current = await storage.get(latest, { access: 'private', token, useCache: false });
  let etag;
  if (current) {
    if (current.statusCode !== 200 || !current.stream) throw new Error('Current release listing is unavailable');
    etag = current.blob.etag;
    const reader = current.stream.getReader(), chunks = []; let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.length;
        if (total > 64 * 1024) throw new Error('Current release listing is too large');
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    const raw = Buffer.concat(chunks).toString('utf8');
    let existing, parsed;
    try {
      existing = JSON.parse(raw);
      const bytes = Buffer.from(existing.payload, 'base64url'), signature = Buffer.from(existing.signature, 'base64url');
      if (!verify(null, bytes, createPublicKey(key), signature)) throw new Error();
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch { throw new Error('Current release listing is not signed by this release key'); }
    if (parsed.track !== track || parsed.platform !== packageMetadata.platform || parsed.architecture !== packageMetadata.architecture || !Number.isSafeInteger(parsed.sequence)) throw new Error('Current release listing is invalid');
    if (parsed.sequence > sequence) { console.log('A newer release is already published.'); return; }
    if (parsed.sequence === sequence && (parsed.sourceRevision !== revision || parsed.sha256 !== sha256)) throw new Error('This release sequence already names different bytes');
  }
  try {
    await storage.put(latest, JSON.stringify(envelope), { access: 'private', token, addRandomSuffix: false, contentType: 'application/json',
      ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false }) });
    console.log(`Published ${track} ${packageMetadata.platform}/${packageMetadata.architecture} release ${revision}.`);
    return;
  } catch (error) {
    if (!(error instanceof Error) || !/precondition|already exists/i.test(`${error.name} ${error.message}`) || attempt === 7) throw error;
  }
}

}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [archive, metadataPath] = process.argv.slice(2);
  await publishLocalRelease({ archive, metadataPath });
}
