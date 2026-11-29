import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import ts from 'typescript';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { DocumentSchema, SymbolInformationSchema } from '@scip-code/scip';
import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import type { EvidenceRecord, ExplicitValueConflict, GraphCoverage, GraphCoverageFile, GraphEdge, GraphNode, IntelligenceGraph, SourceDescriptor } from '../types.js';
import { runChecked } from '../util/process.js';
import { stableHash } from '../util/hash.js';
import { analyzeByTechnology, isOperationalConfigPath, supportsSourcePath } from './analyzers/index.js';
import { detectProviders } from './providers.js';
import { evidenceRecord, observation, resolution, semanticEntity, semanticRelationship } from './model.js';
import { deriveNamingDivergences, deriveUnmatched, resolveCrossSource } from './resolver.js';
import { resolveEvidenceSpine } from './spine.js';
import { resolveFrameworkSpine } from './frameworkSpine.js';
import { compilerPrecisionWarning, TYPESCRIPT_COMPILER_LENS } from './typescriptCompilerLens.js';
import { compilerProjectPlan, compilerProjectReferences } from './typescriptProjects.js';
import { isCanonicalSourceFact, reconcileCanonicalSourceFact } from './graphKnowledge.js';
import { graphFamilyMemberships, prepareGraphSubjects } from './graphFamilies.js';
import { withPreparedProducerInputs, type GraphBuildProgress } from './producerInputs.js';
import { positiveIntegerSetting } from './capacity.js';

export const GRAPH_DIRECTORY = '.development-intelligence';
export const ANALYZER_VERSION = '2.54.0-project-aware-full-build';

type LanguageProducerInput = { bytes: Uint8Array; limitation?: string; installedVersion?: string } | { error: string } | null;

/** Produce the index before allocating the full native graph so the producer
 * and graph builder do not hold their largest heaps at the same time. */
