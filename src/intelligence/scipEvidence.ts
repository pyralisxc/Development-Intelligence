import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GraphEdge, GraphNode, GraphProducerContribution, IntelligenceGraph } from '../types.js';
import { observation, resolution } from './model.js';
import { stableHash } from '../util/hash.js';
import { decodeScipIndex, type ScipDocument, type ScipOccurrence } from './scipWire.js';
import { runChecked } from '../util/process.js';
import { TYPESCRIPT_COMPILER_LENS } from './typescriptCompilerLens.js';

/**
 * SCIP contributes source-located symbols and references. DI-run producer
 * output belongs to the build's selected checkout; separately supplied index
 * relationships retain candidate status because their source state is not bound
 * by the build. DI does not rerun the compiler to second-guess the indexer.
 * A reference is not itself a call or a claim about runtime execution.
 */
export const SCIP_EVIDENCE_STRATEGY = 'scip-source-correlated.v2';
const DECLARATION_KINDS = new Set(['function', 'method', 'class', 'constructor', 'interface', 'type', 'declaration', 'struct', 'enum']);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

interface ScipDefinition { target: GraphNode; file: string | null; line: number | null }
interface SourceDocument { file: string; text: string; lines: string[]; index: ScipDocument }

/** SCIP local symbols are unique within their document, not across an index. */
function scopedSymbol(file: string, symbol: string): string {
  return symbol.startsWith('local ') ? `${file}\0${symbol}` : symbol;
}

export interface ScipEvidenceProjection {
  graph: IntelligenceGraph;
  index: {
    sha256: string;
    contentSha256: string;
    producer: { name: string; version: string };
    documents: number;
    occurrences: number;
    projectPrefix: string;
    legacyPositionEncoding: 'utf8' | 'utf16' | 'utf32' | null;
    assumedPositionEncodingDocuments: number;
  };
  counts: {
    sourceDocumentsMatched: number;
    sourceDocumentsSkipped: number;
    sourceDocumentsNotIndexed: number;
    definitionsMatched: number;
    referencedSymbolsMatched: number;
    candidateEdges: number;
    resolvedEdges: number;
    consolidatedReferences: number;
    ambiguousDefinitions: number;
    unresolvedOrUnsafeOccurrences: number;
    externalReferences: number;
    referencesWithoutIndexedDefinition: number;
  };
  unindexedSourcePaths: string[];
  policy: {
    remainingUnverifiedPositiveReferencesStayCandidates: boolean;
    externallySuppliedIndexNotAttested: boolean;
    assumedLegacyPositionEncodingIsNotIndependentProof: true;
    negativeCoverageNotEstablished: true;
    canonicalAuthorityUnaffected: true;
    runtimeExecutionNotProven: true;
    stored: false;
  };
}

