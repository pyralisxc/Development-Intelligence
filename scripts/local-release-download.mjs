import { createHash } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extract as extractTar } from 'tar';
import yauzl from 'yauzl';

const top = 'Development-Intelligence-Local';
const maxEntries = 200_000, maxExpanded = 16 * 1024 ** 3;

/** Fetch only from private Vercel Blob; the signed hash remains the authority. */
export async function downloadRelease(url, release, destination, onProgress = async () => {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      !/^[a-z0-9-]+\.private\.blob\.vercel-storage\.com$/u.test(parsed.hostname)) throw new Error('Release download address is not trusted');
  const response = await fetch(parsed, { redirect: 'error', signal: AbortSignal.timeout(20 * 60_000) });
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); throw new Error('Release download failed'); }
  const encoding = response.headers.get('content-encoding');
  if (encoding && encoding !== 'identity') { await response.body.cancel().catch(() => {}); throw new Error('Release download encoding is not supported'); }
  const advertised = response.headers.get('content-length');
  if (advertised && Number(advertised) !== release.size) { await response.body.cancel().catch(() => {}); throw new Error('Release download size does not match'); }
  const hash = createHash('sha256'); let size = 0, created = false, lastReport = 0;
  const measure = new Transform({ transform(chunk, _encoding, callback) {
    size += chunk.length;
    if (size > release.size) { callback(new Error('Release download exceeded its expected size')); return; }
    hash.update(chunk);
    if (Date.now() - lastReport >= 1000) {
      lastReport = Date.now();
      Promise.resolve(onProgress(size, release.size)).then(() => callback(null, chunk), callback);
    } else callback(null, chunk);
  } });
  try {
    const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
    output.once('open', () => { created = true; });
    await pipeline(Readable.fromWeb(response.body), measure, output);
    if (size !== release.size || hash.digest('hex') !== release.sha256) throw new Error('Release package integrity check failed');
  } catch (error) { if (created) await fs.rm(destination, { force: true }); throw error; }
}

function safePath(name, windows) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.startsWith('/') || name.includes('\0')) throw new Error('Release archive has an unsafe path');
  const parts = name.split('/').filter(Boolean);
  if (!parts.length || parts[0] !== top || parts.some(part => part === '.' || part === '..' || part.includes(':'))) throw new Error('Release archive has an unsafe path');
  if (windows && parts.some(part => /[. ]$/u.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) throw new Error('Release archive has an unsafe Windows path');
  return parts;
}

/** Extract to a newly created disposable directory, refusing unsafe entries. */
export async function extractRelease(archive, platform, destination) {
  const stat = await fs.stat(destination);
  if (!stat.isDirectory() || (await fs.readdir(destination)).length) throw new Error('Release extraction directory must be empty');
  let count = 0, expanded = 0;
  const note = size => {
    if (!Number.isSafeInteger(size) || size < 0 || ++count > maxEntries || (expanded += size) > maxExpanded) throw new Error('Release archive exceeds extraction limits');
  };
  if (platform === 'win32') {
    const zip = await yauzl.openPromise(archive, { lazyEntries: true, strictFileNames: true });
    const seen = new Set();
    try {
      for await (const entry of zip.eachEntry()) {
        const parts = safePath(entry.fileName, true), key = parts.join('/').normalize('NFC').toLowerCase();
        if (seen.has(key)) throw new Error('Release archive has duplicate paths');
        seen.add(key); note(entry.uncompressedSize);
        const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (unixMode && unixMode !== 0o100000 && unixMode !== 0o040000) throw new Error('Release archive contains a non-file entry');
        const target = path.join(destination, ...parts);
        if (entry.fileName.endsWith('/')) { await fs.mkdir(target, { recursive: true }); continue; }
        await fs.mkdir(path.dirname(target), { recursive: true });
        const stream = await zip.openReadStreamPromise(entry);
        await pipeline(stream, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
      }
    } finally { zip.close(); }
  } else if (platform === 'linux') {
    await extractTar({ file: archive, cwd: destination, strict: true, preservePaths: false, maxDecompressionRatio: 200,
      filter(name, entry) {
        const parts = safePath(name, false); note(entry.size || 0);
        if (!['File', 'OldFile', 'Directory', 'SymbolicLink'].includes(entry.type)) throw new Error('Release archive contains an unsupported entry');
        if (entry.type === 'SymbolicLink') {
          const link = entry.linkpath;
          if (!link || link.startsWith('/') || link.includes('\\') || link.includes(':')) throw new Error('Release archive contains an unsafe link');
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(parts.join('/')), link));
          if (resolved !== top && !resolved.startsWith(`${top}/`)) throw new Error('Release archive contains an unsafe link');
        }
        return true;
      } });
  } else throw new Error('This release platform is not supported');
  const bundle = path.join(destination, top);
  if (!(await fs.stat(bundle)).isDirectory()) throw new Error('Release archive is missing its bundle');
  return bundle;
}