async function prepareLanguageProducer(root: string, files: Array<{ path: string }>, workingTree = false): Promise<LanguageProducerInput> {
  if (!files.some(file => /\.[cm]?[jt]sx?$/iu.test(file.path))) return null;
  const scratch = path.resolve(process.env.DEVINT_SCRATCH_DIR ?? os.tmpdir());
  await fs.mkdir(scratch, { recursive: true });
  const temp = await fs.mkdtemp(path.join(scratch, 'di-scip-'));
  try {
    const dirty = (await runChecked('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'])).stdout.trim();
    if (dirty && !workingTree) throw new Error('Language producer requires the selected Git checkout without tracked modifications');
    const configs = files.filter(file => /(^|\/)(?:tsconfig|jsconfig)(?:\.[^/]*)?\.json$/iu.test(file.path))
      .map(file => path.join(root, file.path));
    let limitation: string | undefined;
    if (!configs.length) {
      limitation = 'No TypeScript project configuration was available; SCIP used inferred options';
      const generated = path.join(temp, 'tsconfig.json');
      await fs.writeFile(generated, JSON.stringify({ compilerOptions: {
        allowJs: true, checkJs: false, noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext',
      }, include: [path.join(root, '**/*')], exclude: [path.join(root, '**/node_modules/**')] }));
      configs.push(generated);
    }
    const indexPath = path.join(temp, 'index.scip');
    const indexer = createRequire(import.meta.url).resolve('@sourcegraph/scip-typescript');
    const configuredHeap = process.env.DEVINT_SCIP_HEAP_MB?.trim();
    const scipNodeArgs = configuredHeap ? [`--max-old-space-size=${positiveIntegerSetting(configuredHeap, 1, 'DEVINT_SCIP_HEAP_MB')}`] : [];
    await runChecked(process.execPath, [...scipNodeArgs, indexer, 'index', '--cwd', root, '--output', indexPath,
      '--no-progress-bar', '--max-file-byte-size', '0', ...configs]);
    const writer = new BinaryWriter();
    const indexed = new Set<string>();
    const external = new Set<string>();
    const appendIndex = async (file: string, fallback: boolean): Promise<void> => {
      const reader = new BinaryReader(await fs.readFile(file));
      while (reader.pos < reader.len) {
        const [field, wire] = reader.tag();
        if ((field === 1 || field === 2 || field === 3) && wire !== WireType.LengthDelimited) throw new Error('Malformed SCIP index field');
        if (field === 1) {
          const body = reader.bytes();
          if (!fallback) writer.tag(field, wire).bytes(body);
        } else if (field === 2) {
          const document = fromBinary(DocumentSchema, reader.bytes());
          document.relativePath = document.relativePath.replace(/\\/gu, '/');
          if (!fallback || !indexed.has(document.relativePath)) {
            indexed.add(document.relativePath);
            writer.tag(field, wire).bytes(toBinary(DocumentSchema, document));
          }
        } else if (field === 3) {
          const body = reader.bytes();
          const symbol = fromBinary(SymbolInformationSchema, body).symbol;
          if (!fallback || !external.has(symbol)) { external.add(symbol); writer.tag(field, wire).bytes(body); }
        } else {
          const body = reader.skip(wire, field);
          if (!fallback) writer.tag(field, wire).raw(body);
        }
      }
    };
    await appendIndex(indexPath, false);
    const missing = files.map(file => file.path)
      .filter(file => /\.[cm]?[jt]sx?$/iu.test(file) && !indexed.has(file));
    if (missing.length) {
      const fallback = path.join(temp, 'remaining-sources.json');
      await fs.writeFile(fallback, JSON.stringify({ compilerOptions: {
        allowJs: true, checkJs: false, noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext',
      }, files: missing.map(file => path.join(root, file)) }));
      const fallbackIndex = path.join(temp, 'remaining.scip');
      try {
        await runChecked(process.execPath, [...scipNodeArgs, indexer, 'index', '--cwd', root, '--output', fallbackIndex,
          '--no-progress-bar', '--max-file-byte-size', '0', fallback]);
        await appendIndex(fallbackIndex, true);
        limitation = [limitation, `${missing.length} source files were indexed with inferred options`].filter(Boolean).join('; ');
      } catch (error) {
        // The ordinary producer output remains useful; uncovered paths are
        // reported by reconciliation rather than disappearing from coverage.
        limitation = [limitation, error instanceof Error ? error.message : String(error)].filter(Boolean).join('; ');
      }
    }
    const bytes = writer.finish();
    return { bytes, ...(limitation ? { limitation } : {}) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/** Run the maintained Pyright-based producer against this same source snapshot. */
async function preparePythonProducer(root: string, files: Array<{ path: string }>, project: string, sourceVersion: string): Promise<LanguageProducerInput> {
  if (!files.some(file => /\.py$/iu.test(file.path))) return null;
  const scratch = path.resolve(process.env.DEVINT_SCRATCH_DIR ?? os.tmpdir());
  await fs.mkdir(scratch, { recursive: true });
  const temp = await fs.mkdtemp(path.join(scratch, 'di-scip-python-'));
  try {
    const indexer = createRequire(import.meta.url).resolve('@sourcegraph/scip-python');
    const indexPath = path.join(temp, 'index.scip');
    const environment = path.join(temp, 'environment.json');
    // Do not accidentally identify the worker's ambient packages as the
    // inspected repository's environment. Local source and bundled Python
    // types remain indexable; external package context is reported as partial.
    await fs.writeFile(environment, '[]');
    await runChecked(process.execPath, [indexer, 'index', '--cwd', root, '--project-name', `di-${stableHash([project]).slice(0, 16)}`,
      '--project-version', sourceVersion, '--output', indexPath, '--environment', environment, '--quiet'], { cwd: root });
    return { bytes: await fs.readFile(indexPath), limitation: 'Python dependencies were not materialized for this source snapshot' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/** Use the installed Roslyn/MSBuild indexer for an actual solution or project. */
async function prepareDotnetProducer(root: string, files: Array<{ path: string }>): Promise<LanguageProducerInput> {
  if (!files.some(file => /\.cs$/iu.test(file.path))) return null;
  if (!files.some(file => /\.(?:sln|slnx|csproj|vbproj)$/iu.test(file.path))) {
    return { error: 'No .NET solution or project was available to the Roslyn indexer' };
  }
  const scratch = path.resolve(process.env.DEVINT_SCRATCH_DIR ?? os.tmpdir());
  await fs.mkdir(scratch, { recursive: true });
  const temp = await fs.mkdtemp(path.join(scratch, 'di-scip-dotnet-'));
  try {
    const indexPath = path.join(temp, 'index.scip');
    const command = process.env.DEVINT_SCIP_DOTNET?.trim() || 'scip-dotnet';
    const env = { ...(process.env.DOTNET_ROOT ? { DOTNET_ROOT: process.env.DOTNET_ROOT } : {}),
      ...(process.env.DOTNET_ROLL_FORWARD ? { DOTNET_ROLL_FORWARD: process.env.DOTNET_ROLL_FORWARD } : {}) };
    const installedVersion = (await runChecked(command, ['--version'], { cwd: root, env })).stdout.trim();
    // MSBuild and restore write obj/bin files. Give them their own copy so a
    // producer cannot change the selected source snapshot during analysis.
    const producerRoot = path.join(temp, 'source');
    await fs.cp(root, producerRoot, { recursive: true, filter: source => path.basename(source) !== '.git' });
    const output = await runChecked(command, ['index', '--working-directory', producerRoot, '--output', indexPath], { cwd: producerRoot, env, killTree: true });
    const diagnostics = /(?:^|\n)\S+\s+(?:fail|warn):|\berror\s+(?:MSB|NU)\d+/iu.test(`${output.stdout}\n${output.stderr}`);
    return { bytes: await fs.readFile(indexPath), ...(installedVersion ? { installedVersion } : {}),
      ...(diagnostics ? { limitation: 'Roslyn or project restoration reported diagnostics during indexing' } : {}) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/** Reconcile producer facts into the same graph used by ordinary queries. */
async function addLanguageProducerFacts(root: string, graph: IntelligenceGraph, producer: LanguageProducerInput,
  language: 'typescript' | 'python' | 'csharp'): Promise<IntelligenceGraph> {
  if (!producer) return graph;
  const producerName = language === 'csharp' ? 'scip-dotnet' : `scip-${language}`;
  if ('error' in producer) return { ...graph, producerCoverage: [...(graph.producerCoverage ?? []), { producer: producerName, state: 'failed', reason: producer.error }] };
  try {
    const { projectLocalScipEvidence } = await import('./scipEvidence.js');
    const result = await projectLocalScipEvidence({ root, graph, indexBytes: producer.bytes,
      producerRanOnCheckout: true, legacyPositionEncoding: 'utf16', language });
    const nodes = result.graph.nodes;
    // Native edges were already reconciled and SCIP owns distinct strategy
    // identities and deduplicates its own emissions. Sort without creating a
    // second graph-sized map; graph integrity still checks every identity.
    const edges = result.graph.edges.sort((a, b) => a.id.localeCompare(b.id));
    return { ...graph, nodes, edges,
      graphId: graph.sourceState ? `worktree-${graph.sourceFingerprint}-${stableHash([graph.graphId, result.index.contentSha256]).slice(0, 10)}` : `repo-${graph.repositoryRevision}-${stableHash([graph.graphId, result.index.contentSha256]).slice(0, 10)}`,
      producerCoverage: [...(graph.producerCoverage ?? []), { producer: result.index.producer.name,
        state: producer.limitation || result.counts.sourceDocumentsSkipped || result.counts.sourceDocumentsNotIndexed || result.counts.unresolvedOrUnsafeOccurrences || result.counts.referencesWithoutIndexedDefinition ? 'partial' : 'complete',
        version: result.index.producer.version, indexSha256: result.index.sha256,
        documents: result.index.documents, matchedDocuments: result.counts.sourceDocumentsMatched,
        skippedDocuments: result.counts.sourceDocumentsSkipped, unindexedSourcePaths: result.unindexedSourcePaths,
        definitions: result.counts.definitionsMatched,
        references: result.counts.referencedSymbolsMatched,
        ...(producer.installedVersion || producer.limitation || result.counts.sourceDocumentsNotIndexed || result.counts.sourceDocumentsSkipped || result.counts.unresolvedOrUnsafeOccurrences || result.counts.referencesWithoutIndexedDefinition
          ? { reason: `${result.counts.sourceDocumentsNotIndexed} source files were not indexed; ${result.counts.sourceDocumentsSkipped} index documents were skipped; ${result.counts.unresolvedOrUnsafeOccurrences} occurrences could not be reconciled; ${result.counts.referencesWithoutIndexedDefinition} references retain symbols without definition locations (${result.counts.externalReferences} indexed external references)${producer.installedVersion ? `; installed tool ${producer.installedVersion}` : ''}${producer.limitation ? `; producer limitation: ${producer.limitation}` : ''}` } : {}),
      }],
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...graph, producerCoverage: [...(graph.producerCoverage ?? []), { producer: producerName, state: 'failed', reason }] };
  }
}

// Source selection has no default file-count or file-size cutoff. Explicit
// operator budgets remain available and omissions are reported in coverage.
const MAX_FILE_BYTES = Number(process.env.DEVINT_GRAPH_MAX_FILE_BYTES ?? process.env.DEVINT_PARITY_MAX_FILE_BYTES ?? Number.MAX_SAFE_INTEGER);
const MAX_FILES = Number(process.env.DEVINT_GRAPH_MAX_FILES ?? process.env.DEVINT_PARITY_MAX_FILES ?? Number.MAX_SAFE_INTEGER);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const POLYGLOT_EXTENSIONS = new Set(['.cs', '.java', '.py', '.go', '.rs']);
const UNITY_SERIALIZED_EXTENSIONS = new Set(['.meta', '.unity', '.prefab', '.asset', '.mat', '.anim', '.controller', '.mixer']);
const UNITY_JSON_EXTENSIONS = new Set(['.asmdef', '.asmref', '.inputactions']);
const SYMBOL_KINDS = new Set(['function', 'method', 'class', 'interface', 'type', 'declaration']);
const SEMANTIC_PREFIXES = new Set(['surface', 'capability', 'action', 'feature', 'route', 'api', 'mcp', 'provider', 'tool', 'workflow']);


interface TrackedFile {
  path: string;
  mode: string;
  blob: string;
}

interface ModuleBinding {
  local: string;
  imported: string;
  module: string;
  targetFile: string | null;
  line: number;
  bindingNode: GraphNode;
}

interface ModuleInfo {
  sourceFile: ts.SourceFile;
  imports: Map<string, ModuleBinding>;
  importedSpecifiers: string[];
}

export function isRepositoryAnalysisIgnoredPath(relative: string): boolean {
  const normalized = relative.replace(/\\/gu, '/').replace(/^\.\//u, '');
  return normalized === GRAPH_DIRECTORY
    || normalized.startsWith(`${GRAPH_DIRECTORY}/`)
    || /(^|\/)node_modules(?:\/|$)/u.test(normalized);
}

async function trackedFiles(root: string): Promise<TrackedFile[]> {
  const result = await runChecked('git', ['-C', root, 'ls-files', '-s', '-z']);
  const output: TrackedFile[] = [];
  for (const record of result.stdout.split('\0').filter(Boolean)) {
    const match = /^(\d+)\s+([0-9a-f]+)\s+\d+\t(.+)$/u.exec(record);
    if (!match) continue;
    const mode = match[1]!;
    const blob = match[2]!;
    const filePath = match[3]!;
    if (isRepositoryAnalysisIgnoredPath(filePath)) continue;
    output.push({ path: filePath, mode, blob });
  }
  return output.sort((a, b) => a.path.localeCompare(b.path));
}

async function workingFiles(root: string): Promise<TrackedFile[]> {
  const indexed = new Map((await trackedFiles(root)).map(file => [file.path, file]));
  const result = await runChecked('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  const files: TrackedFile[] = [];
  for (const relative of new Set(result.stdout.split('\0').filter(Boolean))) {
    if (isRepositoryAnalysisIgnoredPath(relative)) continue;
    try {
      const stat = await fs.lstat(path.join(root, relative));
      const existing = indexed.get(relative);
      const mode = stat.isSymbolicLink() ? '120000' : existing?.mode === '160000' ? '160000' : stat.isFile() ? (stat.mode & 0o111 ? '100755' : '100644') : '';
      if (mode) files.push({ path: relative, mode, blob: existing?.blob ?? '' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function trackedSymlinkTarget(root: string, relative: string): Promise<string> {
  const absolute = path.join(root, relative);
  const stat = await fs.lstat(absolute);
  if (stat.isSymbolicLink()) return await fs.readlink(absolute);
  // Git for Windows may materialize mode-120000 entries as ordinary files when
  // native symlink creation is unavailable. The file payload is the link target;
  // reading it does not follow or expose the referenced path.
  return await fs.readFile(absolute, 'utf8');
}

export async function sourceFingerprint(root: string, workingTree = false): Promise<string> {
  const tracked = workingTree ? await workingFiles(root) : await trackedFiles(root);
  if (tracked.some(file => file.path.includes('\n'))) throw new Error('Tracked filenames containing newlines are not supported by graph sealing');
  const regular = tracked.filter(file => file.mode !== '120000' && file.mode !== '160000');
  // Git's --stdin-paths resolves names from the repository root, even when
  // ls-files was scoped to a selected directory inside that repository.
  const prefix = regular.length ? (await runChecked('git', ['-C', root, 'rev-parse', '--show-prefix'])).stdout.trimEnd() : '';
  const regularHashes = regular.length
    ? (await runChecked('git', ['-C', root, 'hash-object', ...(workingTree ? ['--no-filters'] : []), '--stdin-paths'], { input: `${regular.map(file => prefix + file.path).join('\n')}\n` })).stdout.trim().split(/\r?\n/u)
    : [];
  if (regularHashes.length !== regular.length) throw new Error('Unable to fingerprint every tracked regular source file');
  const regularByPath = new Map(regular.map((file, index) => [file.path, regularHashes[index]!]));
  const hash = createHash('sha256');
  for (const file of tracked) {
    let contentHash: string;
    if (file.mode === '120000') {
      const target = await trackedSymlinkTarget(root, file.path);
      contentHash = createHash('sha256').update(target).digest('hex');
    } else if (file.mode === '160000') {
      contentHash = file.blob;
    } else {
      contentHash = regularByPath.get(file.path)!;
    }
    hash.update(`${file.mode}\0${contentHash}\0${file.path}\0`);
  }
  return hash.digest('hex');
}

function fileNode(source: SourceDescriptor, relative: string): GraphNode {
  return observation({
    id: `file:${relative}`,
    sourceId: source.id,
    kind: 'file',
    locator: relative,
    name: relative,
    field: 'path',
    value: relative,
    tags: ['repository', ...(isOperationalConfigPath(relative) ? ['operational'] : [])],
    layer: 'structural',
    checkpoint: false,
  });
}

function containsEdge(file: GraphNode, child: GraphNode, relative: string): GraphEdge {
  return resolution({
    from: file.id,
    to: child.id,
    kind: 'contains',
    strategy: 'syntax',
    confidence: 1,
    status: 'resolved',
    evidence: [relative],
    layer: child.layer ?? 'structural',
    checkpoint: false,
  });
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function repositoryPath(root: string, absolute: string): string | null {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(absolute);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  const relative = path.relative(resolvedRoot, resolved).split(path.sep).join('/');
  return relative && !relative.startsWith('../') ? relative : null;
}

export function loadCompilerOptions(root: string): ts.CompilerOptions {
  const fallback: ts.CompilerOptions = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
  };
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) return fallback;
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) return fallback;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath), undefined, configPath);
  const options = { ...fallback, ...parsed.options, allowJs: true, noEmit: true };
  if (options.paths && !options.baseUrl) options.baseUrl = path.dirname(configPath);
  return options;
}

function dedupeEdges(edges: GraphEdge[]): GraphEdge[] {
  const byId = new Map<string, GraphEdge>();
  for (const edge of edges) {
    const current = byId.get(edge.id);
    if (!current) {
      byId.set(edge.id, edge);
      continue;
    }
    const evidence = [...new Set([...(current.evidence ?? []), ...(edge.evidence ?? [])])].sort();
    const layers = [current, edge].flatMap(source => (source.evidenceLayers ?? []).map(layer => ({ ...layer,
      evidenceIndexes: layer.evidenceIndexes.map(index => evidence.indexOf(source.evidence[index]!)).filter(index => index >= 0),
    })));
    byId.set(edge.id, {
      ...current,
      evidence,
      evidenceIds: [...new Set([...(current.evidenceIds ?? []), ...(edge.evidenceIds ?? [])])].sort(),
      ...(layers.length ? { evidenceLayers: [...new Map(layers.map(layer => [JSON.stringify(layer), layer])).values()] } : {}),
      checkpoint: Boolean(current.checkpoint || edge.checkpoint),
    });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function equivalentValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function semanticConflicts(left: GraphNode, right: GraphNode): ExplicitValueConflict[] {
  if (left.layer !== 'semantic' || right.layer !== 'semantic') return [];
  const fields: Array<[string, unknown, unknown]> = [
    ['kind', left.kind, right.kind],
    ['name', left.name ?? null, right.name ?? null],
    ['value', left.value, right.value],
  ];
  return fields
    .filter(([, a, b]) => !equivalentValue(a, b))
    .map(([key, leftValue, rightValue]) => ({
      entityId: left.id,
      leftSourceId: left.sourceId,
      rightSourceId: right.sourceId,
      key,
      leftValue,
      rightValue,
    }));
}

/** Deterministic evidence reconciliation inside canonical graph construction. */
export function mergeNodes(nodes: GraphNode[]): { nodes: GraphNode[]; conflicts: ExplicitValueConflict[] } {
  const byId = new Map<string, GraphNode>();
  const conflicts: ExplicitValueConflict[] = [];
  for (const node of nodes) {
    const current = byId.get(node.id);
    if (!current) {
      byId.set(node.id, node);
      continue;
    }
    const sameSourceFact = isCanonicalSourceFact(current) && current.kind === node.kind;
    const factDiffers = sameSourceFact
      && (!equivalentValue(current.value, node.value) || current.sourceId !== node.sourceId);
    const sourceDecision = factDiffers ? reconcileCanonicalSourceFact(current, node) : null;
    // A stronger exact-source derivation can determine the effective value of
    // the SAME fact on the selected revision. A disagreement still remains an
    // inspectable conflict; independent paths/observations are not overwritten.
    const sourceConflict: ExplicitValueConflict[] = factDiffers ? [{
      entityId: current.id, leftSourceId: current.sourceId, rightSourceId: node.sourceId,
      key: 'value', leftValue: current.value, rightValue: node.value,
      resolution: sourceDecision?.outcome === 'stronger-left' || sourceDecision?.outcome === 'stronger-right'
        ? 'higher-source-proof-preferred' : 'contested',
      ...(sourceDecision?.outcome === 'stronger-left' ? { preferredEvidenceIds: current.evidenceIds ?? [] } : {}),
      ...(sourceDecision?.outcome === 'stronger-right' ? { preferredEvidenceIds: node.evidenceIds ?? [] } : {}),
    }] : [];
    const discovered = [...semanticConflicts(current, node), ...sourceConflict];
    conflicts.push(...discovered);
    let preferred: GraphNode;
    if (sourceDecision) {
      if (sourceDecision.outcome === 'stronger-left') preferred = current;
      else if (sourceDecision.outcome === 'stronger-right') preferred = node;
      else preferred = [current, node].sort((a, b) =>
        `${a.sourceId}\0${a.locator}\0${JSON.stringify(a.value)}`
          .localeCompare(`${b.sourceId}\0${b.locator}\0${JSON.stringify(b.value)}`))[0]!;
    } else if (current.layer === 'semantic' && node.layer === 'semantic') {
      preferred = [current, node].sort((a, b) => `${a.sourceId}\0${a.locator}`.localeCompare(`${b.sourceId}\0${b.locator}`))[0]!;
    } else {
      preferred = current.layer === 'semantic' ? current : node.layer === 'semantic' ? node : current;
    }
    const conflicted = discovered.length > 0 || current.tags?.includes('conflicted') || node.tags?.includes('conflicted');
    byId.set(node.id, {
      ...preferred,
      tags: [...new Set([...(current.tags ?? []), ...(node.tags ?? []),
        ...(conflicted ? ['conflicted'] : []),
        ...(sourceDecision?.outcome === 'contested' ? ['source-fact-contested'] : []),
        ...(sourceDecision && sourceDecision.outcome.startsWith('stronger-') ? ['weaker-source-assertion-overruled'] : []),
      ])].sort(),
      evidenceIds: [...new Set([...(current.evidenceIds ?? []), ...(node.evidenceIds ?? [])])].sort(),
      ...((current.contributions?.length || node.contributions?.length) ? { contributions: [...new Map([...(current.contributions ?? []), ...(node.contributions ?? [])].map(item => [JSON.stringify(item), item])).values()] } : {}),
      checkpoint: Boolean(current.checkpoint || node.checkpoint),
    });
  }
  const uniqueConflicts = [...new Map(conflicts.map(item => [JSON.stringify(item), item])).values()];
  return { nodes: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)), conflicts: uniqueConflicts };
}

function mergeEvidence(values: EvidenceRecord[]): EvidenceRecord[] {
  return [...new Map(values.map(item => [item.id, item])).values()].sort((a, b) => a.id.localeCompare(b.id));
}

interface UnityAssetGuidValue {
  guid: string;
  assetPath: string;
}

interface UnityGuidReferenceValue {
  from: string;
  relationship: string;
  guid: string;
  fileId: string;
  type?: string;
}

function unityAssetGuid(value: unknown): value is UnityAssetGuidValue {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.guid === 'string' && /^[0-9a-f]{32}$/u.test(candidate.guid) && typeof candidate.assetPath === 'string';
}

function unityGuidReference(value: unknown): value is UnityGuidReferenceValue {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.from === 'string'
    && typeof candidate.relationship === 'string'
    && typeof candidate.guid === 'string'
    && /^[0-9a-f]{32}$/u.test(candidate.guid)
    && typeof candidate.fileId === 'string';
}

function resolveUnityGraph(input: {
  revision: string | null;
  createdAt: string;
  trackedPaths: Set<string>;
  nodes: GraphNode[];
  edges: GraphEdge[];
  evidence: EvidenceRecord[];
  fileNodes: Map<string, GraphNode>;
}): void {
  const guidRecords = input.evidence.filter(record => record.kind === 'unity-asset-guid' && unityAssetGuid(record.value));
  const guidTargets = new Map<string, Array<{ record: EvidenceRecord; assetPath: string; node: GraphNode | null }>>();

  for (const record of guidRecords) {
    const value = record.value as UnityAssetGuidValue;
    let asset = input.fileNodes.get(value.assetPath) ?? null;
    if (!asset && input.trackedPaths.has(value.assetPath)) {
      asset = fileNode({
        id: `repo:${value.assetPath}`,
        kind: 'repository-file',
        locator: value.assetPath,
        revision: input.revision,
        observedAt: input.createdAt,
        available: true,
      }, value.assetPath);
      input.fileNodes.set(value.assetPath, asset);
      input.nodes.push(asset);
    }
    const targets = guidTargets.get(value.guid) ?? [];
    targets.push({ record, assetPath: value.assetPath, node: asset });
    guidTargets.set(value.guid, targets);

    const meta = input.fileNodes.get(`${value.assetPath}.meta`);
    if (meta && asset) input.edges.push(resolution({
      from: meta.id,
      to: asset.id,
      kind: 'describes',
      strategy: 'unity-meta-companion',
      confidence: 1,
      status: 'resolved',
      evidence: [record.locator],
      evidenceIds: [record.id],
      layer: 'structural',
      checkpoint: false,
    }));
  }

  for (const record of input.evidence) {
    if (record.kind !== 'unity-guid-reference' || !unityGuidReference(record.value)) continue;
    const reference = record.value;
    const targets = (guidTargets.get(reference.guid) ?? []).filter(target => target.node);
    const target = targets.length === 1 ? targets[0]! : null;
    input.edges.push(resolution({
      from: reference.from,
      to: target?.node?.id ?? null,
      kind: reference.relationship,
      strategy: 'unity-guid',
      confidence: target ? 1 : null,
      status: target ? 'resolved' : 'unresolved',
      evidence: [
        `${record.locator}:${record.field ?? 'reference'}:guid=${reference.guid}:fileID=${reference.fileId}`,
        ...(targets.length > 1 ? [`ambiguous GUID has ${targets.length} tracked targets`] : targets.length === 0 ? ['GUID target unavailable in tracked source'] : []),
      ],
      evidenceIds: [record.id, ...(target ? [target.record.id] : [])],
      layer: 'structural',
      checkpoint: false,
    }));
  }
}

interface PolyglotSymbolValue {
  language: 'csharp' | 'java' | 'python' | 'go' | 'rust';
  qualifiedName?: string;
  signature?: string;
  baseTypes?: string[];
}

interface PolyglotImportValue {
  language: 'csharp' | 'java' | 'python' | 'go' | 'rust';
  module: string;
  imported: string;
  local: string;
  mode: 'module' | 'namespace' | 'symbol' | 'static';
  relative?: boolean;
}

function polyglotSymbolValue(value: unknown): value is PolyglotSymbolValue {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return ['csharp', 'java', 'python', 'go', 'rust'].includes(String(candidate.language))
    && (candidate.qualifiedName === undefined || typeof candidate.qualifiedName === 'string');
}

function polyglotImportValue(value: unknown): value is PolyglotImportValue {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return ['csharp', 'java', 'python', 'go', 'rust'].includes(String(candidate.language))
    && typeof candidate.module === 'string'
    && typeof candidate.imported === 'string'
    && typeof candidate.local === 'string'
    && ['module', 'namespace', 'symbol', 'static'].includes(String(candidate.mode));
}

function pythonModuleAliases(file: string): string[] {
  const withoutExtension = file.replace(/\.py$/u, '');
  const parts = withoutExtension.split('/');
  if (parts.at(-1) === '__init__') parts.pop();
  const aliases: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const alias = parts.slice(index).join('.');
    if (alias) aliases.push(alias);
  }
  return aliases;
}

function goModuleAliases(file: string): string[] {
  if (!file.endsWith('.go')) return [];
  const parts = file.split('/').slice(0, -1).filter(Boolean);
  const aliases: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const alias = parts.slice(index).join('/');
    if (alias) aliases.push(alias);
  }
  return aliases;
}

function rustModuleAliases(file: string): string[] {
  if (!file.endsWith('.rs')) return [];
  const parts = file.replace(/\.rs$/u, '').split('/').filter(Boolean);
  const srcIndex = parts.lastIndexOf('src');
  let moduleParts = srcIndex >= 0 ? parts.slice(srcIndex + 1) : parts;
  const leaf = moduleParts.at(-1);
  if (leaf === 'lib' || leaf === 'main' || leaf === 'mod') moduleParts = moduleParts.slice(0, -1);
  const aliases: string[] = [];
  for (let index = 0; index < moduleParts.length; index += 1) {
    const alias = moduleParts.slice(index).join('::');
    if (alias) aliases.push(alias);
  }
  return aliases;
}

function normalizeRustModule(module: string): string {
  return module
    .replace(/^::/u, '')
    .replace(/^(?:crate|self)::/u, '')
    .replace(/^(?:super::)+/u, '');
}

function relativePythonModule(fromFile: string, module: string): string | null {
  const dots = /^\.+/u.exec(module)?.[0].length ?? 0;
  if (!dots) return module;
  const suffix = module.slice(dots);
  const base = fromFile.replace(/\.py$/u, '').split('/');
  if (base.at(-1) === '__init__') base.pop();
  else base.pop();
  const keep = base.length - Math.max(0, dots - 1);
  if (keep < 0) return null;
  return [...base.slice(0, keep), ...suffix.split('.').filter(Boolean)].join('.');
}

function resolvePolyglotModules(input: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  fileNodes: Map<string, GraphNode>;
}): void {
  const moduleFiles = new Map<string, Set<string>>();
  const symbolsByQualifiedName = new Map<string, GraphNode[]>();
  const symbolsByFile = new Map<string, Map<string, GraphNode[]>>();
  const pythonImportBindingsByFile = new Map<string, Set<string>>();
  const moduleNodes = new Map<string, GraphNode>();
  const declarationNodes: GraphNode[] = [];

  const addModuleFile = (language: string, module: string, file: string): void => {
    const key = `${language}:${module}`;
    const files = moduleFiles.get(key) ?? new Set<string>();
    files.add(file);
    moduleFiles.set(key, files);
  };

  for (const node of input.nodes) {
    if (!node.sourceId.startsWith('repo:')) continue;
    const file = node.sourceId.slice('repo:'.length);
    if (node.kind === 'import-binding' && node.name
      && polyglotImportValue(node.value) && node.value.language === 'python') {
      const entries = pythonImportBindingsByFile.get(file) ?? new Set<string>();
      entries.add(node.name);
      pythonImportBindingsByFile.set(file, entries);
    }
    if (!polyglotSymbolValue(node.value)) continue;
    const value = node.value;
    if ((node.kind === 'namespace' || node.kind === 'package') && value.qualifiedName) {
      addModuleFile(value.language, value.qualifiedName, file);
      declarationNodes.push(node);
    }
    if (node.name && value.qualifiedName && !['namespace', 'package', 'import-binding'].includes(node.kind)) {
      const qualifiedKey = `${value.language}:${value.qualifiedName}`;
      const qualified = symbolsByQualifiedName.get(qualifiedKey) ?? [];
      qualified.push(node);
      symbolsByQualifiedName.set(qualifiedKey, qualified);
      const byName = symbolsByFile.get(file) ?? new Map<string, GraphNode[]>();
      const named = byName.get(node.name) ?? [];
      named.push(node);
      byName.set(node.name, named);
      symbolsByFile.set(file, byName);
    }
  }

  for (const file of input.fileNodes.keys()) {
    if (!file.endsWith('.py')) continue;
    for (const alias of pythonModuleAliases(file)) addModuleFile('python', alias, file);
  }
  for (const file of input.fileNodes.keys()) {
    if (!file.endsWith('.go')) continue;
    for (const alias of goModuleAliases(file)) addModuleFile('go', alias, file);
  }
  for (const file of input.fileNodes.keys()) {
    if (!file.endsWith('.rs')) continue;
    for (const alias of rustModuleAliases(file)) addModuleFile('rust', alias, file);
  }

  const moduleNode = (language: string, module: string): GraphNode => {
    const key = `${language}:${module}`;
    const existing = moduleNodes.get(key);
    if (existing) return existing;
    const localFiles = [...(moduleFiles.get(key) ?? [])].sort();
    const created = observation({
      id: `module:${key}`,
      sourceId: 'repository',
      kind: 'module',
      locator: `${language}:${module}`,
      name: module,
      field: 'module',
      value: { language, module, localSource: localFiles.length > 0 },
      tags: [language, 'module', ...(localFiles.length ? ['local-source'] : ['source-unavailable'])],
      layer: 'structural',
      checkpoint: false,
    });
    moduleNodes.set(key, created);
    input.nodes.push(created);
    for (const file of localFiles) {
      const target = input.fileNodes.get(file);
      if (!target) continue;
      input.edges.push(resolution({
        from: created.id,
        to: target.id,
        kind: 'implemented-by',
        strategy: 'module-declaration',
        confidence: 1,
        status: 'resolved',
        evidence: [file],
        layer: 'structural',
        checkpoint: false,
      }));
    }
    return created;
  };

  for (const declaration of declarationNodes) {
    const value = declaration.value as PolyglotSymbolValue;
    if (!value.qualifiedName) continue;
    const module = moduleNode(value.language, value.qualifiedName);
    const file = input.fileNodes.get(declaration.sourceId.slice('repo:'.length));
    if (!file) continue;
    input.edges.push(resolution({
      from: file.id,
      to: module.id,
      kind: 'declares-module',
      strategy: 'syntax',
      confidence: 1,
      status: 'resolved',
      evidence: [declaration.locator],
      layer: 'structural',
      checkpoint: false,
    }));
  }

  for (const binding of input.nodes.filter(node => node.kind === 'import-binding' && polyglotImportValue(node.value))) {
    const value = binding.value as PolyglotImportValue;
    const fromFile = binding.sourceId.startsWith('repo:') ? binding.sourceId.slice('repo:'.length) : null;
    const from = fromFile ? input.fileNodes.get(fromFile) : null;
    if (!from || !fromFile) continue;

    let moduleName = value.module;
    let targetFiles: string[] = [];
    let exactCandidates: GraphNode[] = [];
    let pythonSubmoduleFile: string | null = null;

    if (value.language === 'python') {
      const resolvedModule = value.relative ? relativePythonModule(fromFile, value.module) : value.module;
      if (resolvedModule) {
        moduleName = resolvedModule;
        targetFiles = [...(moduleFiles.get(`python:${resolvedModule}`) ?? [])].sort();
      }
      if (value.imported !== '*') {
        exactCandidates = targetFiles.flatMap(file => symbolsByFile.get(file)?.get(value.imported) ?? []);
      }
      // "from package import submodule": the immediate package must have a
      // unique checked-in __init__.py, and the named child must map to one
      // exact checked-in Python module. An explicit package declaration/import
      // of the name or __getattr__ can change binding meaning; do not guess.
      if (value.mode === 'symbol' && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value.imported)
        && exactCandidates.length === 0 && targetFiles.length === 1) {
        const packageFile = targetFiles[0]!;
        if (packageFile.endsWith('/__init__.py')
          && !(symbolsByFile.get(packageFile)?.get('__getattr__')?.length)
          && !(pythonImportBindingsByFile.get(packageFile)?.has(value.imported))) {
          const directory = path.posix.dirname(packageFile);
          const namedModule = moduleName + '.' + value.imported;
          const moduleSourceFiles = [...(moduleFiles.get('python:' + namedModule) ?? [])].sort();
          if (moduleSourceFiles.length === 1 && [
            path.posix.join(directory, value.imported + '.py'),
            path.posix.join(directory, value.imported, '__init__.py'),
          ].includes(moduleSourceFiles[0]!)) {
            pythonSubmoduleFile = moduleSourceFiles[0]!;
          }
        }
      }
    } else if (value.language === 'java') {
      if (value.mode === 'static') {
        const member = symbolsByQualifiedName.get(`java:${value.module}.${value.imported}`) ?? [];
        const type = symbolsByQualifiedName.get(`java:${value.module}`) ?? [];
        exactCandidates = member.length ? member : type;
        moduleName = value.module.split('.').slice(0, -1).join('.') || value.module;
      } else if (value.imported !== '*') {
        exactCandidates = symbolsByQualifiedName.get(`java:${value.module}.${value.imported}`) ?? [];
      }
      targetFiles = [...(moduleFiles.get(`java:${moduleName}`) ?? [])].sort();
    } else if (value.language === 'go') {
      const parts = value.module.split('/').filter(Boolean);
      for (let index = 0; index < Math.max(0, parts.length - 1); index += 1) {
        const alias = parts.slice(index).join('/');
        const localFiles = [...(moduleFiles.get(`go:${alias}`) ?? [])].sort();
        if (!localFiles.length) continue;
        moduleName = alias;
        targetFiles = localFiles;
        break;
      }
    } else if (value.language === 'rust') {
      moduleName = normalizeRustModule(value.module);
      targetFiles = [...(moduleFiles.get(`rust:${moduleName}`) ?? [])].sort();
      if (value.imported !== '*' && targetFiles.length) {
        exactCandidates = targetFiles.flatMap(file => symbolsByFile.get(file)?.get(value.imported) ?? []);
      }
    } else {
      if (value.mode === 'symbol' || value.mode === 'static') {
        exactCandidates = symbolsByQualifiedName.get(`csharp:${value.module}`) ?? [];
        if (exactCandidates.length === 1) {
          const qualified = (exactCandidates[0]!.value as PolyglotSymbolValue).qualifiedName!;
          moduleName = qualified.split('.').slice(0, -1).join('.') || value.module;
        }
      }
      targetFiles = [...(moduleFiles.get(`csharp:${moduleName}`) ?? [])].sort();
    }

    const module = moduleNode(value.language, moduleName);
    const pythonSubmodule = pythonSubmoduleFile
      ? moduleNode('python', moduleName + '.' + value.imported) : null;
    for (const [source, kind] of [[from.id, 'imports'], [binding.id, 'targets-module']] as const) input.edges.push(resolution({
      from: source,
      to: module.id,
      kind,
      strategy: 'syntax',
      confidence: 1,
      status: 'resolved',
      evidence: [binding.locator],
      layer: 'structural',
      checkpoint: false,
    }));

    const directTargetFiles = exactCandidates.length === 1 && exactCandidates[0]!.sourceId.startsWith('repo:')
      ? [exactCandidates[0]!.sourceId.slice('repo:'.length)]
      : pythonSubmoduleFile && pythonSubmodule
        ? [pythonSubmoduleFile]
        : value.imported === '*' && targetFiles.length === 1
          ? targetFiles
          : [];
    for (const file of directTargetFiles) {
      const target = input.fileNodes.get(file);
      if (!target || target.id === from.id) continue;
      input.edges.push(resolution({
        from: from.id,
        to: target.id,
        kind: 'imports-file',
        strategy: 'module-resolution',
        confidence: 1,
        status: 'resolved',
        evidence: [binding.locator],
        layer: 'structural',
        checkpoint: false,
      }));
    }

    if (exactCandidates.length === 1) input.edges.push(resolution({
      from: binding.id,
      to: exactCandidates[0]!.id,
      kind: 'resolves_to',
      strategy: 'module-resolution',
      confidence: 1,
      status: 'resolved',
      evidence: [binding.locator],
      layer: 'structural',
      checkpoint: false,
    }));
    else if (pythonSubmodule && pythonSubmoduleFile) input.edges.push(resolution({
      from: binding.id,
      to: pythonSubmodule.id,
      kind: 'resolves_to',
      strategy: 'module-resolution',
      confidence: 1,
      status: 'resolved',
      evidence: [binding.locator, pythonSubmoduleFile,
        'Tracked unique Python package submodule; static import path only, not runtime execution'],
      layer: 'structural',
      checkpoint: false,
    }));
    else if (exactCandidates.length > 1 || (targetFiles.length > 0 && value.imported !== '*')) input.edges.push(resolution({
      from: binding.id,
      to: null,
      kind: 'resolves_to',
      strategy: 'module-resolution',
      confidence: null,
      status: 'unresolved',
      evidence: [binding.locator, exactCandidates.length > 1 ? `ambiguous import has ${exactCandidates.length} declarations` : 'imported symbol is unavailable in resolved local module'],
      layer: 'structural',
      checkpoint: false,
    }));
  }
}

function resolveUnityReverseUsage(input: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  fileNodes: Map<string, GraphNode>;
}): void {
  const additions: GraphEdge[] = [];

  for (const edge of input.edges) {
    if (edge.kind !== 'uses-script' || edge.status !== 'resolved' || !edge.from || !edge.to || !edge.to.startsWith('file:')) continue;

    const scriptPath = edge.to.slice('file:'.length);
    const source = input.nodes.find(node => node.id === edge.from);
    const assetPath = source?.sourceId.startsWith('repo:')
      ? source.sourceId.slice('repo:'.length)
      : null;

    const assetFile = assetPath ? input.fileNodes.get(assetPath) : null;
    const scriptFile = input.fileNodes.get(scriptPath);
    if (!assetFile || !scriptFile || assetFile.id === scriptFile.id) continue;

    additions.push(resolution({
      from: scriptFile.id,
      to: assetFile.id,
      kind: 'used-by-unity-asset',
      strategy: 'unity-guid-reverse',
      confidence: 1,
      status: 'resolved',
      evidence: edge.evidence,
      evidenceIds: edge.evidenceIds ?? [],
      layer: 'structural',
      checkpoint: false,
    }));

    const stem = path.basename(scriptPath, path.extname(scriptPath));
    const primaryTypes = input.nodes.filter(node =>
      node.sourceId === `repo:${scriptPath}`
      && node.kind === 'class'
      && node.name === stem
    );

    if (primaryTypes.length === 1) {
      additions.push(resolution({
        from: primaryTypes[0]!.id,
        to: assetFile.id,
        kind: 'used-by-unity-asset',
        strategy: 'unity-guid-reverse',
        confidence: 1,
        status: 'resolved',
        evidence: edge.evidence,
        evidenceIds: edge.evidenceIds ?? [],
        layer: 'structural',
        checkpoint: false,
      }));
    }
  }

  input.edges.push(...additions);
}

function featureForFile(relative: string): string | null {
  const match = /^(?:src\/)?features\/([^/]+)(?:\/|$)/u.exec(relative);
  return match ? match[1]! : null;
}

function routeFromFile(relative: string): { kind: 'api' | 'route'; id: string; route: string } | null {
  const normalized = relative.replace(/\\/g, '/');
  const match = /^(?:src\/)?app\/(.*?)(?:\/)?(page|route)\.(?:[cm]?[jt]sx?)$/u.exec(normalized);
  if (!match) return null;
  const raw = match[1] ?? '';
  const segments = raw.split('/').filter(segment => segment && !/^\(.+\)$/u.test(segment));
  const route = `/${segments.join('/')}`.replace(/\/$/u, '') || '/';
  const kind = match[2] === 'route' && segments[0] === 'api' ? 'api' : 'route';
  return { kind, id: `${kind}:${route}`, route };
}

function evidenceForFile(relative: string, reason: string): EvidenceRecord {
  return evidenceRecord({ sourceId: `repo:${relative}`, kind: 'repository-evidence', locator: relative, message: reason });
}

async function crossFileTypeScriptGraph(
  root: string,
  sourceTexts: Map<string, string>,
  graphNodes: GraphNode[],
  graphEdges: GraphEdge[],
  fileNodes: Map<string, GraphNode>,
  projectOptions: ReadonlyMap<string, readonly ts.CompilerOptions[]>,
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[]; moduleInfos: Map<string, ModuleInfo> }> {
  const symbolsByFile = new Map<string, Map<string, GraphNode[]>>();
  const graphNodeById = new Map(graphNodes.map(node => [node.id, node]));
  for (const node of graphNodes) {
    if (!SYMBOL_KINDS.has(node.kind) || !node.name || !node.sourceId.startsWith('repo:')) continue;
    const file = node.sourceId.slice('repo:'.length);
    const byName = symbolsByFile.get(file) ?? new Map<string, GraphNode[]>();
    const bucket = byName.get(node.name) ?? [];
    bucket.push(node);
    byName.set(node.name, bucket);
    symbolsByFile.set(file, byName);
  }

  const moduleInfos = new Map<string, ModuleInfo>();
  const addedNodes: GraphNode[] = [];
  const addedEdges: GraphEdge[] = [];

  const resolveTargetFile = (fromFile: string, specifier: string): string | null => {
    const options = projectOptions.get(fromFile) ?? [loadCompilerOptions(root)];
    const results = options.map(option => ts.resolveModuleName(specifier, path.join(root, fromFile), option, ts.sys).resolvedModule?.resolvedFileName);
    if (results.some(result => !result)) return null;
    const unique = [...new Set(results.map(result => path.resolve(result!)))];
    if (unique.length !== 1) return null;
    const relative = repositoryPath(root, unique[0]!);
    if (!relative) return null;
    if (fileNodes.has(relative)) return relative;
    if (relative.endsWith('.d.ts')) {
      const withoutDeclaration = relative.slice(0, -5);
      for (const ext of CODE_EXTENSIONS) if (fileNodes.has(`${withoutDeclaration}${ext}`)) return `${withoutDeclaration}${ext}`;
    }
    return null;
  };

  for (const [relative, text] of sourceTexts) {
    const sourceFile = ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true, scriptKindFor(relative));
    const imports = new Map<string, ModuleBinding>();
    const importedSpecifiers: string[] = [];
    const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const fromFile = fileNodes.get(relative);

    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
        const module = statement.moduleSpecifier.text;
        importedSpecifiers.push(module);
        const targetFile = resolveTargetFile(relative, module);
        const targetFileNode = targetFile ? fileNodes.get(targetFile) : null;
        if (fromFile && targetFileNode) addedEdges.push(resolution({
          from: fromFile.id,
          to: targetFileNode.id,
          kind: 'imports',
          strategy: 'module-resolution',
          confidence: 1,
          status: 'resolved',
          evidence: [`${relative}:${lineOf(statement)}`],
          layer: 'structural',
          checkpoint: false,
        }));
        const clause = statement.importClause;
        const bindings: Array<{ local: string; imported: string }> = [];
        if (clause?.name) bindings.push({ local: clause.name.text, imported: 'default' });
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) bindings.push({ local: element.name.text, imported: element.propertyName?.text ?? element.name.text });
        } else if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          bindings.push({ local: clause.namedBindings.name.text, imported: '*' });
        }
        for (const binding of bindings) {
          const bindingNode = observation({
            id: `import:${relative}#${binding.local}@${module}`,
            sourceId: `repo:${relative}`,
            kind: 'import-binding',
            locator: `${relative}:${lineOf(statement)}:import:${binding.local}`,
            name: binding.local,
            field: 'import',
            value: { module, imported: binding.imported, targetFile },
            layer: 'structural',
            checkpoint: false,
          });
          addedNodes.push(bindingNode);
          if (fromFile) addedEdges.push(containsEdge(fromFile, bindingNode, relative));
          imports.set(binding.local, { ...binding, module, targetFile, line: lineOf(statement), bindingNode });
        }
      }

      if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
        const targetFile = resolveTargetFile(relative, statement.moduleSpecifier.text);
        if (!targetFile) continue;
        const targetFileNode = fileNodes.get(targetFile);
        if (fromFile && targetFileNode) addedEdges.push(resolution({
          from: fromFile.id,
          to: targetFileNode.id,
          kind: 'reexports',
          strategy: 'module-resolution',
          confidence: 1,
          status: 'resolved',
          evidence: [`${relative}:${lineOf(statement)}`],
          layer: 'structural',
          checkpoint: false,
        }));

      }
    }

    const visitDynamicImports = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!)) {
        const module = node.arguments[0]!.text;
        importedSpecifiers.push(module);
        const targetFile = resolveTargetFile(relative, module);
        const targetFileNode = targetFile ? fileNodes.get(targetFile) : null;
        if (fromFile && targetFileNode) addedEdges.push(resolution({
          from: fromFile.id,
          to: targetFileNode.id,
          kind: 'imports',
          strategy: 'dynamic-module-resolution',
          confidence: 1,
          status: 'resolved',
          evidence: [relative + ':' + lineOf(node)],
          layer: 'structural',
          checkpoint: false,
        }));
      }
      ts.forEachChild(node, visitDynamicImports);
    };
    visitDynamicImports(sourceFile);
    moduleInfos.set(relative, { sourceFile, imports, importedSpecifiers });
  }

  const bindingNameContains = (name: ts.BindingName, value: string): boolean => ts.isIdentifier(name)
    ? name.text === value
    : name.elements.some(element => ts.isBindingElement(element) && bindingNameContains(element.name, value));
  const scopeDeclares = (scope: ts.Node, value: string): boolean => {
    if (ts.isFunctionLike(scope) && (scope.parameters.some(parameter => bindingNameContains(parameter.name, value))
      || (ts.isFunctionExpression(scope) && scope.name?.text === value))) return true;
    if (ts.isCatchClause(scope) && scope.variableDeclaration && bindingNameContains(scope.variableDeclaration.name, value)) return true;
    if ((ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope))) {
      const initializer = scope.initializer;
      if (initializer && ts.isVariableDeclarationList(initializer)
        && initializer.declarations.some(declaration => bindingNameContains(declaration.name, value))) return true;
    }
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isCaseBlock(scope) && !ts.isModuleBlock(scope)) return false;
    const statements: readonly ts.Statement[] = ts.isCaseBlock(scope)
      ? scope.clauses.flatMap(clause => [...clause.statements])
      : scope.statements;
    return statements.some(statement => {
      if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(declaration => bindingNameContains(declaration.name, value));
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === value) return true;
      return false;
    });
  };
  const functionHasNestedVar = (scope: ts.SignatureDeclaration, value: string): boolean => {
    let found = false;
    const inspect = (node: ts.Node): void => {
      if (found || (ts.isFunctionLike(node) && node !== scope)) return;
      if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0
        && node.declarations.some(declaration => bindingNameContains(declaration.name, value))) found = true;
      ts.forEachChild(node, inspect);
    };
    if ('body' in scope && scope.body) inspect(scope.body);
    return found;
  };
  const isShadowed = (reference: ts.Identifier, value: string, stopAt: ts.Node): boolean => {
    let current: ts.Node | undefined = reference.parent;
    while (current && current !== stopAt) {
      if (scopeDeclares(current, value)) return true;
      if (ts.isFunctionLike(current) && functionHasNestedVar(current, value)) return true;
      current = current.parent;
    }
    return false;
  };

  // Use the actual compiler's binding for the precise call occurrence. A
  // same-name export or a hand-written shadowing check is not a binding.
  const compilerTargets = new Map<string, Set<string>>();
  for (const edge of graphEdges) {
    if (edge.kind !== 'resolves_to' || edge.strategy !== TYPESCRIPT_COMPILER_LENS || edge.status !== 'resolved' || !edge.from || !edge.to) continue;
    const targets = compilerTargets.get(edge.from) ?? new Set<string>(); targets.add(edge.to); compilerTargets.set(edge.from, targets);
  }
  const sitesBySpan = new Map<string, GraphNode>();
  for (const item of graphNodes) {
    if (item.kind !== 'call-reference' || !item.sourceId.startsWith('repo:') || !item.value || typeof item.value !== 'object') continue;
    const value = item.value as { language?: string; sourceOffset?: number; sourceEnd?: number };
    if (value.language === 'typescript' && typeof value.sourceOffset === 'number' && typeof value.sourceEnd === 'number')
      sitesBySpan.set([item.sourceId.slice(5), value.sourceOffset, value.sourceEnd].join('\0'), item);
  }
  const importedCallTarget = (info: ModuleInfo, expression: ts.LeftHandSideExpression): GraphNode | null => {
    const call = expression.parent;
    if (!ts.isCallExpression(call) || call.expression !== expression) return null;
    const site = sitesBySpan.get([info.sourceFile.fileName, call.getStart(info.sourceFile), call.getEnd()].join('\0'));
    const targets = site ? compilerTargets.get(site.id) : undefined;
    return targets?.size === 1 ? graphNodeById.get([...targets][0]!) ?? null : null;
  };

  const staticPropertyName = (property: ts.ObjectLiteralElementLike): string | null => {
    if (ts.isShorthandPropertyAssignment(property)) return property.name.text;
    if (!ts.isPropertyAssignment(property) && !ts.isMethodDeclaration(property)) return null;
    return ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)
      ? property.name.text
      : null;
  };
  const spreadMayDefine = (expression: ts.Expression, name: string): boolean => {
    if (ts.isParenthesizedExpression(expression)) return spreadMayDefine(expression.expression, name);
    if (ts.isConditionalExpression(expression)) return spreadMayDefine(expression.whenTrue, name) || spreadMayDefine(expression.whenFalse, name);
    if (!ts.isObjectLiteralExpression(expression)) return true;
    return expression.properties.some(property => ts.isSpreadAssignment(property)
      ? spreadMayDefine(property.expression, name)
      : staticPropertyName(property) === name || staticPropertyName(property) === null);
  };
  const effectiveObjectProperties = (object: ts.ObjectLiteralExpression): Array<{ property: ts.ObjectLiteralElementLike; name: string; uncertain: boolean }> => {
    const result: Array<{ property: ts.ObjectLiteralElementLike; name: string; uncertain: boolean }> = [];
    for (let index = 0; index < object.properties.length; index += 1) {
      const property = object.properties[index]!;
      const name = staticPropertyName(property);
      if (!name) continue;
      const later = object.properties.slice(index + 1);
      if (later.some(candidate => staticPropertyName(candidate) === name)) continue;
      result.push({
        property,
        name,
        uncertain: later.some(candidate => ts.isSpreadAssignment(candidate)
          ? spreadMayDefine(candidate.expression, name)
          : staticPropertyName(candidate) === null),
      });
    }
    return result;
  };

  const resolvedCallsByOwnerAndEvidence = new Map<string, GraphNode[]>();
  for (const edge of graphEdges) {
    if (edge.kind !== 'calls' || edge.strategy !== TYPESCRIPT_COMPILER_LENS || edge.status !== 'resolved' || !edge.from || !edge.to) continue;
    const target = graphNodeById.get(edge.to);
    if (!target) continue;
    for (const evidence of edge.evidence ?? []) {
      const key = `${edge.from}\0${evidence}`;
      const targets = resolvedCallsByOwnerAndEvidence.get(key) ?? [];
      targets.push(target);
      resolvedCallsByOwnerAndEvidence.set(key, targets);
    }
  }

  const resolvedLocalCallTarget = (owner: GraphNode, expression: ts.LeftHandSideExpression, relative: string, line: number): GraphNode | null => {
    if (!ts.isIdentifier(expression)) return null;
    const candidates = (resolvedCallsByOwnerAndEvidence.get(`${owner.id}\0${relative}:${line}`) ?? [])
      .filter(node => node.name === expression.text);
    return candidates.length === 1 ? candidates[0]! : null;
  };

  const functionLikeCache = new Map<string, ts.FunctionLikeDeclaration | null>();
  const functionLikeFor = (target: GraphNode): ts.FunctionLikeDeclaration | null => {
    if (functionLikeCache.has(target.id)) return functionLikeCache.get(target.id)!;
    if (!target.sourceId.startsWith('repo:') || !target.name) return null;
    const file = target.sourceId.slice('repo:'.length);
    const info = moduleInfos.get(file);
    if (!info) return null;
    const targetLine = Number(/:(\d+)(?::|$)/u.exec(target.locator)?.[1] ?? -1);
    let match: ts.FunctionLikeDeclaration | null = null;
    const lineOf = (node: ts.Node) => info.sourceFile.getLineAndCharacterOfPosition(node.getStart(info.sourceFile)).line + 1;
    const inspect = (node: ts.Node): void => {
      if (match) return;
      if (ts.isFunctionDeclaration(node) && node.name?.text === target.name && lineOf(node) === targetLine) match = node;
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === target.name && lineOf(node) === targetLine) {
        const initializer = node.initializer;
        if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) match = initializer;
      }
      if (!match) ts.forEachChild(node, inspect);
    };
    inspect(info.sourceFile);
    functionLikeCache.set(target.id, match);
    return match;
  };

  type CallbackBehavior = 'invoked' | 'not-invoked' | 'unresolved';
  const callbackBehaviorCache = new Map<string, CallbackBehavior>();
  const callbackBehavior = (target: GraphNode, parameterIndex: number, property: string | null, seen = new Set<string>()): CallbackBehavior => {
    const key = `${target.id}:${parameterIndex}:${property}`;
    const cached = callbackBehaviorCache.get(key);
    if (cached) return cached;
    if (seen.has(key)) return 'unresolved';
    seen.add(key);
    const wrapper = functionLikeFor(target);
    if (!wrapper?.body || !target.sourceId.startsWith('repo:')) return 'unresolved';
    const parameter = wrapper.parameters[parameterIndex];
    if (!parameter || parameter.initializer || parameter.dotDotDotToken) return 'unresolved';
    let boundName: ts.Identifier;
    if (property === null && ts.isIdentifier(parameter.name)) boundName = parameter.name;
    else if (property !== null && ts.isObjectBindingPattern(parameter.name)) {
      if (parameter.name.elements.some(element => element.propertyName && ts.isComputedPropertyName(element.propertyName))) return 'unresolved';
      const bindings = parameter.name.elements.filter(element => {
        const external = element.propertyName && (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName) || ts.isNumericLiteral(element.propertyName))
          ? element.propertyName.text : ts.isIdentifier(element.name) ? element.name.text : '';
        return external === property;
      });
      const bound = bindings[0];
      if (bindings.length !== 1 || !bound || !ts.isIdentifier(bound.name) || bound.initializer) return 'unresolved';
      boundName = bound.name;
    } else return 'unresolved';
    const local = boundName.text;
    const file = target.sourceId.slice('repo:'.length);
    const info = moduleInfos.get(file)!;
    let directlyInvoked = false;
    let ambiguous = false;
    const forwarded: CallbackBehavior[] = [];
    const adapterBehavior = (adapter: ts.ArrowFunction | ts.FunctionExpression): CallbackBehavior => {
      let invoked = false;
      let uncertain = false;
      const initializerCaptures = (initializer: ts.Expression): boolean => {
        let captures = false;
        const inspectInitializer = (node: ts.Node): void => {
          if (captures) return;
          if (ts.isIdentifier(node) && node.text === local && !isShadowed(node, local, wrapper)) captures = true;
          ts.forEachChild(node, inspectInitializer);
        };
        inspectInitializer(initializer);
        return captures;
      };
      if (adapter.parameters.some(parameter => parameter.initializer && initializerCaptures(parameter.initializer))) uncertain = true;
      const inspectAdapter = (node: ts.Node): void => {
        if (ts.isFunctionLike(node) && node !== adapter) {
          let captures = false;
          const inspectCapture = (nested: ts.Node): void => {
            if (captures) return;
            if (ts.isIdentifier(nested) && nested.text === local && !isShadowed(nested, local, wrapper)) captures = true;
            ts.forEachChild(nested, inspectCapture);
          };
          const nestedBody = 'body' in node ? node.body as ts.ConciseBody | undefined : undefined;
          if (nestedBody) inspectCapture(nestedBody);
          if (captures) uncertain = true;
          return;
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === local
          && !isShadowed(node.expression, local, wrapper)) invoked = true;
        if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && node.left.text === local
          && !isShadowed(node.left, local, wrapper)
          && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) uncertain = true;
        if (ts.isIdentifier(node) && node.text === local
          && !isShadowed(node, local, wrapper)
          && !(ts.isCallExpression(node.parent) && node.parent.expression === node)
          && !(ts.isBinaryExpression(node.parent) && node.parent.left === node)) uncertain = true;
        ts.forEachChild(node, inspectAdapter);
      };
      inspectAdapter(adapter.body);
      return uncertain ? 'unresolved' : invoked ? 'invoked' : 'not-invoked';
    };
    const inspect = (node: ts.Node): void => {
      if (ts.isFunctionLike(node) && node !== wrapper) {
        const property = node.parent;
        const object = ts.isPropertyAssignment(property) && property.initializer === node && ts.isObjectLiteralExpression(property.parent)
          ? property.parent
          : null;
        const forwardingCall = object && ts.isCallExpression(object.parent) ? object.parent : null;
        const forwardingTarget = forwardingCall
          ? importedCallTarget(info, forwardingCall.expression)
            ?? resolvedLocalCallTarget(target, forwardingCall.expression, file, info.sourceFile.getLineAndCharacterOfPosition(forwardingCall.getStart(info.sourceFile)).line + 1)
          : null;
        if (forwardingTarget) return;
        let captures = false;
        const inspectCapture = (nested: ts.Node): void => {
          if (captures) return;
          if (ts.isIdentifier(nested) && nested.text === local && !isShadowed(nested, local, wrapper)) captures = true;
          ts.forEachChild(nested, inspectCapture);
        };
        const nestedBody = 'body' in node ? node.body as ts.ConciseBody | undefined : undefined;
        if (nestedBody) inspectCapture(nestedBody);
        if (captures) ambiguous = true;
        return;
      }
      const isPropertyName = (ts.isPropertyAssignment(node.parent) || ts.isMethodDeclaration(node.parent)) && node.parent.name === node;
      if (ts.isIdentifier(node) && node.text === local && node !== boundName && !isPropertyName && !isShadowed(node, local, wrapper)) {
        const directCallee = ts.isCallExpression(node.parent) && node.parent.expression === node;
        const forwardedProperty = ((ts.isPropertyAssignment(node.parent) && node.parent.initializer === node)
          || (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node))
          && ts.isObjectLiteralExpression(node.parent.parent) && ts.isCallExpression(node.parent.parent.parent)
          && Boolean(importedCallTarget(info, node.parent.parent.parent.expression));
        const forwardedArgument = ts.isCallExpression(node.parent) && node.parent.arguments.includes(node)
          && Boolean(importedCallTarget(info, node.parent.expression)
            ?? resolvedLocalCallTarget(target, node.parent.expression, file, info.sourceFile.getLineAndCharacterOfPosition(node.parent.getStart(info.sourceFile)).line + 1));
        if (!directCallee && !forwardedProperty && !forwardedArgument) ambiguous = true;
      }
      if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && node.left.text === local
        && !isShadowed(node.left, local, wrapper)
        && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ambiguous = true;
      if (ts.isReturnStatement(node) && node.expression && ts.isIdentifier(node.expression) && node.expression.text === local
        && !isShadowed(node.expression, local, wrapper)) ambiguous = true;
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression) && node.expression.text === local && !isShadowed(node.expression, local, wrapper)) directlyInvoked = true;
        const forwardedTarget = importedCallTarget(info, node.expression)
          ?? resolvedLocalCallTarget(target, node.expression, file, info.sourceFile.getLineAndCharacterOfPosition(node.getStart(info.sourceFile)).line + 1);
        for (const [argumentIndex, argument] of node.arguments.entries()) {
          if (!ts.isObjectLiteralExpression(argument)) {
            if (ts.isIdentifier(argument) && argument.text === local && !isShadowed(argument, local, wrapper)) {
              if (!forwardedTarget) ambiguous = true;
              else forwarded.push(callbackBehavior(forwardedTarget, argumentIndex, null, new Set(seen)));
            }
            continue;
          }
          for (const { property: item, name: forwardedProperty, uncertain } of effectiveObjectProperties(argument)) {
            if (ts.isPropertyAssignment(item) && (ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer))) {
              const downstream = forwardedTarget
                ? callbackBehavior(forwardedTarget, argumentIndex, forwardedProperty, new Set(seen))
                : 'unresolved';
              const adapter = adapterBehavior(item.initializer);
              forwarded.push(uncertain ? 'unresolved' : downstream === 'invoked' ? adapter : downstream === 'unresolved' ? 'unresolved' : 'not-invoked');
              continue;
            }
            const forwardsLocal = ts.isPropertyAssignment(item) && ts.isIdentifier(item.initializer) && item.initializer.text === local
              && !isShadowed(item.initializer, local, wrapper)
              || ts.isShorthandPropertyAssignment(item) && item.name.text === local && !isShadowed(item.name, local, wrapper);
            if (!forwardsLocal) continue;
            if (uncertain || !forwardedTarget) ambiguous = true;
            else forwarded.push(callbackBehavior(forwardedTarget, argumentIndex, forwardedProperty, new Set(seen)));
          }
        }
      }
      ts.forEachChild(node, inspect);
    };
    inspect(wrapper.body);
    const result = ambiguous || forwarded.includes('unresolved')
      ? 'unresolved'
      : directlyInvoked || forwarded.includes('invoked') ? 'invoked' : 'not-invoked';
    callbackBehaviorCache.set(key, result);
    return result;
  };

  const unwrapValue = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    while (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current) || ts.isAsExpression(current)
      || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current)) current = current.expression;
    return current;
  };
  const returnedExpression = (target: GraphNode): { info: ModuleInfo; expression: ts.Expression; wrapper: ts.FunctionLikeDeclaration } | null => {
    const wrapper = functionLikeFor(target);
    if (!wrapper?.body || !target.sourceId.startsWith('repo:')) return null;
    const info = moduleInfos.get(target.sourceId.slice('repo:'.length));
    if (!info) return null;
    if (!ts.isBlock(wrapper.body)) return { info, expression: wrapper.body, wrapper };
    const returns: ts.Expression[] = [];
    const inspect = (node: ts.Node): void => {
      if (ts.isFunctionLike(node) && node !== wrapper) return;
      if (ts.isReturnStatement(node) && node.expression) returns.push(node.expression);
      ts.forEachChild(node, inspect);
    };
    inspect(wrapper.body);
    return returns.length === 1 && returns[0]!.parent.parent === wrapper.body ? { info, expression: returns[0]!, wrapper } : null;
  };
  const enclosingFunctionLike = (node: ts.Node): ts.FunctionLikeDeclaration | null => {
    let current: ts.Node | undefined = node;
    while (current && !ts.isSourceFile(current)) {
      if (ts.isFunctionLike(current) && 'body' in current) return current as ts.FunctionLikeDeclaration;
      current = current.parent;
    }
    return null;
  };
  const declarationsInScope = (scope: ts.Node, name: string): ts.Declaration[] => {
    const declarations: ts.Declaration[] = [];
    const addBinding = (declaration: ts.VariableDeclaration | ts.ParameterDeclaration): void => {
      if (bindingNameContains(declaration.name, name)) declarations.push(declaration);
    };
    if (ts.isFunctionLike(scope)) {
      scope.parameters.forEach(addBinding);
      if (ts.isFunctionExpression(scope) && scope.name?.text === name) declarations.push(scope);
      const inspectVar = (node: ts.Node): void => {
        if (node !== scope && ts.isFunctionLike(node)) return;
        if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) node.declarations.forEach(addBinding);
        ts.forEachChild(node, inspectVar);
      };
      if ('body' in scope && scope.body) inspectVar(scope.body);
    }
    if (ts.isCatchClause(scope) && scope.variableDeclaration) addBinding(scope.variableDeclaration);
    if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
      const initializer = scope.initializer;
      if (initializer && ts.isVariableDeclarationList(initializer)) initializer.declarations.forEach(addBinding);
    }
    if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseBlock(scope) || ts.isModuleBlock(scope)) {
      const statements: readonly ts.Statement[] = ts.isCaseBlock(scope) ? scope.clauses.flatMap(clause => [...clause.statements]) : scope.statements;
      for (const statement of statements) {
        if (ts.isVariableStatement(statement)) statement.declarationList.declarations.forEach(addBinding);
        else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) declarations.push(statement);
      }
    }
    return declarations;
  };
  const resolveLexicalDeclaration = (reference: ts.Identifier, stopAt: ts.Node): ts.Declaration | null => {
    let current: ts.Node | undefined = reference.parent;
    while (current) {
      const matches = declarationsInScope(current, reference.text);
      if (matches.length) return matches.length === 1 ? matches[0]! : null;
      if (current === stopAt) break;
      current = current.parent;
    }
    return null;
  };
  const bindingUseIsSafe = (
    info: ModuleInfo,
    declaration: ts.VariableDeclaration,
    finalValue: ts.Expression,
    path: string[],
    allowReturn: boolean,
    seen: Set<ts.VariableDeclaration>,
    separatedSiblings = new Set<string>(),
  ): boolean => {
    if (!ts.isIdentifier(declaration.name) || !declaration.initializer || seen.has(declaration)) return false;
    const declarationName = declaration.name.text;
    if (declaration.getStart(info.sourceFile) >= finalValue.getStart(info.sourceFile)) return false;
    seen.add(declaration);
    const root = enclosingFunctionLike(declaration) ?? info.sourceFile;
    let safe = true;
    const assignmentKind = (node: ts.Node): boolean => ts.isBinaryExpression(node.parent) && node.parent.left === node
      && node.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
    const mutationThrough = (node: ts.Expression): boolean => {
      let current: ts.Expression = node;
      while (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current) current = current.parent;
      return assignmentKind(current) || (ts.isPrefixUnaryExpression(current.parent) || ts.isPostfixUnaryExpression(current.parent)) && current.parent.operand === current;
    };
    const aliasDeclaration = (node: ts.Expression): ts.VariableDeclaration | null =>
      ts.isVariableDeclaration(node.parent) && node.parent.initializer === node && ts.isIdentifier(node.parent.name) ? node.parent : null;
    const useSafe = (node: ts.Expression, remainingPath: string[]): boolean => {
      if (mutationThrough(node)) return false;
      if (node === finalValue) return true;
      const alias = aliasDeclaration(node);
      if (alias) return bindingUseIsSafe(info, alias, finalValue, remainingPath, allowReturn, seen, separatedSiblings);
      if (ts.isReturnStatement(node.parent) && node.parent.expression === node) return allowReturn && ts.isFunctionLike(root) && 'body' in root && node.parent.parent === root.body;
      if (ts.isCallExpression(node.parent) && node.parent.arguments.includes(node)) return false;
      return false;
    };
    const inspect = (node: ts.Node): void => {
      if (!safe) return;
      if (ts.isIdentifier(node) && node.text === declarationName && node !== declaration.name
        && resolveLexicalDeclaration(node, root) === declaration) {
        if (enclosingFunctionLike(node) !== enclosingFunctionLike(declaration)) { safe = false; return; }
        if (assignmentKind(node)) { safe = false; return; }
        if (!path.length) { if (!useSafe(node, [])) safe = false; return; }
        let value: ts.Expression = node;
        let matched = true;
        for (const segment of path) {
          if (!ts.isPropertyAccessExpression(value.parent) || value.parent.expression !== value || value.parent.name.text !== segment) { matched = false; break; }
          value = value.parent;
        }
        if (matched) { if (!useSafe(value, [])) safe = false; return; }
        if (ts.isCallExpression(node.parent) && node.parent.arguments.includes(node)) { safe = false; return; }
        if (!ts.isPropertyAccessExpression(node.parent) || node.parent.expression !== node || mutationThrough(node)) { safe = false; return; }
        const sibling = node.parent;
        if (!separatedSiblings.has(sibling.name.text)
          || !(ts.isVoidExpression(sibling.parent)
            || ts.isPropertyAssignment(sibling.parent) && sibling.parent.initializer === sibling)) safe = false;
      }
      ts.forEachChild(node, inspect);
    };
    inspect(root);
    return safe;
  };
  type Separation = 'separated' | 'concrete-interference' | 'unknown';
  const exactObjectSeparation = (info: ModuleInfo, object: ts.ObjectLiteralExpression, targetName: string): Map<string, Separation> => {
    const result = new Map<string, Separation>();
    const properties = object.properties;
    if (properties.some(property => ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)
      || ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property) || ts.isMethodDeclaration(property))) return result;
    const named = properties.map(property => ({ property, name: staticPropertyName(property) }));
    if (named.some(item => !item.name || item.name === '__proto__') || new Set(named.map(item => item.name)).size !== named.length) return result;
    const target = named.find(item => item.name === targetName)?.property;
    if (!target || !ts.isPropertyAssignment(target)) return result;
    const targetValue = unwrapValue(target.initializer);
    const targetBinding = ts.isIdentifier(targetValue) ? resolveLexicalDeclaration(targetValue, enclosingFunctionLike(targetValue) ?? info.sourceFile) : null;
    for (const item of named) {
      if (item.name === targetName || !ts.isPropertyAssignment(item.property)) continue;
      const value = unwrapValue(item.property.initializer);
      const binding = ts.isIdentifier(value) ? resolveLexicalDeclaration(value, enclosingFunctionLike(value) ?? info.sourceFile) : null;
      if (binding && targetBinding && binding === targetBinding) result.set(item.name!, 'concrete-interference');
      else if (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)
        || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword) result.set(item.name!, 'separated');
      else result.set(item.name!, 'unknown');
    }
    return result;
  };
  const freshArrayValue = (info: ModuleInfo, input: ts.Expression, seen = new Set<string>(), scope?: ts.Node): boolean => {
    const expression = unwrapValue(input);
    const key = `${info.sourceFile.fileName}:${expression.pos}:${expression.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (ts.isArrayLiteralExpression(expression)) return true;
    if (ts.isIdentifier(expression)) {
      const root = scope ?? enclosingFunctionLike(expression) ?? info.sourceFile;
      const declaration = resolveLexicalDeclaration(expression, root);
      if (!declaration || !ts.isVariableDeclaration(declaration) || !bindingUseIsSafe(info, declaration, expression, [], ts.isReturnStatement(expression.parent), new Set())) return false;
      return declaration.initializer ? freshArrayValue(info, declaration.initializer, seen, root) : false;
    }
    if (ts.isCallExpression(expression)) {
      const target = importedCallTarget(info, expression.expression);
      const returned = target ? returnedExpression(target) : null;
      return returned ? freshArrayValue(returned.info, returned.expression, seen, returned.wrapper) : false;
    }
    if (ts.isPropertyAccessExpression(expression)) {
      const object = unwrapValue(expression.expression);
      let objectInfo = info;
      let objectScope = scope;
      let objectValue: ts.Expression | null = object;
      let objectDeclaration: ts.VariableDeclaration | null = null;
      if (ts.isIdentifier(object)) {
        const root = scope ?? enclosingFunctionLike(object) ?? info.sourceFile;
        const declaration = resolveLexicalDeclaration(object, root);
        if (!declaration || !ts.isVariableDeclaration(declaration)) return false;
        objectDeclaration = declaration;
        objectValue = declaration.initializer ?? null;
      }
      if (objectValue) objectValue = unwrapValue(objectValue);
      if (objectValue && ts.isCallExpression(objectValue)) {
        const target = importedCallTarget(objectInfo, objectValue.expression);
        const returned = target ? returnedExpression(target) : null;
        if (!returned) return false;
        objectInfo = returned.info;
        objectScope = returned.wrapper;
        objectValue = unwrapValue(returned.expression);
      }
      if (!objectValue || !ts.isObjectLiteralExpression(objectValue)) return false;
      if (objectValue.properties.some(property => ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)
        || ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property) || ts.isMethodDeclaration(property))) return false;
      const properties = objectValue.properties.filter(property => staticPropertyName(property) === expression.name.text);
      if (properties.length !== 1 || !ts.isPropertyAssignment(properties[0]!)) return false;
      const separation = exactObjectSeparation(objectInfo, objectValue, expression.name.text);
      const separatedSiblings = new Set([...separation].filter(([, status]) => status === 'separated').map(([name]) => name));
      if (objectDeclaration && !bindingUseIsSafe(info, objectDeclaration, expression, [expression.name.text], false, new Set(), separatedSiblings)) return false;
      return freshArrayValue(objectInfo, properties[0]!.initializer, seen, objectScope);
    }
    return false;
  };

  for (const [relative, info] of moduleInfos) {
    const fromFile = fileNodes.get(relative);
    const sourceFile = info.sourceFile;
    const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const owners: GraphNode[] = [];
    const ownerFor = (name: string, line: number): GraphNode | null => {
      const candidates = symbolsByFile.get(relative)?.get(name) ?? [];
      return candidates.find(node => node.locator.startsWith(`${relative}:${line}`)) ?? (candidates.length === 1 ? candidates[0]! : null);
    };
    const callbackOwnerFor = (node: ts.ArrowFunction | ts.FunctionExpression): GraphNode | null => {
      const isolated = graphNodeById.get(`symbol:${relative}#function:isolated-callback-${node.getStart(sourceFile)}`);
      if (isolated) return isolated;
      const invoked = graphNodeById.get(`symbol:${relative}#function:callback-${node.getStart(sourceFile)}`);
      if (invoked) return invoked;
      if (ts.isCallExpression(node.parent) && node.parent.arguments[2] === node && node.parent.expression.getText(sourceFile).endsWith('.registerTool')) {
        return graphNodeById.get(`symbol:${relative}#function:mcp-handler-${lineOf(node.parent)}-${node.parent.getStart(sourceFile)}`) ?? null;
      }
      return null;
    };
    const callbackValuesInArgument = (argument: ts.Expression): Array<ts.ArrowFunction | ts.FunctionExpression> => {
      const callbacks: Array<ts.ArrowFunction | ts.FunctionExpression> = [];
      const inspect = (node: ts.Node): void => {
        if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
          callbacks.push(node);
          return;
        }
        if (ts.isCallExpression(node)) return;
        ts.forEachChild(node, inspect);
      };
      inspect(argument);
      return callbacks;
    };
    const enclosingFunction = (node: ts.Node): ts.FunctionLikeDeclaration | undefined => {
      let current: ts.Node | undefined = node.parent;
      while (current && !ts.isSourceFile(current)) {
        if (ts.isFunctionLike(current) && 'body' in current) return current as ts.FunctionLikeDeclaration;
        current = current.parent;
      }
      return undefined;
    };
    const visit = (node: ts.Node): void => {
      let pushed = false;
      let owner: GraphNode | null = null;
      if (ts.isFunctionDeclaration(node) && node.name) owner = ownerFor(node.name.text, lineOf(node));
      else if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name)) owner = ownerFor(node.name.text, lineOf(node));
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) owner = ownerFor(node.name.text, lineOf(node));
      else if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node))
        && !(ts.isVariableDeclaration(node.parent) && node.parent.initializer === node)) owner = callbackOwnerFor(node);
      if (owner) { owners.push(owner); pushed = true; }

      if (ts.isCallExpression(node)) {
        const caller = owners.at(-1) ?? fromFile ?? null;
        const classifiedCallbacks = new Set<string>();
        const importedTarget = importedCallTarget(info, node.expression);
        const target = importedTarget ?? (caller ? resolvedLocalCallTarget(caller, node.expression, relative, lineOf(node)) : null);
        if (!target && caller && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'map'
          && freshArrayValue(info, node.expression.expression, new Set(), enclosingFunction(node))) {
          const candidate = node.arguments[0];
          if (candidate && (ts.isArrowFunction(candidate) || ts.isFunctionExpression(candidate))) {
            const callback = callbackOwnerFor(candidate);
            if (callback) {
              classifiedCallbacks.add(callback.id);
              addedEdges.push(resolution({
                from: caller.id,
                to: callback.id,
                kind: 'invokes',
                strategy: 'fresh-array-callback-invocation',
                confidence: 1,
                status: 'resolved',
                evidence: [`${relative}:${lineOf(node)}`, 'may invoke through ordinary unmodified Array built-in map'],
                layer: 'structural',
                checkpoint: false,
              }));
            }
          }
        }
        if (target) {
          const wrapper = functionLikeFor(target);
          if (caller) {
            for (const [argumentIndex, object] of node.arguments.entries()) {
              const parameter = wrapper?.parameters[argumentIndex];
              if (!ts.isObjectLiteralExpression(object)) continue;
              for (const item of object.properties) {
                if (!ts.isPropertyAssignment(item) || !(ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer))) continue;
                if (!staticPropertyName(item)) continue;
                const callback = callbackOwnerFor(item.initializer);
                if (callback) classifiedCallbacks.add(callback.id);
              }
              for (const { property: item, name: property, uncertain } of effectiveObjectProperties(object)) {
              if (!ts.isPropertyAssignment(item) || !(ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer))) continue;
              const callback = callbackOwnerFor(item.initializer);
              if (!callback) continue;
              const behavior = uncertain || !parameter || !ts.isObjectBindingPattern(parameter.name)
                ? 'unresolved'
                : callbackBehavior(target, argumentIndex, property);
              if (behavior === 'not-invoked') continue;
              addedEdges.push(resolution({
                from: caller.id,
                to: callback.id,
                kind: 'invokes',
                strategy: behavior === 'invoked' ? 'callback-parameter-invocation' : 'callback-transfer-unresolved',
                confidence: behavior === 'invoked' ? 1 : null,
                status: behavior === 'invoked' ? 'resolved' : 'unresolved',
                evidence: [`${relative}:${lineOf(node)}`, target.locator],
                layer: 'structural',
                checkpoint: false,
              }));
            }
            }
          }
        } else {
          const importedBinding = ts.isIdentifier(node.expression)
            ? info.imports.get(node.expression.text)
            : ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
              ? info.imports.get(node.expression.expression.text)
              : null;
          if (caller) {
            for (const object of node.arguments) {
              if (!ts.isObjectLiteralExpression(object)) continue;
              for (const item of object.properties) {
                if (!ts.isPropertyAssignment(item) || !(ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer))) continue;
                if (!staticPropertyName(item)) continue;
                const callback = callbackOwnerFor(item.initializer);
                if (callback) classifiedCallbacks.add(callback.id);
              }
              for (const { property: item } of effectiveObjectProperties(object)) {
              if (!ts.isPropertyAssignment(item) || !(ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer))) continue;
              const callback = callbackOwnerFor(item.initializer);
              if (!callback) continue;
              classifiedCallbacks.add(callback.id);
              addedEdges.push(resolution({
                from: caller.id,
                to: callback.id,
                kind: 'invokes',
                strategy: 'callback-transfer-unresolved',
                confidence: null,
                status: 'unresolved',
                evidence: [`${relative}:${lineOf(node)}`, importedBinding?.module ?? node.expression.getText(sourceFile)],
                layer: 'structural',
                checkpoint: false,
              }));
            }
            }
          }
        }
        if (caller) {
          for (const [argumentIndex, argument] of node.arguments.entries()) {
            for (const callbackNode of callbackValuesInArgument(argument)) {
              const callback = callbackOwnerFor(callbackNode);
              if (!callback || classifiedCallbacks.has(callback.id)) continue;
              classifiedCallbacks.add(callback.id);
              const direct = callbackNode === argument;
              const behavior = direct && target ? callbackBehavior(target, argumentIndex, null) : 'unresolved';
              if (behavior === 'not-invoked') continue;
              addedEdges.push(resolution({
                from: caller.id,
                to: callback.id,
                kind: 'invokes',
                strategy: behavior === 'invoked' ? 'callback-parameter-invocation' : 'callback-transfer-unresolved',
                confidence: behavior === 'invoked' ? 1 : null,
                status: behavior === 'invoked' ? 'resolved' : 'unresolved',
                evidence: [`${relative}:${lineOf(node)}`, ...(target ? [target.locator] : [node.expression.getText(sourceFile)])],
                layer: 'structural',
                checkpoint: false,
              }));
            }
          }
        }
      }

      ts.forEachChild(node, visit);
      if (pushed) owners.pop();
    };
    visit(sourceFile);
  }

  return { nodes: addedNodes, edges: dedupeEdges(addedEdges), moduleInfos };
}