function safeRelative(value: string): boolean {
  if (!value || value.length > 2048 || value.startsWith('/') || value.includes('\\') || value.includes('\0')
    || /^[A-Za-z]:/u.test(value)) return false;
  return value.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

/**
 * A SCIP Index is rooted at a single build project, which may be inside the
 * repository. Never infer this prefix from untrusted index metadata: map the
 * producer's document paths only when the caller explicitly pins the actual
 * project subdirectory of the exact inspected checkout.
 */
function projectPrefix(value: string | undefined): string {
  if (value === undefined || value === '.') return '';
  if (!safeRelative(value)) throw new Error('SCIP project prefix must be a canonical repository-relative path');
  return value;
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return Boolean(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function declarationLine(node: GraphNode, relative: string): number | null {
  if (!node.locator.startsWith(relative + ':')) return null;
  const match = /^(\d+)(?::|$)/u.exec(node.locator.slice(relative.length + 1));
  return match ? Number(match[1]) : null;
}

function sourceSlice(source: SourceDocument, occurrence: ScipOccurrence): string | null {
  const range = occurrence.range;
  if (!range || range.line >= source.lines.length) return null;
  const line = source.lines[range.line]!;
  if (source.index.positionEncoding === 2) { // UTF-16 code-unit offsets
    if (range.end > line.length) return null;
    const text = line.slice(range.start, range.end);
    // Exclude spans splitting a surrogate pair; caller indexes cannot prove
    // declaration identity using malformed UTF-16 boundaries.
    const before = line.charCodeAt(range.start - 1);
    const atStart = line.charCodeAt(range.start);
    const beforeEnd = line.charCodeAt(range.end - 1);
    const atEnd = line.charCodeAt(range.end);
    if ((before >= 0xD800 && before <= 0xDBFF && atStart >= 0xDC00 && atStart <= 0xDFFF)
      || (beforeEnd >= 0xD800 && beforeEnd <= 0xDBFF && atEnd >= 0xDC00 && atEnd <= 0xDFFF)) return null;
    return text || null;
  }
  if (source.index.positionEncoding === 3) { // UTF-32 code points
    const characters = [...line];
    return range.end <= characters.length ? characters.slice(range.start, range.end).join('') || null : null;
  }
  if (source.index.positionEncoding === 1) { // UTF-8 bytes
    const buffer = Buffer.from(line, 'utf8');
    if (range.end > buffer.length) return null;
    try {
      const bytes = buffer.subarray(range.start, range.end);
      return utf8Decoder.decode(bytes) || null;
    } catch { return null; }
  }
  return null;
}

/**
 * SCIP ranges use a document-specific position encoding, while the TypeScript
 * compiler returns UTF-16 source offsets. Convert exactly, failing closed when
 * the byte position bisects an encoded character.
 */
function utf16Start(source: SourceDocument, occurrence: ScipOccurrence): number | null {
  const range = occurrence.range;
  if (!range || range.line >= source.lines.length) return null;
  const line = source.lines[range.line]!;
  if (source.index.positionEncoding === 2) return range.start <= line.length ? range.start : null;
  if (source.index.positionEncoding === 3) {
    const characters = [...line];
    return range.start <= characters.length ? characters.slice(0, range.start).join('').length : null;
  }
  if (source.index.positionEncoding === 1) {
    const bytes = Buffer.from(line, 'utf8');
    if (range.start > bytes.length) return null;
    try { return utf8Decoder.decode(bytes.subarray(0, range.start)).length; }
    catch { return null; }
  }
  return null;
}

async function trackedDocument(root: string, doc: ScipDocument, eligiblePaths: ReadonlySet<string>): Promise<SourceDocument | null> {
  if (!safeRelative(doc.path)) throw new Error('SCIP document path is not canonical or would escape the repository');
  if (![1, 2, 3].includes(doc.positionEncoding)) return null;
  if (!eligiblePaths.has(doc.path)) return null;
  const location = path.resolve(root, doc.path);
  if (!within(root, location)) throw new Error('SCIP document escapes the inspected checkout');
  try {
    const link = await fs.lstat(location);
    if (!link.isFile() || link.isSymbolicLink()) return null;
    const physical = await fs.realpath(location);
    if (!within(root, physical)) return null;
    const buffer = await fs.readFile(physical);
    const contents = utf8Decoder.decode(buffer);
    if (contents.includes('\0')) return null;
    return { file: doc.path, text: contents, lines: contents.split(/\r?\n|\r/u), index: doc };
  } catch { return null; }
}

async function readUntrackedIndex(root: string, indexPath: string): Promise<Uint8Array> {
  if (!indexPath.trim()) throw new Error('SCIP index path must be non-empty');
  const absolute = path.resolve(root, indexPath);
  if (!within(root, absolute)) throw new Error('SCIP index path escapes the checkout root');
  const lstat = await fs.lstat(absolute);
  if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size < 1) {
    throw new Error('SCIP index must be a non-empty regular non-symlink file');
  }
  const real = await fs.realpath(absolute);
  if (!within(root, real)) throw new Error('SCIP index resolves outside the checkout root');
  return await fs.readFile(real);
}

/** Build a source-backed, ephemeral DI graph projection from a precomputed .scip index. */
export async function projectLocalScipEvidence(input: {
  root: string;
  indexPath?: string;
  /** A producer run by DI in this checkout can pass its generated index directly. */
  indexBytes?: Uint8Array;
  producerRanOnCheckout?: boolean;
  graph: IntelligenceGraph;
  projectPrefix?: string;
  /** Explicit, non-authoritative fallback ONLY for SCIP documents with unspecified offset encoding. */
  legacyPositionEncoding?: 'utf8' | 'utf16' | 'utf32';
  language?: 'typescript' | 'python' | 'csharp';
}): Promise<ScipEvidenceProjection> {
  const root = await fs.realpath(path.resolve(input.root));
  const changed = (await runChecked('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'])).stdout.trim();
  if (input.graph.sourceState && !input.producerRanOnCheckout) throw new Error('Working-tree SCIP evidence must be produced with this graph build');
  if (changed && !input.graph.sourceState) throw new Error('SCIP evidence requires tracked source identical to the exact Git HEAD');
  const sha = (await runChecked('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  if (sha !== (input.graph.sourceState?.headRevision ?? input.graph.repositoryRevision)) throw new Error('SCIP evidence graph must match the checked-out Git revision');
  const prefix = projectPrefix(input.projectPrefix);
  const legacy = input.legacyPositionEncoding ?? null;
  const encodings = { utf8: 1, utf16: 2, utf32: 3 } as const;
  if (legacy !== null && !(legacy in encodings)) throw new Error('SCIP legacy position encoding must be utf8, utf16 or utf32');
  if (prefix && !input.graph.coverage?.files.some(item => item.path.startsWith(prefix + '/'))) {
    throw new Error('SCIP project prefix has no tracked source files in the inspected graph');
  }
  if (!input.indexBytes && !input.indexPath) throw new Error('SCIP index is required');
  const bytes = input.indexBytes ?? await readUntrackedIndex(root, input.indexPath!);
  const parsed = decodeScipIndex(bytes);
  const indexHash = createHash('sha256').update(bytes).digest('hex');
  // The wire metadata embeds the temporary checkout path. Hash the decoded
  // repository-relative facts separately so replay at the same revision has a
  // stable identity even when its checkout lives in another directory.
  // Hash the same JSON representation incrementally. Stringifying a large
  // index as one value temporarily holds another graph-sized string in memory.
  const contentHasher = createHash('sha256');
  contentHasher.update('{"producer":').update(JSON.stringify(parsed.producer)).update(',"documents":[');
  for (let i = 0; i < parsed.documents.length; i += 1) {
    if (i) contentHasher.update(',');
    contentHasher.update(JSON.stringify(parsed.documents[i]));
  }
  contentHasher.update('],"externalSymbols":').update(JSON.stringify(parsed.externalSymbols))
    .update(',"occurrenceCount":').update(JSON.stringify(parsed.occurrenceCount)).update('}');
  const contentHash = contentHasher.digest('hex');

  const actual = new Map<string, SourceDocument>();
  const graphFiles = new Map(input.graph.nodes.filter(node => node.kind === 'file').map(node => [node.id, node]));
  const eligiblePaths = new Set((input.graph.coverage?.files ?? [])
    .filter(item => (item.status === 'complete' || item.status === 'partial') && graphFiles.has('file:' + item.path))
    .map(item => item.path));
  const seenDocuments = new Set<string>();
  let skipped = 0;
  let assumedPositionEncodingDocuments = 0;
  for (const doc of parsed.documents) {
    // Validate the producer's relative paths before adding any explicit prefix.
    // A mapped document never gains authority solely by existing in the index.
    const producerPath = doc.path.replace(/\\/gu, '/');
    if (!safeRelative(producerPath)) throw new Error('SCIP document path is not canonical or would escape the repository');
    const mappedPath = prefix ? prefix + '/' + producerPath : producerPath;
    if (seenDocuments.has(mappedPath)) throw new Error('SCIP index repeats the same canonical document path');
    seenDocuments.add(mappedPath);
    const assumed = doc.positionEncoding === 0 && legacy !== null;
    if (assumed) assumedPositionEncodingDocuments += 1;
    const mapped = { ...doc, path: mappedPath,
      positionEncoding: assumed ? encodings[legacy!] : doc.positionEncoding };
    const file = await trackedDocument(root, mapped, eligiblePaths);
    if (file) actual.set(mappedPath, file);
    else skipped += 1;
  }
  const sourceExtension = input.language === 'python' || parsed.producer.name === 'scip-python' ? /\.py$/iu
    : input.language === 'csharp' || parsed.producer.name === 'scip-dotnet' ? /\.(?:cs|vb)$/iu : /\.[cm]?[jt]sx?$/iu;
  const unindexedSourcePaths = [...eligiblePaths].filter(file =>
    sourceExtension.test(file) && (!prefix || file.startsWith(prefix + '/')) && !actual.has(file)).sort();

  // Source bindings can contain a reference that SCIP resolves to a symbol
  // DI's local-binding pass did not create (for example a module constant).
  // Join the exact identifier occurrence, never a name-only match, and keep
  // nested callable bodies under their own lexical owners.
  const bindingOccurrences = new Map<string, Map<string, GraphNode[]>>();
  const callOccurrences = new Map<string, Map<string, GraphNode[]>>();
  for (const node of input.graph.nodes) {
    if (!['call-reference', 'constructor-reference'].includes(node.kind) || !node.sourceId.startsWith('repo:') || !node.value || typeof node.value !== 'object') continue;
    const value = node.value as { language?: unknown; calleeReference?: { line?: unknown; column?: unknown; length?: unknown } };
    const range = value.calleeReference;
    if (!['python', 'csharp'].includes(String(value.language)) || typeof range?.line !== 'number' || typeof range.column !== 'number' || typeof range.length !== 'number') continue;
    const file = node.sourceId.slice(5), key = [range.line, range.column, range.length].join('\0');
    const byLocation = callOccurrences.get(file) ?? new Map<string, GraphNode[]>();
    const entries = byLocation.get(key) ?? []; entries.push(node); byLocation.set(key, entries); callOccurrences.set(file, byLocation);
  }
  const startsByFile = new Map<string, number[]>();
  for (const binding of input.graph.nodes) {
    if (binding.kind !== 'source-binding' || !binding.sourceId.startsWith('repo:') || !binding.value || typeof binding.value !== 'object' || Array.isArray(binding.value)) continue;
    const file = actual.get(binding.sourceId.slice(5));
    if (!file) continue;
    const value = binding.value as { identifierOffset?: unknown; expressionStructure?: unknown; iterationStructure?: unknown };
    let starts = startsByFile.get(file.file);
    if (!starts) {
      starts = [0];
      for (const match of file.text.matchAll(/\r\n|\r|\n/gu)) starts.push(match.index! + match[0].length);
      startsByFile.set(file.file, starts);
    }
    let occurrences = bindingOccurrences.get(file.file);
    if (!occurrences) { occurrences = new Map(); bindingOccurrences.set(file.file, occurrences); }
    const pending = [value.expressionStructure, value.iterationStructure];
    while (pending.length) {
      const part = pending.pop() as { kind?: unknown; start?: unknown; end?: unknown; children?: unknown } | undefined;
      if (!part || typeof part !== 'object') continue;
      if (typeof part.kind === 'string' && ['ArrowFunction', 'FunctionExpression', 'FunctionDeclaration', 'MethodDeclaration'].includes(part.kind)) continue;
      if (Array.isArray(part.children) && part.children.length) { pending.push(...part.children); continue; }
      if (part.kind !== 'Identifier' || typeof part.start !== 'number' || typeof part.end !== 'number' || part.start === value.identifierOffset) continue;
      let low = 0, high = starts.length;
      while (low < high) { const mid = (low + high) >>> 1; if (starts[mid]! <= part.start) low = mid + 1; else high = mid; }
      const line = Math.max(0, low - 1), column = part.start - starts[line]!;
      const key = [line, column, part.end - part.start].join('\0');
      const list = occurrences.get(key) ?? [];
      if (!list.some(node => node.id === binding.id)) list.push(binding);
      occurrences.set(key, list);
    }
  }

  const declarationIndex = new Map<string, GraphNode[]>();
  for (const node of input.graph.nodes) {
    if (!node.name || !DECLARATION_KINDS.has(node.kind) || !node.sourceId.startsWith('repo:')) continue;
    const file = node.sourceId.slice(5);
    const line = declarationLine(node, file);
    if (line === null) continue;
    const key = file + '\0' + String(line) + '\0' + node.name;
    const group = declarationIndex.get(key) ?? [];
    group.push(node);
    declarationIndex.set(key, group);
  }

  const definitions = new Map<string, ScipDefinition[]>();
  const producerNodes = new Map<string, GraphNode>();
  const contributions = new Map<string, GraphProducerContribution[]>();
  const producerContainment = new Map<string, GraphEdge>();
  let definitionsMatched = 0;
  let rejectedOccurrences = 0;
  for (const file of actual.values()) {
    const symbolInfo = new Map(file.index.symbols.map(item => [item.symbol, item]));
    for (const occurrence of file.index.occurrences) {
      if (!(occurrence.roles & 1) || !occurrence.symbol) continue;
      const symbolKey = scopedSymbol(file.file, occurrence.symbol);
      // SCIP producers can represent a document/module definition with a
      // zero-width document occurrence; reconcile it with the file identity.
      if (occurrence.documentOccurrence) {
        const fileNode = graphFiles.get('file:' + file.file);
        if (fileNode) {
          const group = definitions.get(symbolKey) ?? [];
          group.push({ target: fileNode, file: file.file, line: 1 });
          definitions.set(symbolKey, group);
          definitionsMatched += 1;
          continue;
        }
      }
      const name = sourceSlice(file, occurrence);
      if (!name || !occurrence.range) { rejectedOccurrences += 1; continue; }
      const line = occurrence.range.line + 1;
      const candidates = declarationIndex.get(file.file + '\0' + String(line) + '\0' + name) ?? [];
      if (candidates.length > 1) { rejectedOccurrences += 1; continue; }
      let target = candidates[0];
      if (!target) {
        const column = utf16Start(file, occurrence);
        if (column === null) { rejectedOccurrences += 1; continue; }
        const locator = file.file + ':' + line + ':' + (column + 1);
        const id = 'scip-declaration:' + stableHash([file.file, occurrence.range.line,
          occurrence.range.start, occurrence.range.end, occurrence.symbol]);
        target = observation({ id, sourceId: 'repo:' + file.file, kind: 'declaration', locator,
          name, field: 'scip-symbol', raw: name,
          value: { symbol: occurrence.symbol, producer: parsed.producer,
            sourceRange: occurrence.range, positionEncoding: file.index.positionEncoding },
          layer: 'structural', checkpoint: false });
        producerNodes.set(id, target);
        const contains = resolution({ from: 'file:' + file.file, to: id, kind: 'contains',
          strategy: SCIP_EVIDENCE_STRATEGY, confidence: 1, status: 'resolved',
          evidence: [locator], layer: 'structural', checkpoint: false });
        producerContainment.set(contains.id, contains);
      }
      if (input.producerRanOnCheckout) {
        const column = utf16Start(file, occurrence);
        if (column !== null) {
          const items = contributions.get(target.id) ?? [];
          const information = symbolInfo.get(occurrence.symbol);
          items.push({ producer: parsed.producer.name, version: parsed.producer.version,
            symbol: occurrence.symbol, locator: `${file.file}:${line}:${column + 1}`,
            ...(information?.kind ? { symbolKind: information.kind } : {}),
            ...(information?.displayName ? { displayName: information.displayName } : {}) });
          contributions.set(target.id, items);
        }
      }
      const item = { target, file: file.file, line };
      const group = definitions.get(symbolKey) ?? [];
      group.push(item);
      definitions.set(symbolKey, group);
      definitionsMatched += 1;
    }
  }

  const byId = new Map<string, GraphEdge>();
  const aggregateEvidence = new Map<string, Set<string>>();
  const externalSymbols = new Set(parsed.externalSymbols);
  let referencedSymbolsMatched = 0;
  let ambiguous = 0;
  let externalReferences = 0;
  let referencesWithoutIndexedDefinition = 0;
  const producerEvidence = 'SCIP index ' + (input.producerRanOnCheckout ? contentHash : indexHash) + ' (' + parsed.producer.name + ' ' + parsed.producer.version + '); '
    + (input.producerRanOnCheckout ? 'produced by DI on this checkout' : 'caller-supplied, not independently attested');
  for (const file of actual.values()) {
    for (const occurrence of file.index.occurrences) {
      if ((occurrence.roles & 1) || !occurrence.symbol) continue;
      const text = sourceSlice(file, occurrence);
      if (!text || !occurrence.range) { rejectedOccurrences += 1; continue; }
      const symbolKey = scopedSymbol(file.file, occurrence.symbol);
      const matches = definitions.get(symbolKey) ?? [];
      const identities = new Set(matches.map(item => item.target.id));
      if (identities.size > 1) { ambiguous += 1; continue; }
      let target: ScipDefinition;
      if (identities.size === 0) {
        const external = externalSymbols.has(occurrence.symbol);
        if (external) externalReferences += 1;
        else referencesWithoutIndexedDefinition += 1;
        const id = 'scip-symbol:' + stableHash([symbolKey]);
        const symbol = producerNodes.get(id) ?? observation({
          id, sourceId: 'repository', kind: external ? 'external-symbol' : 'unlocated-symbol',
          locator: 'scip:' + occurrence.symbol, name: text, field: 'scip-symbol', raw: text,
          value: { symbol: occurrence.symbol, producer: parsed.producer, definitionLocation: null },
          layer: 'structural', checkpoint: false,
        });
        producerNodes.set(id, symbol);
        target = { target: symbol, file: null, line: null };
      } else {
        target = matches[0]!;
      }
      const from = 'file:' + file.file;
      const unicodePosition = utf16Start(file, occurrence);
      if (unicodePosition === null) { rejectedOccurrences += 1; continue; }
      const locator = file.file + ':' + (occurrence.range.line + 1) + ':' + (unicodePosition + 1);
      const sourceEvidence = [
        locator,
        ...(target.file && target.line ? [target.file + ':' + target.line] : ['Definition location was not present in the indexed checkout']),
        producerEvidence,
      ];
      const occurrenceId = 'scip-reference:' + stableHash([file.file, occurrence.range.line,
        occurrence.range.start, occurrence.range.end, occurrence.symbol]);
      producerNodes.set(occurrenceId, observation({
        id: occurrenceId, sourceId: 'repo:' + file.file, kind: 'source-reference', locator,
        name: text, field: 'scip-symbol-reference', raw: text,
        value: { symbol: occurrence.symbol, producer: parsed.producer,
          sourceRange: occurrence.range, positionEncoding: file.index.positionEncoding },
        layer: 'structural', checkpoint: false,
      }));
      const contains = resolution({ from, to: occurrenceId, kind: 'contains',
        strategy: SCIP_EVIDENCE_STRATEGY, confidence: 1, status: 'resolved',
        evidence: [locator], layer: 'structural', checkpoint: false });
      producerContainment.set(contains.id, contains);
      for (const binding of bindingOccurrences.get(file.file)?.get([occurrence.range.line, unicodePosition, text.length].join('\0')) ?? []) {
        const bindingReference = resolution({ from: binding.id, to: occurrenceId, kind: 'has-source-occurrence',
          strategy: 'scip-source-binding-occurrence.v1', confidence: input.producerRanOnCheckout ? 1 : null,
          status: input.producerRanOnCheckout ? 'resolved' : 'candidate',
          evidence: [binding.locator, ...sourceEvidence], ...(binding.evidenceIds ? { evidenceIds: binding.evidenceIds } : {}), layer: 'structural', checkpoint: false });
        producerContainment.set(bindingReference.id, bindingReference);
      }
      const occurrenceEdge = resolution({ from: occurrenceId, to: target.target.id,
        kind: 'references-symbol', strategy: SCIP_EVIDENCE_STRATEGY,
        confidence: input.producerRanOnCheckout ? 1 : null,
        status: input.producerRanOnCheckout ? 'resolved' : 'candidate',
        evidence: sourceEvidence, layer: 'structural', checkpoint: false });
      byId.set(occurrenceEdge.id, occurrenceEdge);
      const matchedCalls = callOccurrences.get(file.file)?.get([occurrence.range.line, unicodePosition, text.length].join('\0')) ?? [];
      if (matchedCalls.length === 1) {
        const call = matchedCalls[0]!;
        const occurrenceLink = resolution({ from: call.id, to: occurrenceId, kind: 'has-source-occurrence',
          strategy: 'exact-source-call-occurrence.v1', confidence: 1, status: 'resolved',
          evidence: [call.locator, locator], layer: 'structural', checkpoint: false });
        byId.set(occurrenceLink.id, occurrenceLink);
      }
      if (input.producerRanOnCheckout && matchedCalls.length === 1) {
        const call = matchedCalls[0]!, owner = (call.value as { functionId?: unknown }).functionId;
        const evidence = [call.locator, ...sourceEvidence, 'Static source call and SCIP symbol binding share the exact callee occurrence; runtime dispatch is not established'];
        const resolved = resolution({ from: call.id, to: target.target.id, kind: 'resolves_to', strategy: SCIP_EVIDENCE_STRATEGY,
          confidence: 1, status: 'resolved', evidence, layer: 'structural', checkpoint: false });
        byId.set(resolved.id, resolved);
        if (typeof owner === 'string' && (['function', 'method', 'constructor'].includes(target.target.kind)
          || (call.kind === 'constructor-reference' && ['class', 'struct', 'record'].includes(target.target.kind)))) {
          const invokes = resolution({ from: owner, to: target.target.id, kind: call.kind === 'constructor-reference' ? 'constructs' : 'calls', strategy: SCIP_EVIDENCE_STRATEGY,
            confidence: 1, status: 'resolved', evidence, layer: 'structural', checkpoint: false });
          byId.set(invokes.id, invokes);
        }
      }
      const edge = resolution({
        from, to: target.target.id, kind: 'references-symbol',
        strategy: SCIP_EVIDENCE_STRATEGY,
        confidence: input.producerRanOnCheckout ? 1 : null,
        status: input.producerRanOnCheckout ? 'resolved' : 'candidate',
        evidence: sourceEvidence, layer: 'structural', checkpoint: false,
      });
      const prior = byId.get(edge.id);
      if (prior) {
        const evidence = aggregateEvidence.get(edge.id)!;
        for (const item of edge.evidence) evidence.add(item);
      } else {
        byId.set(edge.id, edge);
        aggregateEvidence.set(edge.id, new Set(edge.evidence));
      }
      referencedSymbolsMatched += 1;
    }
  }

  // SCIP symbol relationships are producer facts in their own right; they are
  // not call sites or claims that an implementation ran.
  for (const file of actual.values()) for (const symbol of file.index.symbols) {
    const owners = definitions.get(scopedSymbol(file.file, symbol.symbol)) ?? [];
    const ownerIds = new Set(owners.map(item => item.target.id));
    if (ownerIds.size !== 1) continue;
    const owner = owners[0]!.target;
    for (const relation of symbol.relationships) {
      const targets = definitions.get(scopedSymbol(file.file, relation.symbol)) ?? [];
      const targetIds = new Set(targets.map(item => item.target.id));
      if (targetIds.size !== 1) continue;
      const target = targets[0]!.target;
      const kinds = [
        ...(relation.isImplementation ? ['implementation-of'] : []),
        ...(relation.isTypeDefinition ? ['type-definition-of'] : []),
        ...(relation.isDefinition ? ['definition-equivalent-to'] : []),
        ...(relation.isReference ? ['reference-equivalent-to'] : []),
      ];
      for (const kind of kinds) {
        const edge = resolution({ from: owner.id, to: target.id, kind,
          strategy: SCIP_EVIDENCE_STRATEGY, status: input.producerRanOnCheckout ? 'resolved' : 'candidate',
          confidence: input.producerRanOnCheckout ? 1 : null,
          evidence: [owner.locator, target.locator, producerEvidence], layer: 'structural', checkpoint: false });
        byId.set(edge.id, edge);
      }
    }
  }
  for (const [id, evidence] of aggregateEvidence) byId.get(id)!.evidence = [...evidence].sort();
  const added = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  // A DI-produced index is merged into the fresh graph owned by this build.
  // Supplied indexes keep their existing non-mutating projection contract.
  const resultNodes = input.producerRanOnCheckout ? input.graph.nodes : [...input.graph.nodes];
  for (const node of producerNodes.values()) resultNodes.push(node);
  for (let i = 0; i < resultNodes.length; i += 1) {
    const node = resultNodes[i]!;
    const additions = contributions.get(node.id);
    if (!additions?.length) continue;
    const unique = new Map([...(node.contributions ?? []), ...additions]
      .map(item => [JSON.stringify(item), item]));
    resultNodes[i] = { ...node, contributions: [...unique.values()] };
  }
  const resultEdges = input.producerRanOnCheckout ? input.graph.edges : [...input.graph.edges];
  for (const edge of producerContainment.values()) resultEdges.push(edge);
  // The compiler and SCIP may independently establish the same file-to-symbol
  // relationship. Keep one owner, retaining each producer's evidence and the
  // separate source-occurrence nodes. Candidate relationships remain separate.
  const nativeReferences = new Map<string, number[]>();
  const referenceKey = (edge: GraphEdge) => JSON.stringify([edge.from, edge.to, edge.kind, edge.status]);
  if (input.producerRanOnCheckout) for (let index = 0; index < resultEdges.length; index += 1) {
    const edge = resultEdges[index]!;
    if (edge.kind !== 'references-symbol' || edge.status !== 'resolved' || !edge.from?.startsWith('file:') || edge.strategy !== TYPESCRIPT_COMPILER_LENS) continue;
    const key = referenceKey(edge);
    nativeReferences.set(key, [...(nativeReferences.get(key) ?? []), index]);
  }
  let consolidatedReferences = 0;
  for (const edge of added) {
    const candidates = edge.kind === 'references-symbol' && edge.status === 'resolved' && edge.from?.startsWith('file:')
      ? nativeReferences.get(referenceKey(edge)) : undefined;
    if (candidates?.length !== 1) { resultEdges.push(edge); continue; }
    const index = candidates[0]!;
    const native = resultEdges[index]!;
    const evidence = [...new Set([...native.evidence, ...edge.evidence])].sort();
    const layer = (strategy: string, values: string[], evidenceIds?: string[]) => ({ strategy,
      evidenceIndexes: values.map(value => evidence.indexOf(value)), ...(evidenceIds?.length ? { evidenceIds } : {}) });
    resultEdges[index] = { ...native, evidence,
      evidenceIds: [...new Set([...(native.evidenceIds ?? []), ...(edge.evidenceIds ?? [])])].sort(),
      evidenceLayers: [layer(native.strategy, native.evidence, native.evidenceIds), layer(edge.strategy, edge.evidence, edge.evidenceIds)] };
    consolidatedReferences += 1;
  }
  return {
    graph: {
      ...input.graph,
      graphId: 'scip-overlay-' + createHash('sha256')
        .update(JSON.stringify([input.graph.graphId, sha, indexHash, prefix, legacy, SCIP_EVIDENCE_STRATEGY]))
        .digest('hex').slice(0, 24),
      nodes: resultNodes,
      edges: resultEdges,
    },
    index: { sha256: indexHash, contentSha256: contentHash, producer: parsed.producer, documents: parsed.documents.length,
      occurrences: parsed.occurrenceCount, projectPrefix: prefix,
      legacyPositionEncoding: legacy, assumedPositionEncodingDocuments },
    counts: {
      sourceDocumentsMatched: actual.size,
      sourceDocumentsSkipped: skipped,
      sourceDocumentsNotIndexed: unindexedSourcePaths.length,
      definitionsMatched,
      referencedSymbolsMatched,
      candidateEdges: added.filter(edge => edge.status === 'candidate').length,
      resolvedEdges: added.filter(edge => edge.status === 'resolved').length,
      consolidatedReferences,
      ambiguousDefinitions: ambiguous,
      unresolvedOrUnsafeOccurrences: rejectedOccurrences,
      externalReferences,
      referencesWithoutIndexedDefinition,
    },
    unindexedSourcePaths,
    policy: {
      remainingUnverifiedPositiveReferencesStayCandidates: !input.producerRanOnCheckout,
      externallySuppliedIndexNotAttested: !input.producerRanOnCheckout,
      assumedLegacyPositionEncodingIsNotIndependentProof: true,
      negativeCoverageNotEstablished: true,
      canonicalAuthorityUnaffected: true,
      runtimeExecutionNotProven: true,
      stored: false,
    },
  };
}
