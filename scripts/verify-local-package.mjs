import { promises as fs } from 'node:fs';
import { verifyReleaseEnvelope, verifyReleasePackage } from './local-release-verification.mjs';

const [archive, envelopePath, track, expectedRevision] = process.argv.slice(2);
if (!archive || !envelopePath || !['main', 'preview'].includes(track) || !/^[a-f0-9]{40}$/u.test(expectedRevision ?? '')) {
  throw new Error('Provide the package, its signed envelope, the expected track and the full expected revision.');
}
const stat = await fs.stat(envelopePath);
if (!stat.isFile() || stat.size > 192 * 1024) throw new Error('Release metadata is invalid');
const envelope = JSON.parse(await fs.readFile(envelopePath, 'utf8'));
const release = await verifyReleaseEnvelope(envelope, { track, platform: process.platform, architecture: process.arch, minimumSequence: 0, bootstrapVersion: Number.MAX_SAFE_INTEGER });
if (release.sourceRevision !== expectedRevision) throw new Error('Release revision does not match the expected revision');
await verifyReleasePackage(archive, release);
console.log(`Verified ${track} ${release.platform}/${release.architecture} package for ${release.sourceRevision}.`);