export function stableNodeShape(node: GraphNode): Record<string, unknown> {
  return {
    id: node.id,
    kind: node.kind,
    name: node.name ?? null,
    value: node.value,
    tags: [...new Set(node.tags ?? [])].filter(tag => tag !== 'referenced').sort(),
  };
}

export function stableEdgeShape(edge: GraphEdge): Record<string, unknown> {
  return {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    strategy: edge.strategy,
    confidence: edge.confidence,
    status: edge.status,
  };
}

export function checkpointProjection(graph: IntelligenceGraph): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes = graph.nodes.filter(node => node.layer === 'semantic' && node.checkpoint !== false).sort((a, b) => a.id.localeCompare(b.id));
  const ids = new Set(nodes.map(node => node.id));
  const edges = graph.edges.filter(edge => edge.layer === 'semantic' && edge.checkpoint !== false && (!edge.from || ids.has(edge.from)) && (!edge.to || ids.has(edge.to))).sort((a, b) => a.id.localeCompare(b.id));
  return { nodes, edges };
}

export function semanticTopologyFingerprint(nodes: GraphNode[], edges: GraphEdge[]): string {
  const semanticNodes = nodes.filter(node => node.layer === 'semantic' && node.checkpoint !== false).sort((a, b) => a.id.localeCompare(b.id));
  const semanticIds = new Set(semanticNodes.map(node => node.id));
  const semanticEdges = edges.filter(edge => edge.layer === 'semantic' && edge.checkpoint !== false && (!edge.from || semanticIds.has(edge.from)) && (!edge.to || semanticIds.has(edge.to))).sort((a, b) => a.id.localeCompare(b.id));
  const topology = JSON.stringify({ nodes: semanticNodes.map(stableNodeShape), edges: semanticEdges.map(stableEdgeShape) });
  return createHash('sha256').update(topology).digest('hex');
}

