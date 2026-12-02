import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const hash = value => createHash('sha256').update(value).digest('hex');
async function directoryExists(directory) {
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The legacy snapshot cannot be validated safely');
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function fileExists(file, maxSize) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxSize) throw new Error('The legacy snapshot cannot be validated safely');
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// The caller must supply a quiescent snapshot. Read-only observation does not
// prevent legacy processes from starting; the cutover must do that separately.
async function inspectSnapshot(dataDirectory, candidateDirectory) {
  if (process.env.DEVINT_GRAPH_READ_ONLY_SNAPSHOT !== '1') throw new Error('Snapshot validation requires read-only mode');
  const root = await fs.realpath(dataDirectory), engine = await fs.realpath(candidateDirectory);
  const { localSourceGraphHistory, readLocalSourceGraph } = await import(pathToFileURL(path.join(engine, 'dist', 'src', 'intelligence', 'localGraphStore.js')).href);
  const { GRAPH_SCHEMA_VERSION } = await import(pathToFileURL(path.join(engine, 'dist', 'src', 'types.js')).href);
  const graphs = path.join(root, 'source-graphs');
  let projects = 0, generations = 0, linkedComputers = 0;
  if (await directoryExists(graphs)) {
    for (const entry of await fs.readdir(graphs, { withFileTypes: true })) {
      if (!/^[a-f0-9]{64}$/u.test(entry.name)) throw new Error('The legacy graph snapshot contains an unrecognized entry');
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('The legacy snapshot cannot be validated safely');
      const directory = path.join(graphs, entry.name), catalogPath = path.join(directory, 'catalog.json');
      if (!await fileExists(catalogPath, 128 * 1024 * 1024)) throw new Error('The legacy graph catalog is invalid');
      const raw = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
      if (raw?.version !== 1 || typeof raw.project !== 'string' || hash(raw.project) !== entry.name || !Array.isArray(raw.entries)) throw new Error('The legacy graph catalog is invalid');
      const catalog = await localSourceGraphHistory(root, raw.project);
      if (!catalog || catalog.version !== 1 || catalog.project !== raw.project) throw new Error('The candidate cannot read the legacy graph catalog');
      const generationIds = new Set();
      for (const item of catalog.entries) {
        if (!/^[a-f0-9]{32}$/u.test(item?.generation ?? '') || typeof item.graphId !== 'string' || !item.graphId || generationIds.has(item.generation)) throw new Error('The legacy graph catalog is invalid');
        generationIds.add(item.generation);
        const generation = path.join(directory, item.generation);
        if (!await directoryExists(generation)) throw new Error('The legacy graph snapshot cannot be validated safely');
        const manifestPath = path.join(generation, 'manifest.json');
        if (!await fileExists(manifestPath, 128 * 1024 * 1024)) throw new Error('The legacy graph manifest is invalid');
        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        if (manifest?.version !== 1 || !Array.isArray(manifest.parts)) throw new Error('The legacy graph manifest is invalid');
        if (manifest.graph?.schemaVersion !== GRAPH_SCHEMA_VERSION) throw new Error('The candidate cannot read the legacy graph schema');
        const parts = new Set();
        for (const part of manifest.parts) {
          if (!['nodes', 'edges', 'evidence'].includes(part?.field) || typeof part.file !== 'string' || !new RegExp(`^${part.field}-[0-9]+\\.json$`, 'u').test(part.file) || parts.has(part.file)) throw new Error('The legacy graph manifest is invalid');
          parts.add(part.file);
          if (!await fileExists(path.join(generation, part.file), Number.MAX_SAFE_INTEGER)) throw new Error('The legacy graph manifest is invalid');
        }
        const graph = await readLocalSourceGraph(root, raw.project, item.graphId, item.generation, true);
        if (graph.schemaVersion !== GRAPH_SCHEMA_VERSION) throw new Error('The candidate cannot read the legacy graph schema');
        generations++;
      }
      if (catalog.entries.length && !generationIds.has(catalog.active)) throw new Error('The legacy graph catalog is invalid');
      if (catalog.targets && (typeof catalog.targets !== 'object' || Array.isArray(catalog.targets) || Object.values(catalog.targets).some(value => typeof value !== 'string' || !generationIds.has(value)))) throw new Error('The legacy graph catalog is invalid');
      projects++;
    }
  }
  const account = path.join(root, 'account');
  if (await directoryExists(account)) {
    const { accountComputerIdentity } = await import(pathToFileURL(path.join(engine, 'dist', 'src', 'accounts', 'localComputer.js')).href);
    const inspectAccount = async (directory, expectedHash) => {
      if (!await fileExists(path.join(directory, 'linked-account.json'), 1024 * 1024)) return;
      let identity;
      try { identity = await accountComputerIdentity(directory); }
      catch { throw new Error('The legacy computer link cannot be validated'); }
      if (expectedHash && hash(identity.origin) !== expectedHash) throw new Error('The legacy computer link cannot be validated');
      linkedComputers++;
    };
    await inspectAccount(account);
    const profiles = path.join(account, 'profiles');
    if (await directoryExists(profiles)) for (const entry of await fs.readdir(profiles, { withFileTypes: true })) {
      if (!/^[a-f0-9]{64}$/u.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) throw new Error('The legacy computer link cannot be validated');
      await inspectAccount(path.join(profiles, entry.name), entry.name);
    }
  }
  return { projects, generations, linkedComputers };
}