function graphFingerprints(nodes: GraphNode[], edges: GraphEdge[], evidence: EvidenceRecord[]): { topologyFingerprint: string; evidenceFingerprint: string } {
  const semanticNodes = nodes.filter(node => node.layer === 'semantic' && node.checkpoint !== false).sort((a, b) => a.id.localeCompare(b.id));
  const semanticIds = new Set(semanticNodes.map(node => node.id));
  const semanticEdges = edges.filter(edge => edge.layer === 'semantic' && edge.checkpoint !== false && (!edge.from || semanticIds.has(edge.from)) && (!edge.to || semanticIds.has(edge.to))).sort((a, b) => a.id.localeCompare(b.id));
  const evidenceById = new Map(evidence.map(item => [item.id, item]));
  const evidenceIds = new Set<string>();
  for (const node of semanticNodes) for (const id of node.evidenceIds ?? []) evidenceIds.add(id);
  for (const edge of semanticEdges) for (const id of edge.evidenceIds ?? []) evidenceIds.add(id);
  const evidencePayload = [...evidenceIds].sort().map(id => evidenceById.get(id) ?? { id, unavailable: true });
  return {
    topologyFingerprint: semanticTopologyFingerprint(nodes, edges),
    evidenceFingerprint: createHash('sha256').update(JSON.stringify(evidencePayload)).digest('hex'),
  };
}

function addFrameworkSemantics(input: {
  sourceTexts: Map<string, string>;
  moduleInfos: Map<string, ModuleInfo>;
  fileNodes: Map<string, GraphNode>;
  nodes: GraphNode[];
  edges: GraphEdge[];
  evidence: EvidenceRecord[];
}): void {
  const featureByFile = new Map<string, string>();
  const routeByFile = new Map<string, { kind: 'api' | 'route'; id: string; route: string }>();

  for (const relative of input.fileNodes.keys()) {
    const feature = featureForFile(relative);
    if (feature) {
      featureByFile.set(relative, feature);
      const proof = evidenceForFile(relative, `Observed feature owner ${feature} from repository structure`);
      input.evidence.push(proof);
      input.nodes.push(semanticEntity({ id: `feature:${feature}`, sourceId: proof.sourceId, kind: 'feature', locator: relative, name: feature, value: { id: feature }, evidenceIds: [proof.id], tags: ['framework-observed'] }));
    }
    const route = routeFromFile(relative);
    if (route) {
      routeByFile.set(relative, route);
      const proof = evidenceForFile(relative, `Observed ${route.kind} ${route.route} from framework route structure`);
      input.evidence.push(proof);
      input.nodes.push(semanticEntity({ id: route.id, sourceId: proof.sourceId, kind: route.kind, locator: relative, name: route.route, value: { route: route.route }, evidenceIds: [proof.id], tags: ['framework-observed'] }));
    }
  }

  for (const edge of input.edges) {
    if (edge.kind !== 'imports' || edge.status !== 'resolved' || !edge.from || !edge.to) continue;
    const fromFile = edge.from.startsWith('file:') ? edge.from.slice(5) : null;
    const toFile = edge.to.startsWith('file:') ? edge.to.slice(5) : null;
    if (!fromFile || !toFile) continue;
    const fromFeature = featureByFile.get(fromFile);
    const toFeature = featureByFile.get(toFile);
    if (fromFeature && toFeature && fromFeature !== toFeature) {
      const proof = evidenceForFile(fromFile, `Feature ${fromFeature} imports feature ${toFeature}`);
      input.evidence.push(proof);
      input.edges.push(semanticRelationship({ from: `feature:${fromFeature}`, to: `feature:${toFeature}`, kind: 'depends-on', evidence: edge.evidence, evidenceIds: [proof.id], strategy: 'module-resolution' }));
    }
    const route = routeByFile.get(fromFile);
    if (route && toFeature) {
      const proof = evidenceForFile(fromFile, `${route.kind} ${route.route} imports feature ${toFeature}`);
      input.evidence.push(proof);
      input.edges.push(semanticRelationship({ from: route.id, to: `feature:${toFeature}`, kind: route.kind === 'api' ? 'uses-feature' : 'composes', evidence: edge.evidence, evidenceIds: [proof.id], strategy: 'module-resolution' }));
    }
  }

  for (const [relative, text] of input.sourceTexts) {
    const info = input.moduleInfos.get(relative);
    const providers = detectProviders(info?.importedSpecifiers ?? [], text);
    if (!providers.length) continue;
    const owners: string[] = [];
    const feature = featureByFile.get(relative);
    const route = routeByFile.get(relative);
    if (feature) owners.push(`feature:${feature}`);
    if (route) owners.push(route.id);
    for (const provider of providers) {
      const proof = evidenceForFile(relative, `${provider.reason}: ${provider.label}`);
      input.evidence.push(proof);
      input.nodes.push(semanticEntity({ id: `provider:${provider.id}`, sourceId: proof.sourceId, kind: 'provider', locator: relative, name: provider.label, value: { provider: provider.id }, evidenceIds: [proof.id], tags: ['provider-observed', ...(provider.status === 'candidate' ? ['candidate-evidence'] : [])] }));
      for (const owner of owners) input.edges.push(semanticRelationship({
        from: owner,
        to: `provider:${provider.id}`,
        kind: 'integrates-with',
        evidence: [relative],
        evidenceIds: [proof.id],
        strategy: provider.reason,
        status: provider.status,
        confidence: provider.confidence,
      }));
    }
  }

  for (const node of input.nodes) {
    if (node.kind !== 'mcp-tool' || !node.name) continue;
    const toolName = node.name;
    const relative = node.sourceId.startsWith('repo:') ? node.sourceId.slice(5) : node.locator.split(':')[0]!;
    const proof = evidenceForFile(relative, `Observed MCP tool registration ${toolName}`);
    input.evidence.push(proof);
    const mcpId = `mcp:${toolName}`;
    input.nodes.push(semanticEntity({ id: mcpId, sourceId: proof.sourceId, kind: 'mcp', locator: node.locator, name: toolName, value: { tool: toolName }, evidenceIds: [proof.id], tags: ['protocol-observed'] }));
    input.edges.push(semanticRelationship({ from: mcpId, to: node.id, kind: 'registered-as', evidence: [node.locator], evidenceIds: [proof.id], strategy: 'protocol-registration' }));
    const feature = featureByFile.get(relative);
    if (feature) input.edges.push(semanticRelationship({ from: mcpId, to: `feature:${feature}`, kind: 'implemented-by', evidence: [node.locator], evidenceIds: [proof.id], strategy: 'protocol-registration' }));
    const route = routeByFile.get(relative);
    if (route) input.edges.push(semanticRelationship({ from: route.id, to: mcpId, kind: 'exposes', evidence: [node.locator], evidenceIds: [proof.id], strategy: 'protocol-registration' }));
  }
}