/** Validate in an isolated candidate process, without changing caller state. */
export async function validateLegacyDataSnapshot(dataDirectory, candidateDirectory) {
  const candidate = await fs.realpath(candidateDirectory), data = await fs.realpath(dataDirectory);
  const runtime = path.join(candidate, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  const env = { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '', WINDIR: process.env.WINDIR || '',
    HOME: process.env.HOME || '', TEMP: process.env.TEMP || '', TMP: process.env.TMP || '', DEVINT_GRAPH_READ_ONLY_SNAPSHOT: '1' };
  const child = spawn(runtime, [fileURLToPath(import.meta.url), '--worker', data, candidate], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let output = '', tooLarge = false, timedOut = false;
  child.stdout.on('data', chunk => { output += String(chunk); if (output.length > 4096) { tooLarge = true; child.kill(); } });
  const outcome = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 30 * 60_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  if (tooLarge || timedOut) throw new Error('Legacy snapshot validation could not finish');
  let result;
  try { result = JSON.parse(output); } catch { throw new Error('Legacy snapshot validation could not finish'); }
  if (outcome !== 0 || result?.ok !== true) {
    if (result?.reason === 'schema') throw new Error('The candidate cannot read the legacy graph schema');
    if (result?.reason === 'checksum') throw new Error('A legacy graph part changed or is corrupt');
    if (result?.reason === 'unknown') throw new Error('The legacy graph storage contains an unrecognized entry');
    if (result?.reason === 'account') throw new Error('A legacy computer link cannot be validated');
    throw new Error('The legacy snapshot cannot be validated safely');
  }
  if (!['projects', 'generations', 'linkedComputers'].every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)) throw new Error('Legacy snapshot validation returned an invalid result');
  return { projects: result.projects, generations: result.generations, linkedComputers: result.linkedComputers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href && process.argv[2] === '--worker') {
  try {
    const result = await inspectSnapshot(process.argv[3], process.argv[4]);
    console.log(JSON.stringify({ ok: true, ...result }));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const reason = message === 'The candidate cannot read the legacy graph schema' ? 'schema' : message.startsWith('Local graph part changed:') ? 'checksum' : message === 'The legacy graph snapshot contains an unrecognized entry' ? 'unknown' : message === 'The legacy computer link cannot be validated' ? 'account' : 'invalid';
    console.log(JSON.stringify({ ok: false, reason }));
    process.exitCode = 1;
  }
}