/**
 * The cross-file pass holds complete TypeScript SourceFile ASTs in its temporary
 * moduleInfos map. Finish framework derivation in this separate async frame
 * before creating the independent TypeChecker program: their AST lifetimes must
 * not overlap merely to preserve a map that is no longer used.
 *
 * Output is still appended to the same W graph, with the same source facts,
 * compiler scope, graph IDs, edge ordering and incomplete-coverage policy.
 */
async function deriveCrossFileAndFrameworkFacts(input: {
  root: string;
  sourceTexts: Map<string, string>;
  nodes: GraphNode[];
  edges: GraphEdge[];
  evidence: EvidenceRecord[];
  fileNodes: Map<string, GraphNode>;
  projectOptions: ReadonlyMap<string, readonly ts.CompilerOptions[]>;
}): Promise<void> {
  const crossFile = await crossFileTypeScriptGraph(input.root, input.sourceTexts,
    input.nodes, input.edges, input.fileNodes, input.projectOptions);
  input.nodes.push(...crossFile.nodes);
  input.edges.push(...crossFile.edges);
  addFrameworkSemantics({
    sourceTexts: input.sourceTexts, moduleInfos: crossFile.moduleInfos,
    fileNodes: input.fileNodes, nodes: input.nodes, edges: input.edges,
    evidence: input.evidence,
  });
}

function ensureSemanticTargets(nodes: GraphNode[], edges: GraphEdge[]): GraphNode[] {
  const ids = new Set(nodes.map(node => node.id));
  const references = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.layer !== 'semantic' || !edge.to || ids.has(edge.to)) continue;
    const separator = edge.to.indexOf(':');
    if (separator <= 0) continue;
    const kind = edge.to.slice(0, separator);
    if (!SEMANTIC_PREFIXES.has(kind)) continue;
    const evidence = references.get(edge.to) ?? new Set<string>();
    for (const id of edge.evidenceIds ?? []) evidence.add(id);
    references.set(edge.to, evidence);
  }
  return [...references].map(([id, evidence]) => {
    const separator = id.indexOf(':');
    return semanticEntity({
      id,
      sourceId: 'semantic-reference',
      kind: id.slice(0, separator),
      locator: id,
      name: id.slice(separator + 1),
      value: { id, referenced: true },
      tags: ['referenced'],
      ...(evidence.size ? { evidenceIds: [...evidence].sort() } : {}),
    });
  });
}


export async function buildRepositoryGraph(input: {
  project: string;
  repository: string;
  revision: string;
  root: string;
  role?: 'A' | 'W' | 'B';
  workingTree?: boolean;
  disposableCheckout?: boolean;
  progress?: (value: GraphBuildProgress) => void;
  joern?: { bytes: Uint8Array; version: string; projectPrefix?: string };
}): Promise<IntelligenceGraph> {
  const before = input.workingTree ? await sourceFingerprint(input.root, true) : null;
  return await withPreparedProducerInputs(input, isRepositoryAnalysisIgnoredPath, async prepared => {
    if (before && before !== await sourceFingerprint(prepared.root, true)) throw new Error('Working files changed while preparing producer inputs');
    const graph = await buildPreparedRepositoryGraph({ ...input, root: prepared.root });
    if (before && before !== await sourceFingerprint(input.root, true)) throw new Error('Working files changed during graph construction; rebuild to use one consistent source state');
    if (prepared.dependencyProducer) graph.producerCoverage = [...(graph.producerCoverage ?? []), prepared.dependencyProducer];
    return graph;
  });
}

async function buildPreparedRepositoryGraph(input: {
  project: string;
  repository: string;
  revision: string;
  root: string;
  role?: 'A' | 'W' | 'B';
  workingTree?: boolean;
  progress?: (value: GraphBuildProgress) => void;
  joern?: { bytes: Uint8Array; version: string; projectPrefix?: string };
}): Promise<IntelligenceGraph> {
  const createdAt = new Date().toISOString();
  const tracked = input.workingTree ? await workingFiles(input.root) : await trackedFiles(input.root);
  const beforeFingerprint = input.workingTree ? await sourceFingerprint(input.root, true) : null;
  if (tracked.some(file => /\.[cm]?[jt]sx?$/iu.test(file.path))) input.progress?.({ stage: 'indexing-typescript' });
  const languageProducer = await prepareLanguageProducer(input.root, tracked, input.workingTree);
  if (tracked.some(file => /\.py$/iu.test(file.path))) input.progress?.({ stage: 'indexing-python' });
  const pythonProducer = await preparePythonProducer(input.root, tracked, input.project, beforeFingerprint ?? input.revision);
  if (tracked.some(file => /\.cs$/iu.test(file.path))) input.progress?.({ stage: 'indexing-csharp' });
  const dotnetProducer = await prepareDotnetProducer(input.root, tracked);
  const eligible = tracked.filter(file => supportsSourcePath(file.path));
  const selected = [...eligible]
    .sort((left, right) => {
      const leftMeta = path.extname(left.path).toLowerCase() === '.meta' ? 1 : 0;
      const rightMeta = path.extname(right.path).toLowerCase() === '.meta' ? 1 : 0;
      return leftMeta - rightMeta || left.path.localeCompare(right.path);
    })
    .slice(0, MAX_FILES);
  const selectedPaths = new Set(selected.map(file => file.path));
  const warnings: string[] = [];
  const coverageFiles: GraphCoverageFile[] = tracked
    .filter(file => !supportsSourcePath(file.path))
    .map(file => ({ path: file.path, status: 'unsupported', reason: `unsupported extension ${path.extname(file.path).toLowerCase() || '(none)'}` }));
  for (const file of eligible) if (!selectedPaths.has(file.path)) coverageFiles.push({ path: file.path, status: 'skipped', reason: `file limit ${MAX_FILES}` });
  if (selected.length < eligible.length) warnings.push(`Graph file limit reached: analyzed at most ${selected.length} of ${eligible.length} eligible tracked files.`);

  let skippedOversizedFiles = 0;
  let skippedNonRegularFiles = 0;
  let completeFiles = 0;
  let partialFiles = 0;
  let failedFiles = 0;
  let nodes: GraphNode[] = [];
  let edges: GraphEdge[] = [];
  let evidence: EvidenceRecord[] = [];
  const fileNodes = new Map<string, GraphNode>();
  const sourceTexts = new Map<string, string>();
  const trackedPaths = new Set(tracked.map(file => file.path));
  input.progress?.({ stage: 'analyzing-source', completed: 0, total: selected.length });
  let analyzedProgress = 0;

  for (const trackedFile of selected) {
    if (analyzedProgress && analyzedProgress % 32 === 0) input.progress?.({ stage: 'analyzing-source', completed: analyzedProgress, total: selected.length });
    analyzedProgress++;
    const root = path.resolve(input.root);
    const absolute = path.resolve(root, trackedFile.path);
    if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) {
      warnings.push(`Skipped tracked path outside repository root: ${trackedFile.path}`);
      skippedNonRegularFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'skipped', reason: 'path escapes repository root' });
      continue;
    }
    let stat;
    try {
      stat = await fs.lstat(absolute);
    } catch (error) {
      failedFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'failed', reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      warnings.push(`Skipped non-regular tracked file: ${trackedFile.path}`);
      skippedNonRegularFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'skipped', reason: 'non-regular file or symlink' });
      continue;
    }
    if (stat.size > MAX_FILE_BYTES) {
      skippedOversizedFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'skipped', reason: `file exceeds ${MAX_FILE_BYTES} bytes` });
      continue;
    }
    const fileSource: SourceDescriptor = {
      id: `repo:${trackedFile.path}`,
      kind: 'repository-file',
      locator: trackedFile.path,
      revision: input.workingTree ? null : input.revision,
      observedAt: createdAt,
      available: true,
    };
    const file = fileNode(fileSource, trackedFile.path);
    fileNodes.set(trackedFile.path, file);
    let text: string;
    try {
      text = await fs.readFile(absolute, 'utf8');
    } catch (error) {
      failedFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'failed', reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (CODE_EXTENSIONS.has(path.extname(trackedFile.path).toLowerCase())) sourceTexts.set(trackedFile.path, text);
    const contentSha256 = createHash('sha256').update(text).digest('hex');
    const result = analyzeByTechnology({ source: fileSource, text, locatorBase: trackedFile.path });
    const analyzerFailure = result.resolutions.find(edge => edge.kind === 'analysis' && edge.status === 'unresolved' && !edge.from && !edge.to);
    nodes.push(file, ...result.observations);
    edges.push(...result.resolutions, ...result.observations.filter(node => node.layer !== 'semantic').map(node => containsEdge(file, node, trackedFile.path)));
    evidence.push(...(result.evidence ?? []));
    if (analyzerFailure) {
      failedFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'failed', reason: analyzerFailure.evidence.join('; ') || 'analyzer failure', contentSha256 });
    } else if (result.coverage?.status === 'partial') {
      partialFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'partial', reason: result.coverage.reason ?? 'analyzer reported partial coverage', contentSha256 });
    } else {
      completeFiles += 1;
      coverageFiles.push({ path: trackedFile.path, status: 'complete', contentSha256 });
    }
  }

  input.progress?.({ stage: 'analyzing-source', completed: analyzedProgress, total: selected.length });
  if (skippedOversizedFiles > 0) warnings.push(`Skipped ${skippedOversizedFiles} tracked files larger than ${MAX_FILE_BYTES} bytes.`);
  if (failedFiles > 0) warnings.push(`${failedFiles} eligible tracked files failed analysis; negative/exhaustive claims must be qualified.`);
  const repositorySource: SourceDescriptor = {
    id: 'repository',
    kind: 'repository',
    locator: input.repository,
    revision: input.workingTree ? null : input.revision,
    observedAt: createdAt,
    available: true,
    ...(warnings.length ? { warnings } : {}),
  };

  // Compiler and framework producers contribute source-located facts before
  // cross-producer relationship resolution. SCIP consumes those identities and
  // compiler edges; its own symbols and occurrences then participate in the
  // same final graph reconciliation.
  input.progress?.({ stage: 'analyzing-compiler-and-frameworks' });
  const fallbackOptions: ts.CompilerOptions = { allowJs: true, jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, noEmit: true };
  const configPaths = tracked.map(file => file.path).filter(file => /(?:^|\/)(?:tsconfig|jsconfig)(?:\.[^/]*)?\.json$/iu.test(file));
  const plan = compilerProjectPlan(input.root, sourceTexts.keys(), configPaths, fallbackOptions);
  const projectOptions = new Map<string, ts.CompilerOptions[]>();
  for (const group of plan.groups) for (const file of group.files) {
    const options = projectOptions.get(file) ?? []; options.push(group.options); projectOptions.set(file, options);
  }
  const compiler = compilerProjectReferences({ root: input.root, sourceTexts, nodes, fileNodes,
    configPaths, fallback: fallbackOptions, plan });
  nodes.push(...compiler.nodes);
  edges.push(...compiler.edges);
  await deriveCrossFileAndFrameworkFacts({
    root: input.root, sourceTexts, nodes, edges, evidence, fileNodes, projectOptions,
  });
  const compilerWarning = compilerPrecisionWarning(compiler);
  if (compilerWarning) {
    warnings.push(compilerWarning);
    repositorySource.warnings = [...warnings];
  }
  const initial = mergeNodes(nodes);
  nodes = initial.nodes;
  evidence = mergeEvidence(evidence);
  edges = dedupeEdges(edges);

  const fingerprint = await sourceFingerprint(input.root, input.workingTree);
  if (beforeFingerprint && beforeFingerprint !== fingerprint) throw new Error('Working files changed during graph construction; rebuild to use one consistent source state');
  const fingerprints = graphFingerprints(nodes, edges, evidence);
  const skippedFileLimitFiles = Math.max(0, eligible.length - selected.length);
  const skippedFiles = skippedOversizedFiles + skippedNonRegularFiles + skippedFileLimitFiles;
  const coverage: GraphCoverage = {
    trackedFiles: tracked.length,
    eligibleFiles: eligible.length,
    analyzedFiles: completeFiles + partialFiles,
    completeFiles,
    partialFiles,
    unsupportedFiles: tracked.length - eligible.length,
    skippedFiles,
    failedFiles,
    skippedOversizedFiles,
    skippedNonRegularFiles,
    skippedFileLimitFiles,
    files: coverageFiles.sort((a, b) => a.path.localeCompare(b.path)),
  };
  const graph: IntelligenceGraph = {
    schemaVersion: 2,
    analyzerVersion: ANALYZER_VERSION,
    graphId: input.workingTree ? `worktree-${fingerprint}-${stableHash([input.revision, ANALYZER_VERSION]).slice(0, 10)}` : `repo-${input.revision}-${stableHash([fingerprint, ANALYZER_VERSION]).slice(0, 10)}`,
    project: input.project,
    role: input.role ?? 'W',
    createdAt,
    repositoryRevision: input.workingTree ? null : input.revision,
    ...(input.workingTree ? { sourceState: { kind: 'working-tree' as const, headRevision: input.revision } } : {}),
    sourceFingerprint: fingerprint,
    topologyFingerprint: fingerprints.topologyFingerprint,
    evidenceFingerprint: fingerprints.evidenceFingerprint,
    sources: [repositorySource],
    evidence,
    nodes,
    edges,
    namingDivergences: [],
    explicitValueConflicts: initial.conflicts,
    unmatchedNodeIds: [],
    unavailableSourceIds: [],
    coverage,
    ...(compiler.state === 'not-applicable' ? {} : { producerCoverage: [{ producer: 'typescript', version: ts.version,
      state: compiler.state === 'unavailable' ? 'failed' as const : compiler.coverage?.completeForEligibleSources ? 'complete' as const : 'partial' as const,
      reason: `Projects: ${plan.groups.map(group => `${group.config ?? 'inferred'} (${group.files.length} files)`).join(', ')}${compiler.reason ? `; ${compiler.reason}` : ''}` }] }),
  };
  // The remaining producers and resolvers use captured graph facts, not source
  // text. Release the texts before reconciling potentially large SCIP output.
  sourceTexts.clear();
  input.progress?.({ stage: 'reconciling-producers' });
  let produced = await addLanguageProducerFacts(input.root, graph, languageProducer, 'typescript');
  produced = await addLanguageProducerFacts(input.root, produced, pythonProducer, 'python');
  produced = await addLanguageProducerFacts(input.root, produced, dotnetProducer, 'csharp');
  if (input.joern) {
    const { projectJoernDataflowBytes } = await import('./joernDataflow.js');
    const projection = await projectJoernDataflowBytes({ root: input.root, graph: produced, bytes: input.joern.bytes, producerVersion: input.joern.version, ...(input.joern.projectPrefix ? { projectPrefix: input.joern.projectPrefix } : {}) });
    const counts = projection.counts;
    const producerCoverage: NonNullable<IntelligenceGraph['producerCoverage']>[number] = {
      producer: projection.producer.name, version: projection.producer.version,
      indexSha256: projection.producer.sliceSha256, state: 'partial',
      reason: `Bounded Joern candidate slice: ${counts.candidateFlowEdges} matched, ${counts.unlocatedFlowEdges} unlocated edges; ${counts.sourceLocatedNodes} matched, ${counts.sourceUnlocatedNodes} unlocated source nodes; ${counts.sourceExpressionAnchors} source-expression links. Missing flows do not prove absence; caller-supplied slice is not producer attestation or runtime proof.`,
    };
    const sourceIdentity = produced.sourceState?.headRevision ?? produced.repositoryRevision!;
    const graphSuffix = stableHash([produced.graphId, projection.producer.version, projection.producer.sliceSha256, input.joern.projectPrefix ?? '']).slice(0, 10);
    const graphId = produced.sourceState ? `worktree-${produced.sourceFingerprint}-${graphSuffix}` : `repo-${sourceIdentity}-${graphSuffix}`;
    produced = { ...projection.graph, graphId, producerCoverage: [...(produced.producerCoverage ?? []), producerCoverage] };
  }
  // Resolve the repository-wide relationships only after all available
  // producers have contributed, so their facts share the same final handoff.
  input.progress?.({ stage: 'resolving-relationships' });
  nodes = produced.nodes;
  edges = produced.edges;
  evidence = produced.evidence;
  resolveUnityGraph({
    revision: input.workingTree ? null : input.revision,
    createdAt, trackedPaths, nodes, edges, evidence, fileNodes,
  });
  resolvePolyglotModules({ nodes, edges, fileNodes });
  resolveUnityReverseUsage({ nodes, edges, fileNodes });
  nodes.push(...ensureSemanticTargets(nodes, edges));
  const reconciled = mergeNodes(nodes);
  nodes = reconciled.nodes;
  evidence = mergeEvidence(evidence);
  edges = dedupeEdges(resolveEvidenceSpine(nodes, resolveFrameworkSpine(nodes, resolveCrossSource(nodes, edges))));
  const finalFingerprints = graphFingerprints(nodes, edges, evidence);
  produced = { ...produced, nodes, edges, evidence, ...finalFingerprints,
    explicitValueConflicts: [...new Map([...produced.explicitValueConflicts, ...reconciled.conflicts]
      .map(conflict => [JSON.stringify(conflict), conflict])).values()] };
  if (beforeFingerprint && beforeFingerprint !== await sourceFingerprint(input.root, true)) throw new Error('Working files changed during graph construction; rebuild to use one consistent source state');
  produced.namingDivergences = deriveNamingDivergences(produced.nodes, produced.edges);
  produced.unmatchedNodeIds = deriveUnmatched(produced.nodes, produced.edges);
  input.progress?.({ stage: 'preparing-families' });
  const prepared = prepareGraphSubjects(produced);
  // Families are graph understanding derived from reconciled relationships;
  // storage indexes the already-prepared memberships of this graph.
  graphFamilyMemberships(prepared);
  return prepared;
}
