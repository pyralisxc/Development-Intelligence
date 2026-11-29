import { graphFamilyMemberships } from './graphFamilies.js';
import { isCallEffectKind } from './graphKnowledge.js';
import { lexicalActionHints } from './lexicalKnowledge.js';
import { indexedIncidentEdges, materializeIndexedQuestionGraph } from './localGraphIndex.js';
import { investigationSelection, questionSelection, sourceEffectForCall } from './investigation.js';
import { listAuthorizedGithubOwners, loadRegistry } from '../config/registry.js';
import { projectStatus } from '../projectStatus.js';
import { listPublicProjects } from '../source/git.js';
import type { GraphEdge, GraphNode, IntelligenceGraph, RelationshipStatus, TechnicalSourceCapability } from '../types.js';
import { getCodeSnippet } from './code.js';
import { currentGraph, graphCacheDiagnostics, graphContext, graphSourceMetadata, withIndexedLocalGraph } from './service.js';
import { runtimeInstanceId } from '../observability.js';
import { diffDefaultToSelected, findGraphNodeCandidates, searchGraph } from './query.js';
import { listTechnicalSources, queryTechnicalSource } from './technicalSources.js';
import { assessGraph, auditGraph, type AuditFinding } from './assessment.js';
import { bootstrapSemanticCandidates } from './semanticBootstrap.js';
import { auditSemanticCandidates } from './semanticAudit.js';
import { deriveCurrentSemanticTruth } from './semanticCurrentTruth.js';
import { graphRecordWeight } from './capacity.js';
import { interfaceRuntimeObservationContract, isInterfaceRuntimeObservationSource } from './interfaceRuntimeObservation.js';
import { filterGraph, interpretGraphLanguage, planGraphSubjects, rememberGraphSubjects, requestedActionTokens, ambiguousActionCandidates, type GraphFilterInput } from './graphFilter.js';

function displayName(node: GraphNode | undefined, fallback?: string | null): string {
  return node?.name ?? fallback ?? node?.id ?? 'unknown';
}

function sourceFile(locator: string): string | null {
  const match = locator.match(/^(.*?)(?::\d+(?::\d+)?)?$/);
  const file = match?.[1]?.replace(/^file:\/\//, '') ?? '';
  return file.includes('/') || /\.[A-Za-z0-9]+$/.test(file) ? file : null;
}

function layerLabel(node: GraphNode): string {
  if (node.layer === 'semantic') return 'semantic product concept';
  if (node.layer === 'representation') return 'observed representation';
  return 'code/structural entity';
}

function coverageNote(graph: IntelligenceGraph): string {
  const coverage = graph.coverage;
  if (!coverage) return 'Coverage details are unavailable for this graph context.';
  const producerNote = graph.producerCoverage?.length
    ? ' Language producer coverage: ' + graph.producerCoverage.map(item => `${item.producer} ${item.state}${item.reason ? ` (${item.reason})` : ''}`).join('; ') + '.'
    : '';
  if (coverage.failedFiles || coverage.partialFiles || coverage.skippedFiles) {
    return `Coverage is incomplete: ${coverage.completeFiles}/${coverage.eligibleFiles} eligible files complete, ${coverage.partialFiles} partial, ${coverage.failedFiles} failed, ${coverage.skippedFiles} skipped.${producerNote}`;
  }
  return `Source-file analysis is complete for ${coverage.eligibleFiles} eligible files (${coverage.trackedFiles} ${graph.sourceState ? 'working source files' : 'tracked files'} total).${producerNote}`;
}

function edgeCounts(edges: GraphEdge[]): Record<RelationshipStatus, number> {
  const counts: Record<RelationshipStatus, number> = { resolved: 0, candidate: 0, unresolved: 0 };
  for (const edge of edges) counts[edge.status] += 1;
  return counts;
}

function topAreas(graph: IntelligenceGraph): Array<{ name: string; count: number }> {
  const areas = new Map<string, number>();
  for (const node of graph.nodes.filter(item => item.layer !== 'semantic')) {
    const file = sourceFile(node.locator);
    if (!file) continue;
    const clean = file.replace(/^\.\//, '');
    const parts = clean.split('/');
    const area = parts[0] === 'src' && parts[1] ? `src/${parts[1]}` : parts[0] ?? '(root)';
    areas.set(area, (areas.get(area) ?? 0) + 1);
  }
  return [...areas.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 12);
}

function semanticHighlights(graph: IntelligenceGraph): GraphNode[] {
  const preferred = new Set(['feature', 'capability', 'surface', 'mcp', 'provider', 'route', 'api']);
  return graph.nodes
    .filter(node => node.layer === 'semantic')
    .sort((a, b) => Number(preferred.has(b.kind)) - Number(preferred.has(a.kind)) || a.kind.localeCompare(b.kind) || displayName(a).localeCompare(displayName(b)))
    .slice(0, 18);
}

function semanticDiffCounts(diff: any): { added: number; removed: number; changed: number } {
  const semantic = diff?.semantic;
  if (!semantic) return { added: 0, removed: 0, changed: 0 };
  return {
    added: (semantic.nodes?.added?.length ?? 0) + (semantic.edges?.added?.length ?? 0),
    removed: (semantic.nodes?.removed?.length ?? 0) + (semantic.edges?.removed?.length ?? 0),
    changed: (semantic.nodes?.changed?.length ?? 0) + (semantic.edges?.changed?.length ?? 0),
  };
}

export async function workbenchProjects(): Promise<Record<string, unknown>> {
  const [projects, registry] = await Promise.all([listPublicProjects(), loadRegistry()]);
  return {
    projects: projects.map(project => {
      const name = String(project.project);
      const config = registry[name]!;
      return {
        ...project,
        runtimeOrigins: config.runtimeOrigins?.length ?? 0,
        technicalSources: config.technicalSources?.map(source => ({ id: source.id, label: source.label ?? source.id, capabilities: source.capabilities })) ?? [],
      };
    }),
    githubOwners: listAuthorizedGithubOwners(),
  };
}

function compactCoverage(graph: IntelligenceGraph): Record<string, unknown> | null {
  const coverage = graph.coverage;
  if (!coverage) return null;
  const { files: _files, ...summary } = coverage;
  return { ...summary, producerCoverage: graph.producerCoverage ?? [] };
}

function projectSubjectBrief(graph: IntelligenceGraph, query: string): Record<string, unknown> {
  const candidates = findGraphNodeCandidates(graph, query, 20);
  if (candidates.length === 0) {
    const assessment = assessGraph(graph, query) as any;
    return {
      query,
      observed: false,
      ambiguous: false,
      answerStatus: assessment.answerStatus ?? 'indeterminate',
      orientation: assessment.orientation ?? null,
      candidates: [],
    };
  }
  if (candidates.length > 1 && !candidates.some(node => node.id === query)) {
    return {
      query,
      observed: true,
      ambiguous: true,
      candidates: candidates.slice(0, 10).map(node => ({
        id: node.id,
        name: displayName(node),
        kind: node.kind,
        layer: node.layer ?? 'structural',
        locator: node.locator,
      })),
    };
  }
  const selected = candidates.find(node => node.id === query) ?? candidates[0]!;
  const incident = indexedIncidentEdges(graph, [selected.id]) ?? graph.edges.filter(edge => edge.from === selected.id || edge.to === selected.id);
  const assessment = assessGraph(graph, selected.id) as any;
  return {
    query,
    observed: true,
    ambiguous: false,
    entity: {
      id: selected.id,
      name: displayName(selected),
      kind: selected.kind,
      layer: selected.layer ?? 'structural',
      locator: selected.locator,
    },
    connectionCounts: edgeCounts(incident),
    evidenceCount: new Set([
      ...(selected.evidenceIds ?? []),
      ...incident.flatMap(edge => edge.evidenceIds ?? []),
    ]).size,
    answerStatus: assessment.answerStatus ?? 'indeterminate',
    orientation: assessment.orientation ?? null,
    reach: assessment.reach
      ? {
          totals: assessment.reach.totals ?? null,
          mechanisms: assessment.reach.mechanisms ?? null,
          dimensions: Object.fromEntries(Object.entries(assessment.reach.dimensions ?? {}).map(([name, value]: [string, any]) => [name, {
            observed: Boolean(value?.observed),
            count: Number(value?.count ?? 0),
          }])),
        }
      : null,
  };
}

const OVERVIEW_FINDING_CATEGORIES = new Set<AuditFinding['category']>(['coverage', 'conflict', 'realization']);

export async function semanticAudit(input: {
  project: string;
  ref?: string | undefined;
  graphId?: string | undefined;
  limit?: number | undefined;
  candidateLimit?: number | undefined;
}): Promise<Record<string, unknown>> {
  const graph = await currentGraph(input.project, input.ref, input.graphId);
  const candidateLimit = Math.max(input.candidateLimit ?? 200, 1);
  const bootstrap = bootstrapSemanticCandidates(graph, { limit: candidateLimit });
  const audit = auditSemanticCandidates(graph, bootstrap, { limit: input.limit ?? 30 });
  const audited = audit.counts.audited;
  const displayed = audit.items.length;
  const core = audit.counts.coreCandidates;
  const needsReview = audit.counts.factualityNeedsReview;
  return {
    project: input.project,
    graphId: graph.graphId,
    // Total evaluated and bounded detail presentation are different populations.
    summary: `${audit.candidateUniverse.eligible} evidence-qualified semantic candidate(s); ${audited} audited, ${core} meeting the explicit core-candidate facets and ${needsReview} requiring factuality review; ${displayed} detailed item(s) displayed. ${audit.candidateUniverse.truncated ? 'The eligible candidate population is truncated by the requested source-candidate budget.' : 'The eligible candidate population is complete for this request.'}`,
    ...audit,
    coverage: compactCoverage(graph),
    policyNote: 'Core/supporting is an evidence-grounded audit classification; source facts retain their evidence and scope.',
  };
}

export async function projectOverview(project: string, ref?: string | undefined, graphId?: string | undefined, subjects: string[] = []): Promise<Record<string, unknown>> {
  const graph = await currentGraph(project, ref, graphId);
  const local = Boolean(process.env.DEVINT_LOCAL_GRAPH_DIR);
  const [status, diff, sources] = await Promise.all([
    graphId || local ? Promise.resolve(null) : projectStatus(project, false),
    graphId || local ? Promise.resolve(null) : diffDefaultToSelected(project, ref),
    listTechnicalSources(project),
  ]);
  const semantic = graph.nodes.filter(node => node.layer === 'semantic');
  const structural = graph.nodes.filter(node => (node.layer ?? 'structural') === 'structural');
  const representation = graph.nodes.filter(node => node.layer === 'representation');
  const relations = edgeCounts(graph.edges);
  const diffCounts = semanticDiffCounts(diff);
  const findings = auditGraph(graph, undefined, OVERVIEW_FINDING_CATEGORIES);
  const notes = [
    `${project} is currently mapped as ${semantic.length} semantic concepts, ${structural.length} structural/code entities, and ${representation.length} observed representations.`,
    coverageNote(graph),
    `${relations.resolved} relationships are resolved; ${relations.candidate} remain candidates and ${relations.unresolved} are unresolved.`,
  ];
  if (!graphId && !local) notes.push(diffCounts.added || diffCounts.removed || diffCounts.changed
    ? `Default → selected semantic change: ${diffCounts.added} added, ${diffCounts.removed} removed, ${diffCounts.changed} changed records.`
    : 'No semantic change is detected between the default and selected source states.');
  if (graph.explicitValueConflicts.length) notes.push(`${graph.explicitValueConflicts.length} explicit semantic value conflict(s) need attention.`);
  if (findings.length) notes.push(`${findings.length} deterministic evidence finding(s) currently deserve attention; findings remain revision-bound projections rather than accepted graph truth.`);
  return {
    project,
    graphId: graph.graphId,
    revision: graph.repositoryRevision,
    ...(graph.sourceState ? { sourceState: graph.sourceState } : {}),
    role: graph.role,
    summary: notes[0],
    quickNotes: notes,
    counts: {
      nodes: graph.nodes.length,
      semantic: semantic.length,
      structural: structural.length,
      representation: representation.length,
      edges: graph.edges.length,
      evidence: graph.evidence.length,
      conflicts: graph.explicitValueConflicts.length,
      relationships: relations,
    },

    coverage: compactCoverage(graph),
    coverageDetailTool: 'check_graph_coverage',
    highlights: semanticHighlights(graph).map(node => ({ id: node.id, kind: node.kind, name: displayName(node), locator: node.locator })),
    areas: topAreas(graph),
    semanticBootstrap: bootstrapSemanticCandidates(graph, { limit: 12 }),
    changes: diff ? { ...diffCounts, detail: diff } : null,
    findings: findings.slice(0, 20),
    subjects: subjects.slice(0, 10).map(subject => projectSubjectBrief(graph, subject.trim())).filter(item => Boolean(item.query)),
    sources,
  };
}

export async function projectStatistics(project: string, ref?: string | undefined, graphId?: string | undefined): Promise<Record<string, unknown>> {
  const { graph, access } = await graphContext(project, { ...(ref ? { ref } : {}), ...(graphId ? { graphId } : {}) });
  const semantic = graph.nodes.filter(node => node.layer === 'semantic').length;
  const structural = graph.nodes.filter(node => (node.layer ?? 'structural') === 'structural').length;
  const representation = graph.nodes.filter(node => node.layer === 'representation').length;
  const coverage = compactCoverage(graph) as any;
  const cache: any = access ? graphCacheDiagnostics() : null;
  // These timings describe the selected graph access in this request. Local
  // and runtime snapshots without comparable diagnostics remain unknown.
  const observability = access ? { graphAccess: access.accessTiming, coldBuild: access.buildTiming,
    persistence: access.persistence, queryArtifacts: access.queryArtifacts } : null;
  const maxRetainedRecords = typeof cache?.maxRetainedRecords === 'number' ? cache.maxRetainedRecords : null;
  const retainedRecords = typeof cache?.retainedRecords === 'number' ? cache.retainedRecords : null;
  const cacheUtilization = maxRetainedRecords && retainedRecords !== null
    ? Number((retainedRecords / maxRetainedRecords).toFixed(4))
    : null;
  const warnings: string[] = [];
  if (coverage?.failedFiles) warnings.push(`${coverage.failedFiles} source file(s) failed analysis.`);
  if (coverage?.partialFiles) warnings.push(`${coverage.partialFiles} source file(s) are only partially analyzed.`);
  if (coverage?.skippedFiles) warnings.push(`${coverage.skippedFiles} source file(s) were skipped.`);
  if (cacheUtilization !== null && cacheUtilization >= 0.8) warnings.push(`Process graph-cache record utilization is ${Math.round(cacheUtilization * 100)}% of its configured bound.`);

  return {
    project,
    graphId: graph.graphId,
    revision: graph.repositoryRevision,
    role: graph.role,
    summary: `${project}: ${coverage?.trackedFiles ?? 'unknown'} tracked files, ${graph.nodes.length} graph nodes, ${graph.edges.length} edges, ${semantic} semantic concepts, and ${graph.evidence.length} evidence records.`,
    source: {
      trackedFiles: coverage?.trackedFiles ?? null,
      eligibleFiles: coverage?.eligibleFiles ?? null,
      analyzedFiles: coverage?.analyzedFiles ?? null,
      completeFiles: coverage?.completeFiles ?? null,
      partialFiles: coverage?.partialFiles ?? null,
      unsupportedFiles: coverage?.unsupportedFiles ?? null,
      skippedFiles: coverage?.skippedFiles ?? null,
      failedFiles: coverage?.failedFiles ?? null,
      sourceBytes: null,
      sourceBytesStatus: 'unavailable-not-recorded',
    },
    graph: {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      evidenceRecords: graph.evidence.length,
      semanticNodes: semantic,
      structuralNodes: structural,
      representationNodes: representation,
      sources: graph.sources.length,
      recordWeight: graphRecordWeight(graph),
      explicitValueConflicts: graph.explicitValueConflicts.length,
      unresolvedNodeIds: graph.unmatchedNodeIds.length,
      unavailableSources: graph.unavailableSourceIds.length,
    },

    persistence: observability ? {
      canonical: observability.persistence ?? null,
      queryArtifacts: observability.queryArtifacts ?? null,
    } : null,
    capacity: {
      cache: cache ? {
        ...cache,
        utilization: cacheUtilization,
      } : null,
      coldBuild: observability?.coldBuild ?? null,
      graphAccess: observability?.graphAccess ?? null,
      // Process-wide last-tool records do not identify a graph revision.
      lastToolCall: null,
      limits: {
        maxRetainedRecords,
        repositoryMaxEntries: cache?.repository?.maxEntries ?? null,
        snapshotMaxEntries: cache?.snapshots?.maxEntries ?? null,
        coldBuildConcurrency: cache?.coldBuilds?.limit ?? null,
      },
    },
    providerStorage: {
      available: false,
      bytes: null,
      note: 'Provider storage is not inferred from repository graph state. It is populated only when a configured live evidence plane supplies project-scoped storage metrics.',
    },
    warnings,
    policy: {
      descriptiveOnly: true,
      semanticAuthority: false,
      unknownValuesRemainNull: true,
      operationalStatsRequireExactRevisionMatch: true,
      operationalStatsAvailable: Boolean(access),
    },
  };
}

function changeForNode(diff: any, id: string): Record<string, unknown> | null {
  const semantic = diff?.semantic;
  if (!semantic) return null;
  for (const category of ['nodes', 'edges']) {
    const bucket = semantic[category];
    if (!bucket) continue;
    const added = (bucket.added ?? []).find((item: any) => item.id === id);
    if (added) return { state: 'added', record: added };
    const removed = (bucket.removed ?? []).find((item: any) => item.id === id);
    if (removed) return { state: 'removed', record: removed };
    const changed = (bucket.changed ?? []).find((item: any) => item.before?.id === id || item.after?.id === id);
    if (changed) return { state: 'changed', record: changed };
  }
  return { state: 'unchanged' };
}

export async function inspectEntity(input: { project: string; node: string; ref?: string | undefined; graphId?: string | undefined }): Promise<Record<string, unknown>> {
  const graph = await currentGraph(input.project, input.ref, input.graphId);
  const candidates = findGraphNodeCandidates(graph, input.node, 20);
  if (!candidates.length) throw new Error(`Graph entity not found: ${input.node}`);
  if (candidates.length > 1 && !candidates.some(node => node.id === input.node)) {
    return {
      project: input.project,
      graphId: graph.graphId,
      revision: graph.repositoryRevision,
      ambiguous: true,
      candidates: candidates.map(node => ({ id: node.id, name: displayName(node), kind: node.kind, layer: node.layer ?? 'structural', locator: node.locator })),
    };
  }
  const selected = candidates.find(node => node.id === input.node) ?? candidates[0]!;
  const incident = indexedIncidentEdges(graph, [selected.id]) ?? graph.edges.filter(edge => edge.from === selected.id || edge.to === selected.id);
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const memberships = graphFamilyMemberships(graph);
  const families = (memberships.get(selected.id) ?? []).map(family => ({ ...family,
    subject: byId.has(family.id) ? { id: family.id, name: displayName(byId.get(family.id)!),
      kind: byId.get(family.id)!.kind, locator: byId.get(family.id)!.locator } : null }));
  const facts = incident.filter(edge => edge.from === selected.id && edge.to
    && ['has-condition', 'has-effect', 'has-source-control'].includes(edge.kind))
    .flatMap(edge => {
      const fact = edge.to ? byId.get(edge.to) : undefined;
      return fact ? [{ relationship: edge, fact }] : [];
    });
  const familyMembers = graph.nodes.flatMap(node => {
    if (node.id === selected.id) return [];
    const membership = memberships.get(node.id)?.find(family => family.id === selected.id);
    return membership ? [{ id: node.id, name: displayName(node), kind: node.kind,
      locator: node.locator, roles: membership.roles, via: membership.via }] : [];
  }).sort((a, b) => a.locator.localeCompare(b.locator) || a.id.localeCompare(b.id));
  const counts = edgeCounts(incident);
  const connections = incident.map(edge => {
    const outgoing = edge.from === selected.id;
    const neighborId = outgoing ? edge.to : edge.from;
    const neighbor = neighborId ? byId.get(neighborId) : undefined;
    return {
      edgeId: edge.id,
      kind: edge.kind,
      direction: outgoing ? 'outbound' : 'inbound',
      status: edge.status,
      confidence: edge.confidence,
      strategy: edge.strategy ?? null,
      evidence: edge.evidence,
      evidenceLayers: edge.evidenceLayers ?? [],
      neighbor: neighborId ? { id: neighborId, name: displayName(neighbor, neighborId), kind: neighbor?.kind ?? 'unknown', layer: neighbor?.layer ?? 'structural', locator: neighbor?.locator ?? null } : null,
      evidenceIds: edge.evidenceIds ?? [],
    };
  }).sort((a, b) => (a.status === b.status ? a.kind.localeCompare(b.kind) : a.status === 'resolved' ? -1 : b.status === 'resolved' ? 1 : 0));
  const evidenceIds = new Set([...(selected.evidenceIds ?? []), ...incident.flatMap(edge => edge.evidenceIds ?? [])]);
  const evidence = graph.evidence.filter(item => evidenceIds.has(item.id));
  const resolvedNames = connections.filter(item => item.status === 'resolved' && item.neighbor).slice(0, 4).map(item => `${item.kind} ${item.neighbor!.name}`);
  const quickNotes = [
    `${displayName(selected)} is a ${layerLabel(selected)} of kind “${selected.kind}”.`,
    selected.locator ? `Primary provenance: ${selected.locator}.` : 'No primary source locator is recorded.',
    `${counts.resolved} resolved connection(s), ${counts.candidate} candidate connection(s), and ${counts.unresolved} unresolved connection(s).`,
  ];
  if (resolvedNames.length) quickNotes.push(`Key resolved context: ${resolvedNames.join('; ')}.`);
  if (evidence.length) quickNotes.push(`${evidence.length} evidence record(s) support this entity or its visible relationships.`);
  const assessment = assessGraph(graph, selected.id);
  const assessmentStatus = String((assessment as any).answerStatus ?? 'indeterminate');
  const reach = (assessment as any).reach ?? null;
  quickNotes.push(`Evidence-backed assessment: ${assessmentStatus}.`);
  if (reach?.dimensions) {
    const observed = Object.entries(reach.dimensions)
      .filter(([, value]: any) => value?.observed)
      .map(([dimension, value]: any) => `${dimension} (${value.count})`);
    if (observed.length) quickNotes.push(`Typed reach: ${observed.join(', ')}. Reach describes resolved connection paths, not impact severity.`);
  }
  let code: unknown = null;
  try { code = await getCodeSnippet({ project: input.project, ref: input.ref, graphId: input.graphId, node: selected.id, context: 5 }); } catch { /* semantic/runtime entities may not map to one source snippet */ }
  let change: unknown = null;
  if (!input.graphId) {
    try { change = changeForNode(await diffDefaultToSelected(input.project, input.ref), selected.id); } catch { change = null; }
  }
  return {
    project: input.project,
    graphId: graph.graphId,
    revision: graph.repositoryRevision,
    ...(graph.sourceState ? { sourceState: graph.sourceState } : {}),
    sourceFingerprint: graph.sourceFingerprint,
    ambiguous: false,
    investigation: investigationSelection(graph, 'inspect-node', { nodeIds: [selected.id], edgeIds: incident.map(edge => edge.id) }),
    entity: selected,
    families,
    familyMembers,
    facts,
    summary: quickNotes[0],
    quickNotes,
    connectionCounts: counts,
    connections,
    evidence,
    code,
    change,
    coverage: graph.coverage ?? null,
    assessment,
    reach,
  };
}

export async function exploreWorkbench(input: { project: string; query?: string | undefined; ref?: string | undefined; graphId?: string | undefined; limit?: number | undefined }): Promise<Record<string, unknown>> {
  const result = await searchGraph({ project: input.project, ref: input.ref, graphId: input.graphId, query: input.query, limit: input.limit ?? 250 }) as any;
  const kindCounts: Record<string, number> = {};
  for (const node of result.nodes ?? []) kindCounts[node.kind] = (kindCounts[node.kind] ?? 0) + 1;
  const topKinds = Object.entries(kindCounts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  return {
    ...result,
    summary: input.query
      ? `${result.nodeTotal ?? result.nodes?.length ?? 0} entities and ${result.edgeTotal ?? result.edges?.length ?? 0} relationships match “${input.query}”.`
      : `${result.nodeTotal ?? result.nodes?.length ?? 0} entities are available in this graph context.`,
    topKinds: topKinds.map(([kind, count]) => ({ kind, count })),
  };
}


export type ScopeRankBy = 'fan-in' | 'fan-out' | 'cross-file' | 'relationship-diversity' | 'uncertainty';

function scopeNodeIds(graph: IntelligenceGraph, requested?: string): {
  kind: 'repository' | 'path' | 'file' | 'entity' | 'ambiguous' | 'missing';
  value: string | null;
  ids: Set<string>;
  entity: GraphNode | null;
  candidates: GraphNode[];
} {
  const scope = requested?.trim() ?? '';
  if (!scope || scope === 'repository' || scope === graph.project) {
    return { kind: 'repository', value: scope || graph.project, ids: new Set(graph.nodes.map(node => node.id)), entity: null, candidates: [] };
  }

  const pathScope = scope.replace(/^file:/, '').replace(/^\.\//, '').replace(/\/+$/, '');
  const fileIds = graph.nodes.filter(node => sourceFile(node.locator)?.replace(/^\.\//, '') === pathScope).map(node => node.id);
  if (fileIds.length) return { kind: 'file', value: pathScope, ids: new Set(fileIds), entity: null, candidates: [] };

  const pathIds = graph.nodes.filter(node => {
    const file = sourceFile(node.locator)?.replace(/^\.\//, '');
    return file === pathScope || file?.startsWith(pathScope + '/');
  }).map(node => node.id);
  if (pathIds.length) return { kind: 'path', value: pathScope, ids: new Set(pathIds), entity: null, candidates: [] };

  const candidates = findGraphNodeCandidates(graph, scope, Number.MAX_SAFE_INTEGER);
  const exact = candidates.find(node => node.id === scope);
  if (exact || candidates.length === 1) {
    const entity = exact ?? candidates[0]!;
    return { kind: 'entity', value: entity.id, ids: new Set([entity.id]), entity, candidates: [entity] };
  }
  if (candidates.length > 1) {
    const named = candidates.filter(node => normalizedMention(node.name ?? '') === normalizedMention(scope));
    if (named.length === 1) return { kind: 'entity', value: named[0]!.id, ids: new Set([named[0]!.id]), entity: named[0]!, candidates: named };
  }

  if (candidates.length > 1) return { kind: 'ambiguous', value: scope, ids: new Set(), entity: null, candidates };
  return { kind: 'missing', value: scope, ids: new Set(), entity: null, candidates: [] };
}

function orientationMetric(
  node: GraphNode,
  byId: ReadonlyMap<string, GraphNode>,
  incident: readonly GraphEdge[],
  rankBy: ScopeRankBy,
  neighborLocation: (node: GraphNode) => { file: string | null; area: string | null },
): {
  fanIn: number;
  fanOut: number;
  crossFileReach: number;
  crossAreaReach: number;
  relationshipDiversity: number;
  candidate: number;
  unresolved: number;
  semanticLinks: number;
  representationLinks: number;
  callers: number;
  callees: number;
  rankValue: number;
} {
  // One incident-edge pass, not separate resolved/candidate/inbound/outbound
  // filters plus repeated locator parsing for both incident endpoints.
  const neighborFiles = new Set<string>();
  const neighborAreas = new Set<string>();
  const resolvedKinds = new Set<string>();
  let fanIn = 0, fanOut = 0, candidate = 0, unresolved = 0;
  let semanticLinks = 0, representationLinks = 0, callers = 0, callees = 0;
  for (const edge of incident) {
    if (edge.status === 'candidate') { candidate += 1; continue; }
    if (edge.status === 'unresolved') { unresolved += 1; continue; }
    if (edge.status !== 'resolved') continue;
    resolvedKinds.add(edge.kind);
    if (edge.to === node.id) fanIn += 1;
    if (edge.from === node.id) fanOut += 1;
    const neighborId = edge.from === node.id ? edge.to : edge.from;
    const neighbor = neighborId ? byId.get(neighborId) : undefined;
    if (neighbor) {
      const { file, area } = neighborLocation(neighbor);
      if (file) neighborFiles.add(file);
      if (area) neighborAreas.add(area);
      if (neighbor.layer === 'semantic') semanticLinks += 1;
      if (neighbor.layer === 'representation') representationLinks += 1;
    }
    if (edge.kind === 'calls') {
      if (edge.to === node.id) callers += 1;
      if (edge.from === node.id) callees += 1;
    }
  }
  const metrics = {
    fanIn, fanOut, crossFileReach: neighborFiles.size,
    crossAreaReach: neighborAreas.size, relationshipDiversity: resolvedKinds.size,
    candidate, unresolved, semanticLinks, representationLinks, callers, callees,
  };
  const rankValue = rankBy === 'fan-in' ? metrics.fanIn
    : rankBy === 'fan-out' ? metrics.fanOut
      : rankBy === 'relationship-diversity' ? metrics.relationshipDiversity
        : rankBy === 'uncertainty' ? metrics.candidate + metrics.unresolved
          : metrics.crossFileReach;
  return { ...metrics, rankValue };
}

function orientationReason(metrics: ReturnType<typeof orientationMetric>, rankBy: ScopeRankBy): string {
  if (rankBy === 'fan-in') return String(metrics.fanIn) + ' resolved inbound relationship(s); ' + String(metrics.callers) + ' resolved caller(s).';
  if (rankBy === 'fan-out') return String(metrics.fanOut) + ' resolved outbound relationship(s); ' + String(metrics.callees) + ' resolved callee(s).';
  if (rankBy === 'relationship-diversity') return String(metrics.relationshipDiversity) + ' resolved relationship kind(s) across ' + String(metrics.crossFileReach) + ' neighboring file(s).';
  if (rankBy === 'uncertainty') return String(metrics.candidate) + ' candidate and ' + String(metrics.unresolved) + ' unresolved relationship(s).';
  return String(metrics.crossFileReach) + ' neighboring file(s) and ' + String(metrics.crossAreaReach) + ' neighboring area(s) through resolved relationships.';
}


type OrientationRole =
  | 'semantic'
  | 'interface'
  | 'implementation'
  | 'effects'
  | 'integration'
  | 'representation'
  | 'structural';

function orientationRole(node: GraphNode): OrientationRole {
  if (node.layer === 'semantic') return 'semantic';
  if (node.layer === 'representation') return 'representation';
  if (['route', 'api', 'ui-element', 'surface'].includes(node.kind)) return 'interface';
  if (['function', 'method', 'constructor', 'class', 'interface'].includes(node.kind)) return 'implementation';
  if (['state-binding', 'state-write', 'navigation-call', 'http-call', 'rpc-call', 'sql-reference'].includes(node.kind)) return 'effects';
  if (['provider', 'mcp', 'mcp-tool'].includes(node.kind)) return 'integration';
  return 'structural';
}

function orientationRoleStatement(role: OrientationRole, count: number, names: string[]): string {
  const examples = semanticNameList(names, 3);
  const suffix = examples ? `, including ${examples}` : '';
  if (role === 'semantic') return `Represents ${count} evidence-linked semantic concept(s)${suffix}.`;
  if (role === 'interface') return `Exposes ${count} route/API/UI interface entity or entities${suffix}.`;
  if (role === 'implementation') return `Implements ${count} callable/type entity or entities${suffix}.`;
  if (role === 'effects') return `Contains ${count} observed state/navigation/network/persistence effect entity or entities${suffix}.`;
  if (role === 'integration') return `Connects ${count} provider/tool integration entity or entities${suffix}.`;
  if (role === 'representation') return `Carries ${count} representation/layout/style observation(s)${suffix}.`;
  return `Contains ${count} additional structural entity or entities${suffix}.`;
}

interface OrientationBoundarySummary {
  edgeId: string;
  direction: 'outbound' | 'inbound';
  kind: string;
  external: { id: string; name: string; kind: string; locator: string | null };
}

function orientationDependencies(
  boundaries: OrientationBoundarySummary[],
  direction: 'outbound' | 'inbound',
  limit: number,
): Array<{
  external: OrientationBoundarySummary['external'];
  relationshipKinds: string[];
  edgeIds: string[];
  relationshipCount: number;
}> {
  const grouped = new Map<string, {
    external: OrientationBoundarySummary['external'];
    kinds: Set<string>;
    edgeIds: string[];
  }>();
  for (const boundary of boundaries) {
    if (boundary.direction !== direction) continue;
    const current = grouped.get(boundary.external.id) ?? {
      external: boundary.external,
      kinds: new Set<string>(),
      edgeIds: [],
    };
    current.kinds.add(boundary.kind);
    current.edgeIds.push(boundary.edgeId);
    grouped.set(boundary.external.id, current);
  }
  return [...grouped.values()]
    .map(item => ({
      external: item.external,
      relationshipKinds: [...item.kinds].sort(),
      edgeIds: [...new Set(item.edgeIds)].sort(),
      relationshipCount: item.edgeIds.length,
    }))
    .sort((a, b) =>
      b.relationshipCount - a.relationshipCount
      || b.relationshipKinds.length - a.relationshipKinds.length
      || a.external.name.localeCompare(b.external.name)
      || a.external.id.localeCompare(b.external.id))
    .slice(0, Math.max(1, limit));
}

function semanticNameList(names: string[], limit: number): string {
  const unique = [...new Set(names.filter(Boolean))];
  const shown = unique.slice(0, limit);
  if (!shown.length) return '';
  if (shown.length === 1) return shown[0]!;
  const suffix = unique.length > shown.length ? ` and ${unique.length - shown.length} more` : '';
  if (shown.length === 2) return shown.join(' and ') + suffix;
  return shown.slice(0, -1).join(', ') + ', and ' + shown[shown.length - 1] + suffix;
}

export type SemanticQueryDepth = 'nucleus' | 'expanded' | 'exhaustive';

async function repositorySemanticUnderstanding(
  project: string,
  graph: IntelligenceGraph,
  limit: number,
  depth: SemanticQueryDepth,
  orientationReuse?: OrientationQueryReuse,
): Promise<Record<string, unknown>> {
  // The selected exact-revision graph is the sole input to present meaning.
  // A prior review ledger, acceptance event, or recorded interpretation must
  // never outrank the current code (including for historical Git selectors).
  const truth = orientationReuse
    ? (orientationReuse.currentSemanticTruth ??= deriveCurrentSemanticTruth(graph))
    : deriveCurrentSemanticTruth(graph);
  const proven = truth.provenTechnicalScopes;
  const observed = truth.declaredConcepts.map(node => ({
    id: node.id, name: node.name, kind: node.kind, locator: node.locator,
    declared: true, evidenceCount: node.evidenceIds.length,
  }));
  const derivedAll = truth.interpretations
    .map(item => ({
      id: item.candidateId, name: item.name, description: item.description,
      kind: item.proposedKind, scope: item.scope,
      evidenceFamilies: item.evidenceFamilies,
      evidenceFamilyCount: item.evidenceFamilies.length,
      fileCount: item.sourceFileCount,
      resolvedEdgeCount: item.resolvedRelationships,
      coreness: item.coreness, factuality: item.factuality,
      sourceStatus: item.sourceStatus,
      technicalScopeProven: item.technicalScopeProven,
      proofBlockers: item.proofBlockers,
      authority: {
        source: 'selected-graph', acceptedFromHistory: false,
        technicalEvidenceUsableWithoutReview: true,
        productIntentProven: false, persisted: false,
      },
    }))
    .sort((a,b) =>
      Number(b.coreness === 'core-candidate') - Number(a.coreness === 'core-candidate')
      || b.evidenceFamilyCount - a.evidenceFamilyCount
      || b.fileCount - a.fileCount
      || a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
  const coreDerived = derivedAll.filter(x => x.coreness === 'core-candidate' && x.factuality === 'supported');
  const supportDerived = derivedAll.filter(x => x.coreness !== 'core-candidate' || x.factuality !== 'supported');
  const candidateLimit = depth === 'exhaustive' ? derivedAll.length
    : depth === 'expanded' ? Math.max(limit * 6,64)
    : Math.max(limit * 2,24);
  const bounded = derivedAll.slice(0,candidateLimit);
  const censusExhausted = truth.counts.candidatePopulationExhausted;
  const projectedExhausted = censusExhausted && bounded.length === derivedAll.length;
  const source = proven.length ? 'current-source-proven'
    : observed.length ? 'current-source-declared'
      : derivedAll.length ? 'current-source-derived' : 'structural-only';
  const primary = proven.length ? proven.map(x => x.scope)
    : observed.length ? observed.map(x=>x.name) : coreDerived.length
      ? coreDerived.map(x=>x.name) : derivedAll.map(x=>x.name);
  const coverageNote = truth.exclusions.completeForEligibleSources
    ? 'All eligible source files were analyzed.'
    : 'Source coverage is incomplete; absence and exhaustive conclusions are unavailable.';
  const sourceIdentity = graph.sourceState?.kind === 'working-tree'
    ? 'working tree ' + graph.sourceFingerprint + ' (HEAD ' + graph.sourceState.headRevision + ')'
    : graph.repositoryRevision ?? 'an unavailable revision';
  const summary = primary.length
    ? 'Current source understanding of ' + project + ' at ' + sourceIdentity
      + ': ' + truth.counts.provenTechnicalScopes + ' independently proven technical source scope(s), '
      + truth.counts.sourceDeclaredConcepts + ' source-declared semantic concept(s), '
      + truth.counts.supportedInterpretations + ' source-supported interpretation(s). '
      + 'Leading evidence-backed areas: ' + semanticNameList(primary,6) + '. '
      + coverageNote + ' These facts do not establish desired product intent or runtime execution.'
    : 'No currently source-proven technical scopes or semantic declarations were found for '
      + project + '. ' + coverageNote + ' DI must not reuse older acceptance as current truth.';
  const supportingLimit=Math.max(limit*2,24);
  const derivedLayer = depth === 'nucleus' ? [] : depth === 'exhaustive'
    ? bounded
    : [...coreDerived.filter(x=>bounded.includes(x)),...supportDerived.filter(x=>bounded.includes(x)).slice(0,supportingLimit)];
  const provenLayer = depth === 'nucleus' ? [] : depth === 'exhaustive'
    ? proven : proven.slice(0,supportingLimit);
  const observedLayer = depth === 'nucleus' ? [] : depth === 'exhaustive'
    ? observed : observed.slice(0,supportingLimit);
  const nextDepth = depth === 'nucleus' ? 'expanded'
    : depth === 'expanded' ? 'exhaustive' : null;
  return {
    source, depth, summary,
    graphId: graph.graphId,
    revision: graph.repositoryRevision,
    analyzerVersion: graph.analyzerVersion,
    authority: {
      source: 'selected-exact-graph',
      durable: false,
      acceptedCount: 0,
      verifiedCount: 0,
      acceptanceImpliesVerification: false,
      previouslyAcceptedMeaningsNotConsulted: true,
      currentProvenTechnicalScopeCount: proven.length,
      currentSourceDeclaredCount: observed.length,
      currentSourceSupportedInterpretationCount: truth.counts.supportedInterpretations,
    },
    ...(proven.length ? { meanings: proven.slice(0,limit) } : {}),
    ...(!proven.length && observed.length ? { concepts: observed.slice(0,limit) } : {}),
    ...(!proven.length && !observed.length && derivedAll.length ? { candidates: (coreDerived.length ? coreDerived : derivedAll).slice(0,limit) } : {}),
    layers: {
      proven: { count: proven.length, returned: provenLayer.length, items: provenLayer,
        authority: 'current-source-proven' },
      observed: { count: observed.length, returned: observedLayer.length, items: observedLayer,
        authority: 'current-source-declared' },
      derived: {
        eligibleCount: derivedAll.length, returned: derivedLayer.length,
        exhausted: projectedExhausted, truncated: !projectedExhausted,
        coreCandidateCount: coreDerived.length,
        coreReturned: derivedLayer.filter(x=>x.coreness==='core-candidate'&&x.factuality==='supported').length,
        supportingCandidateCount: supportDerived.length,
        supportingReturned: derivedLayer.filter(x=>x.coreness!=='core-candidate'||x.factuality!=='supported').length,
        supportingPresentationTruncated: depth === 'expanded' && supportDerived.length > supportingLimit,
        factualityNeedsReview: derivedAll.filter(x=>x.factuality!=='supported').length,
        items: derivedLayer, authority: 'current-source-interpretation-not-product-intent',
      },
      accepted: { count: 0, returned: 0, items: [],
        authority: 'not-a-current-source-evidence-input' },
    },
    completeness: {
      requestedDepth: depth,
      semanticCandidateUniverseExhausted: censusExhausted && depth === 'exhaustive',
      candidateOperationalLimit: null,
      eligibleSourceCoverageComplete: truth.exclusions.completeForEligibleSources,
      unsupportedFiles: truth.exclusions.unsupportedFiles,
      claim: depth === 'exhaustive'
        ? (censusExhausted ? 'exhaustive-derived-candidate-census' : 'exhaustive-request-incomplete')
        : 'non-exhaustive-semantic-answer',
      repositoryOmissionMeansAbsent: false,
      candidateOmissionWithinExhaustedCensusMeansAbsent: depth === 'exhaustive' && censusExhausted,
      expandedCoreCoverageComplete: depth !== 'expanded' ? null : censusExhausted,
      expandedSupportingPresentationComplete: depth !== 'expanded' ? null : supportDerived.length <= supportingLimit,
    },
    expansion: {
      currentDepth: depth, nextDepth,
      availableDepths: ['nucleus','expanded','exhaustive'],
      note: nextDepth
        ? 'The same exact graph can be expanded to ' + nextDepth + ' without consulting prior semantic history.'
        : 'Exhaustive depth enumerates the current qualified candidate census, not product intent.',
    },
    policy: {
      builtOnlyFromSelectedGraph: true,
      historicalAcceptanceNeverInput: true,
      technicalSourceFactsNeedNoManualReview: true,
      sourceDerivedInterpretationDoesNotProveProductIntent: true,
      omissionIsNotAbsenceOutsideDeclaredCompleteScope: true,
      persisted: false,
    },
  };
}

// Per-investigation, revision-pinned orientation work. Never shared globally:
 // batches can resolve distinct graph snapshots even for the same project.
type OrientationQueryReuse = {
  graph: IntelligenceGraph;
  byId?: Map<string, GraphNode>;
  incidentByNode?: Map<string, GraphEdge[]>;
  metrics?: Map<string, ReturnType<typeof orientationMetric>>;
  rankBy?: ScopeRankBy;
  semanticCensus?: ReturnType<typeof bootstrapSemanticCandidates>;
  currentSemanticTruth?: ReturnType<typeof deriveCurrentSemanticTruth>;
};

export async function scopeOrientation(input: {
  project: string;
  scope?: string | undefined;
  ref?: string | undefined;
  graphId?: string | undefined;
  rankBy?: ScopeRankBy | undefined;
  semanticDepth?: SemanticQueryDepth | undefined;
  limit?: number | undefined;
  orientationReuse?: OrientationQueryReuse | undefined;
  semanticSummaryOnly?: boolean | undefined;
}): Promise<Record<string, unknown>> {
  // Reuse is valid only for an exact graph identity selected by the caller.
  // A ref selector needs fresh resolution: never infer ref equivalence from
  // project identity or carry indexes from an unrelated graph snapshot.
  const orientationStarted = Date.now();
  // Request-local timings: no second graph, persisted trace or question text.
  const phaseMs = { graphAccess: 0, scopeSelection: 0, adjacencyIndex: 0,
    rankingAndRoles: 0, semanticUnderstanding: 0 };
  const candidateReuse = input.orientationReuse;
  const reusable = candidateReuse && candidateReuse.graph.project === input.project
    && !input.ref
    && input.graphId === candidateReuse.graph.graphId
    ? candidateReuse : undefined;
  const graph = reusable?.graph ?? await currentGraph(input.project, input.ref, input.graphId);
  phaseMs.graphAccess = Date.now() - orientationStarted;
  const rankBy = input.rankBy ?? 'cross-file';
  const limit = Math.max(input.limit ?? 12, 1);
  const selected = scopeNodeIds(graph, input.scope);
  phaseMs.scopeSelection = Date.now() - orientationStarted - phaseMs.graphAccess;

  if (selected.kind === 'ambiguous') {
    return {
      project: input.project,
      graphId: graph.graphId,
      revision: graph.repositoryRevision,
      ambiguous: true,
      scope: { kind: selected.kind, value: selected.value },
      candidates: selected.candidates.map(node => ({ id: node.id, name: displayName(node), kind: node.kind, layer: node.layer ?? 'structural', locator: node.locator })),
      policy: { subjectiveImportanceScore: false, persisted: false },
    };
  }
  if (selected.kind === 'missing') {
    return {
      project: input.project,
      graphId: graph.graphId,
      revision: graph.repositoryRevision,
      ambiguous: false,
      scope: { kind: selected.kind, value: selected.value },
      keyEntities: [],
      summary: 'No graph scope matching "' + String(selected.value) + '" was observed.',
      coverage: compactCoverage(graph),
      policy: { subjectiveImportanceScore: false, persisted: false },
    };
  }

  // Ordinary repository-description questions need the source-backed semantic
  // explanation, not a complete ranking of every structural node in W.
  // Direct orient_scope still returns full ranked entities and boundaries.
  if (selected.kind === 'repository' && input.semanticSummaryOnly) {
    const semanticStarted = Date.now();
    const understanding = await repositorySemanticUnderstanding(
      input.project, graph, limit, input.semanticDepth ?? 'nucleus', reusable);
    phaseMs.semanticUnderstanding = Date.now() - semanticStarted;
    return {
      project: input.project,
      graphId: graph.graphId,
      revision: graph.repositoryRevision,
      ambiguous: false,
      scope: { kind: 'repository', value: selected.value,
        nodeCount: selected.ids.size, resolvedBoundaryCount: 0 },
      rankBy,
      summary: understanding.summary,
      semanticUnderstanding: understanding,
      projection: { kind: 'repository-semantic-summary',
        structuralOrientationMaterialized: false, detailTool: 'orient_scope' },
      observability: {
        owner: 'di-query-orientation', graphId: graph.graphId,
        revision: graph.repositoryRevision, phaseMs,
        totalMeasuredMs: Date.now() - orientationStarted,
        ephemeral: true,
        note: 'Request-local timings; no source content, credentials or question text are logged or retained.',
      },
      coverage: compactCoverage(graph),
      policy: {
        subjectiveImportanceScore: false, rankFacet: rankBy,
        evidenceLinked: true, summaryInfersProductIntent: false,
        persisted: false,
        note: 'Semantic summary selects current graph evidence; detailed structural ranking is available through orient_scope.',
      },
    };
  }

  const byId = reusable?.byId ?? new Map(graph.nodes.map(node => [node.id, node]));
  if (reusable) reusable.byId = byId;
  let scopedIds = selected.ids;
  if (selected.kind === 'entity' && selected.entity) {
    scopedIds = new Set([selected.entity.id]);
    let frontier = [selected.entity.id];
    for (let depth = 0; depth < 2 && frontier.length && scopedIds.size < 300; depth += 1) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const edge of graph.edges) {
          if (edge.status !== 'resolved' || (edge.from !== id && edge.to !== id)) continue;
          const neighbor = edge.from === id ? edge.to : edge.from;
          if (neighbor && !scopedIds.has(neighbor) && scopedIds.size < 300) {
            scopedIds.add(neighbor);
            next.push(neighbor);
          }
        }
      }
      frontier = next;
    }
  }

  const nodes = [...scopedIds].map(id => byId.get(id)).filter((node): node is GraphNode => Boolean(node));
  const scopedSet = new Set(nodes.map(node => node.id));
  let incidentByNode = reusable?.incidentByNode;
  if (!incidentByNode) {
    incidentByNode = new Map<string, GraphEdge[]>();
    for (const edge of graph.edges) {
      if (edge.from) {
        const current = incidentByNode.get(edge.from) ?? [];
        current.push(edge);
        incidentByNode.set(edge.from, current);
      }
      if (edge.to && edge.to !== edge.from) {
        const current = incidentByNode.get(edge.to) ?? [];
        current.push(edge);
        incidentByNode.set(edge.to, current);
      }
    }
    if (reusable) reusable.incidentByNode = incidentByNode;
  }

  phaseMs.adjacencyIndex = Date.now() - orientationStarted
    - phaseMs.graphAccess - phaseMs.scopeSelection;
  // The ranked list and role summaries inspect the same scoped nodes at the
  // same graph revision/rank criterion. Reuse metrics per node within this
  // single orientation, never across revisions or distinct graph contexts.
  if (reusable && reusable.rankBy !== rankBy) {
    delete reusable.metrics;
    reusable.rankBy = rankBy;
  }
  const metricCache = reusable?.metrics ?? new Map<string, ReturnType<typeof orientationMetric>>();
  if (reusable) reusable.metrics = metricCache;
  // Node locations are stable inside the same exact-revision graph. Derive
  // path/area once rather than parsing the same neighbor locator for each edge.
  const sourceLocationById = new Map<string, { file: string | null; area: string | null }>();
  const neighborLocation = (node: GraphNode) => {
    const cached = sourceLocationById.get(node.id);
    if (cached) return cached;
    const file = sourceFile(node.locator);
    const area = file ? (() => {
      const parts = (file.startsWith('./') ? file.slice(2) : file).split('/');
      return parts[0] === 'src' && parts[1] ? 'src/' + parts[1] : parts[0] ?? null;
    })() : null;
    const location = { file, area };
    sourceLocationById.set(node.id, location);
    return location;
  };
  const scopedMetrics = (node: GraphNode): ReturnType<typeof orientationMetric> => {
    const existing = metricCache.get(node.id);
    if (existing) return existing;
    const calculated = orientationMetric(node, byId, incidentByNode.get(node.id) ?? [], rankBy, neighborLocation);
    metricCache.set(node.id, calculated);
    return calculated;
  };

  const preferredKinds = new Set(['feature','capability','route','api','mcp','provider','file','function','method','class','interface','constructor']);
  const ranked = nodes
    .map(node => ({ node, metrics: scopedMetrics(node) }))
    .sort((a, b) =>
      b.metrics.rankValue - a.metrics.rankValue
      || Number(preferredKinds.has(b.node.kind)) - Number(preferredKinds.has(a.node.kind))
      || b.metrics.relationshipDiversity - a.metrics.relationshipDiversity
      || displayName(a.node).localeCompare(displayName(b.node)));

  const meaningful = ranked.filter(item => preferredKinds.has(item.node.kind));
  const keySource = meaningful.length >= Math.min(limit, 5) ? meaningful : ranked;
  const keyEntities = keySource.slice(0, limit).map(({ node, metrics }) => ({
    id: node.id,
    name: displayName(node),
    kind: node.kind,
    layer: node.layer ?? 'structural',
    locator: node.locator,
    metrics,
    reason: orientationReason(metrics, rankBy),
  }));

  const boundary = graph.edges
    .filter(edge => edge.status === 'resolved' && edge.from && edge.to && scopedSet.has(edge.from) !== scopedSet.has(edge.to));
  const boundarySummaries: OrientationBoundarySummary[] = boundary.map(edge => {
    const outbound = scopedSet.has(edge.from!);
    const externalId = outbound ? edge.to! : edge.from!;
    const external = byId.get(externalId);
    return {
      edgeId: edge.id,
      direction: outbound ? ('outbound' as const) : ('inbound' as const),
      kind: edge.kind,
      external: { id: externalId, name: displayName(external, externalId), kind: external?.kind ?? 'unknown', locator: external?.locator ?? null },
    };
  });

  const roleOrder: OrientationRole[] = ['semantic', 'interface', 'implementation', 'effects', 'integration', 'representation', 'structural'];
  const roleMembers = new Map<OrientationRole, GraphNode[]>();
  // Group once, in original graph order so stable tied rankings remain exact.
  for (const node of nodes) {
    const role = orientationRole(node);
    const members = roleMembers.get(role);
    if (members) members.push(node);
    else roleMembers.set(role, [node]);
  }
  const roleGroups = roleOrder.flatMap(role => {
    const members = roleMembers.get(role) ?? [];
    if (!members.length) return [];
    const sorted = members
      .map(node => ({ node, metrics: scopedMetrics(node) }))
      .sort((a, b) =>
        b.metrics.rankValue - a.metrics.rankValue
        || b.metrics.relationshipDiversity - a.metrics.relationshipDiversity
        || displayName(a.node).localeCompare(displayName(b.node)));
    return [{
      role,
      count: members.length,
      entities: sorted.slice(0, limit).map(({ node, metrics }) => ({
        id: node.id,
        name: displayName(node),
        kind: node.kind,
        layer: node.layer ?? 'structural',
        locator: node.locator,
        metrics,
      })),
      evidenceNodeIds: members.map(node => node.id).sort(),
    }];
  });
  const dependencies = {
    outbound: orientationDependencies(boundarySummaries, 'outbound', limit),
    inbound: orientationDependencies(boundarySummaries, 'inbound', limit),
  };
  const responsibilities = roleGroups
    .filter(group => group.role !== 'structural' || roleGroups.length === 1)
    .slice(0, 6)
    .map(group => ({
      kind: group.role,
      statement: orientationRoleStatement(group.role, group.count, group.entities.map(item => item.name)),
      evidenceNodeIds: [...group.evidenceNodeIds],
    }));
  if (dependencies.outbound.length) {
    const edgeIds = dependencies.outbound.flatMap(item => item.edgeIds);
    responsibilities.push({
      kind: 'outbound-dependencies' as any,
      statement: `Depends outward on ${dependencies.outbound.length} observed external target(s) through ${new Set(dependencies.outbound.flatMap(item => item.relationshipKinds)).size} resolved relationship kind(s).`,
      evidenceNodeIds: dependencies.outbound.map(item => item.external.id),
      evidenceEdgeIds: [...new Set(edgeIds)].sort(),
    } as any);
  }
  if (dependencies.inbound.length) {
    const edgeIds = dependencies.inbound.flatMap(item => item.edgeIds);
    responsibilities.push({
      kind: 'inbound-dependents' as any,
      statement: `Receives ${dependencies.inbound.length} observed external dependent/source target(s) through ${new Set(dependencies.inbound.flatMap(item => item.relationshipKinds)).size} resolved relationship kind(s).`,
      evidenceNodeIds: dependencies.inbound.map(item => item.external.id),
      evidenceEdgeIds: [...new Set(edgeIds)].sort(),
    } as any);
  }

  const nodeKinds: Record<string, number> = {};
  for (const node of nodes) nodeKinds[node.kind] = (nodeKinds[node.kind] ?? 0) + 1;
  const relationshipKinds: Record<string, number> = {};
  for (const edge of graph.edges.filter(edge => edge.status === 'resolved' && ((edge.from && scopedSet.has(edge.from)) || (edge.to && scopedSet.has(edge.to))))) {
    relationshipKinds[edge.kind] = (relationshipKinds[edge.kind] ?? 0) + 1;
  }

  const uncertainty = ranked
    .filter(item => item.metrics.candidate + item.metrics.unresolved > 0)
    .sort((a,b) => (b.metrics.candidate + b.metrics.unresolved) - (a.metrics.candidate + a.metrics.unresolved))
    .slice(0, limit)
    .map(({node,metrics}) => ({ id: node.id, name: displayName(node), kind: node.kind, locator: node.locator, candidate: metrics.candidate, unresolved: metrics.unresolved }));

  phaseMs.rankingAndRoles = Date.now() - orientationStarted
    - phaseMs.graphAccess - phaseMs.scopeSelection - phaseMs.adjacencyIndex;
  const semanticStarted = Date.now();
  const semanticUnderstanding = selected.kind === 'repository'
    ? await repositorySemanticUnderstanding(input.project, graph, limit, input.semanticDepth ?? 'nucleus', reusable)
    : null;
  phaseMs.semanticUnderstanding = Date.now() - semanticStarted;

  return {
    project: input.project,
    graphId: graph.graphId,
    revision: graph.repositoryRevision,
    ambiguous: false,
    scope: {
      kind: selected.kind,
      value: selected.value,
      nodeCount: nodes.length,
      resolvedBoundaryCount: boundary.length,
    },
    rankBy,
    summary: semanticUnderstanding
      ? String(semanticUnderstanding.summary)
      : responsibilities.length
        ? responsibilities.slice(0, 3).map(item => item.statement).join(' ')
        : String(nodes.length) + ' graph entities are in the selected ' + selected.kind + ' scope; no stronger bounded responsibility synthesis was available.',
    semanticUnderstanding,
    observability: {
      owner: 'di-query-orientation',
      graphId: graph.graphId,
      revision: graph.repositoryRevision,
      phaseMs,
      totalMeasuredMs: Date.now() - orientationStarted,
      ephemeral: true,
      note: 'Request-local timings; no source content, credentials or question text are logged or retained.',
    },
    responsibilities,
    roleGroups,
    dependencies,
    nodeKinds: Object.entries(nodeKinds).sort((a,b) => b[1]-a[1]).map(([kind,count]) => ({kind,count})),
    relationshipKinds: Object.entries(relationshipKinds).sort((a,b) => b[1]-a[1]).map(([kind,count]) => ({kind,count})),
    keyEntities,
    boundaries: boundarySummaries.slice(0, limit * 2),
    uncertainty,
    nextInspections: keyEntities.slice(0, Math.min(5, keyEntities.length)).map(item => ({ id: item.id, name: item.name, locator: item.locator, reason: item.reason })),
    coverage: compactCoverage(graph),
    policy: {
      subjectiveImportanceScore: false,
      rankFacet: rankBy,
      evidenceLinked: true,
      responsibilitySynthesis: 'observed-role-groups',
      dependencyAggregation: 'resolved-boundary-edges',
      summaryInfersProductIntent: false,
      persisted: false,
      note: 'Orientation ranks and synthesizes observed graph facets only. It does not assign architectural quality, severity, product priority, or product intent.',
    },
  };
}


const INTERFACE_SURFACE_KINDS = new Set(['surface', 'route', 'ui-element', 'dom-interaction']);
const INTERFACE_STATE_KINDS = new Set(['state-binding', 'state-write']);
const INTERFACE_INTERACTION_KINDS = new Set(['ui-element', 'dom-interaction', 'interaction-handler', 'component-prop-handler', 'component-prop-binding']);
const INTERFACE_TRANSITION_KINDS = new Set(['navigation-call', 'route-reference', 'route']);
const INTERFACE_EFFECT_KINDS = new Set(['http-call', 'rpc-call', 'sql-reference', 'mcp-tool']);
const INTERFACE_REPRESENTATION_KINDS = new Set(['css-class-reference', 'css-selector', 'css-at-rule', 'css-custom-property']);
const INTERACTION_MECHANISM_NODE_KINDS = new Set(['component-prop-binding', 'component-prop-handler', 'interaction-handler', 'dom-interaction']);
const DIRECT_CONSEQUENCE_KINDS = new Set(['state-write', 'navigation-call', 'http-call', 'rpc-call']);
const INTERACTION_FAMILY_ORDER = ['pointer', 'drop', 'drag', 'scroll', 'click', 'focus', 'keyboard', 'input', 'submit', 'context-menu', 'touch', 'mouse'] as const;
type InteractionFamily = typeof INTERACTION_FAMILY_ORDER[number];

function interactionFamily(prop: string): InteractionFamily | null {
  if (/^on(?:Stage)?Pointer[A-Z]/u.test(prop)) return 'pointer';
  if (prop === 'onDrop') return 'drop';
  if (/^onDrag[A-Z]?/u.test(prop)) return 'drag';
  if (/^on(?:Scroll|Wheel)/u.test(prop)) return 'scroll';
  if (/^on(?:Double)?Click(?:Capture)?$/u.test(prop)) return 'click';
  if (prop === 'onFocus' || prop === 'onBlur') return 'focus';
  if (/^onKey[A-Z]/u.test(prop)) return 'keyboard';
  if (['onChange', 'onInput', 'onBeforeInput'].includes(prop) || /^on[A-Za-z0-9]*Change$/u.test(prop)) return 'input';
  if (prop === 'onSubmit' || prop === 'onSubmitCapture') return 'submit';
  if (prop === 'onContextMenu') return 'context-menu';
  if (/^onTouch[A-Z]/u.test(prop)) return 'touch';
  if (/^onMouse[A-Z]/u.test(prop)) return 'mouse';
  return null;
}

function objectValue(node: GraphNode): Record<string, unknown> {
  return node.value && typeof node.value === 'object' && !Array.isArray(node.value)
    ? node.value as Record<string, unknown>
    : {};
}

interface InterfaceProjectionItem {
  id: string;
  name: string;
  kind: string;
  layer: string;
  locator: string;
  sourceFile: string | null;
  value: unknown;
  resolvedRelationshipCount: number;
  links: Array<{
    edgeId: string;
    kind: string;
    direction: 'outbound' | 'inbound';
    neighbor: { id: string; name: string; kind: string; locator: string | null } | null;
  }>;
  projectionRole?: 'surface' | 'surface-owner';
}

function interfaceProjectionItem(
  node: GraphNode,
  byId: Map<string, GraphNode>,
  incident: GraphEdge[],
): InterfaceProjectionItem {
  const resolved = incident.filter(edge => edge.status === 'resolved');
  const links: InterfaceProjectionItem['links'] = resolved.slice(0, 8).map(edge => {
    const outbound = edge.from === node.id;
    const neighborId = outbound ? edge.to : edge.from;
    const neighbor = neighborId ? byId.get(neighborId) : undefined;
    return {
      edgeId: edge.id,
      kind: edge.kind,
      direction: outbound ? 'outbound' : 'inbound',
      neighbor: neighborId ? {
        id: neighborId,
        name: displayName(neighbor, neighborId),
        kind: neighbor?.kind ?? 'unknown',
        locator: neighbor?.locator ?? null,
      } : null,
    };
  });
  return {
    id: node.id,
    name: displayName(node),
    kind: node.kind,
    layer: node.layer ?? 'structural',
    locator: node.locator,
    sourceFile: sourceFile(node.locator),
    value: node.value ?? null,
    resolvedRelationshipCount: resolved.length,
    links,
  };
}

export async function interfaceProjection(input: {
  project: string;
  scope?: string | undefined;
  ref?: string | undefined;
  graphId?: string | undefined;
  limit?: number | undefined;
}): Promise<Record<string, unknown>> {
  const graph = await currentGraph(input.project, input.ref, input.graphId);
  const limit = Math.max(input.limit ?? 20, 1);
  const selected = scopeNodeIds(graph, input.scope);

  if (selected.kind === 'ambiguous') {
    return {
      project: input.project,
      graphId: graph.graphId,
      revision: graph.repositoryRevision,
      ambiguous: true,
      scope: { kind: selected.kind, value: selected.value },
      candidates: selected.candidates.map(node => ({
        id: node.id,
        name: displayName(node),
        kind: node.kind,
        layer: node.layer ?? 'structural',
        locator: node.locator,
      })),
      policy: { deterministic: true, persisted: false, semanticAuthority: false },
    };
  }
  if (selected.kind === 'missing') {
    return {
      project: input.project,
      graphId: graph.graphId,
      revision: graph.repositoryRevision,
      ambiguous: false,
      scope: { kind: selected.kind, value: selected.value },
      summary: 'No graph scope matching "' + String(selected.value) + '" was observed.',
      surfaces: [],
      state: [],
      interactions: [],
      interactionMechanisms: { total: 0, families: [] },
      transitions: [],
      effects: [],
      representation: [],
      runtimeObservationContract: interfaceRuntimeObservationContract(),
      coverage: compactCoverage(graph),
      policy: { deterministic: true, persisted: false, semanticAuthority: false },
    };
  }

  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  let scopedIds = selected.ids;
  if (selected.kind === 'entity' && selected.entity) {
    scopedIds = new Set([selected.entity.id]);
    let frontier = [selected.entity.id];
    for (let depth = 0; depth < 2 && frontier.length && scopedIds.size < 500; depth += 1) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const edge of graph.edges) {
          if (edge.status !== 'resolved' || (edge.from !== id && edge.to !== id)) continue;
          const neighbor = edge.from === id ? edge.to : edge.from;
          if (neighbor && !scopedIds.has(neighbor) && scopedIds.size < 500) {
            scopedIds.add(neighbor);
            next.push(neighbor);
          }
        }
      }
      frontier = next;
    }
  }

  const nodes = [...scopedIds].map(id => byId.get(id)).filter((node): node is GraphNode => Boolean(node));
  const scopedSet = new Set(nodes.map(node => node.id));
  const incidentByNode = new Map<string, GraphEdge[]>();
  const touchingEdges: GraphEdge[] = [];
  for (const edge of graph.edges) {
    const touches = Boolean((edge.from && scopedSet.has(edge.from)) || (edge.to && scopedSet.has(edge.to)));
    if (!touches) continue;
    touchingEdges.push(edge);
    for (const endpoint of [edge.from, edge.to]) {
      if (!endpoint) continue;
      const current = incidentByNode.get(endpoint) ?? [];
      current.push(edge);
      incidentByNode.set(endpoint, current);
    }
  }

  const projectionCandidates = new Map(nodes.map(node => [node.id, node]));
  for (const edge of touchingEdges) {
    if (edge.status !== 'resolved') continue;
    for (const endpoint of [edge.from, edge.to]) {
      if (!endpoint || projectionCandidates.has(endpoint)) continue;
      const node = byId.get(endpoint);
      if (node) projectionCandidates.set(endpoint, node);
    }
  }

  const projectNodes = (kinds: Set<string>) => [...projectionCandidates.values()]
    .filter(node => kinds.has(node.kind))
    .sort((a, b) =>
      (incidentByNode.get(b.id)?.filter(edge => edge.status === 'resolved').length ?? 0)
      - (incidentByNode.get(a.id)?.filter(edge => edge.status === 'resolved').length ?? 0)
      || displayName(a).localeCompare(displayName(b)))
    .slice(0, limit)
    .map(node => interfaceProjectionItem(node, byId, incidentByNode.get(node.id) ?? []));

  const explicitSurfaces = projectNodes(INTERFACE_SURFACE_KINDS).map(item => ({ ...item, projectionRole: 'surface' }));
  const interfaceEvidenceKinds = new Set([
    ...INTERFACE_INTERACTION_KINDS,
    ...INTERFACE_STATE_KINDS,
    ...INTERFACE_TRANSITION_KINDS,
    ...INTERFACE_EFFECT_KINDS,
  ]);
  const surfaceOwners = nodes
    .filter(node => ['function', 'method', 'class', 'interface', 'file'].includes(node.kind))
    .filter(node => /\.(?:tsx|jsx)$/iu.test(sourceFile(node.locator) ?? ''))
    .filter(node => (incidentByNode.get(node.id) ?? []).some(edge => {
      if (edge.status !== 'resolved') return false;
      const neighborId = edge.from === node.id ? edge.to : edge.from;
      const neighbor = neighborId ? byId.get(neighborId) : undefined;
      return Boolean(neighbor && interfaceEvidenceKinds.has(neighbor.kind));
    }))
    .sort((a, b) =>
      (incidentByNode.get(b.id)?.filter(edge => edge.status === 'resolved').length ?? 0)
      - (incidentByNode.get(a.id)?.filter(edge => edge.status === 'resolved').length ?? 0)
      || displayName(a).localeCompare(displayName(b)))
    .slice(0, limit)
    .map(node => ({
      ...interfaceProjectionItem(node, byId, incidentByNode.get(node.id) ?? []),
      projectionRole: 'surface-owner',
    }));
  const surfaces = [...explicitSurfaces, ...surfaceOwners]
    .filter((item, index, all) => all.findIndex(other => other.id === item.id) === index)
    .slice(0, limit);
  const state = projectNodes(INTERFACE_STATE_KINDS);
  const interactions = projectNodes(INTERFACE_INTERACTION_KINDS);
  const transitions = projectNodes(INTERFACE_TRANSITION_KINDS);
  const effects = projectNodes(INTERFACE_EFFECT_KINDS);
  const representation = projectNodes(INTERFACE_REPRESENTATION_KINDS);

  const mechanismItems = [...projectionCandidates.values()]
    .filter(node => INTERACTION_MECHANISM_NODE_KINDS.has(node.kind))
    .map(node => {
      const value = objectValue(node);
      const prop = typeof value.prop === 'string' ? value.prop : null;
      if (!prop) return null;
      const family = interactionFamily(prop);
      if (!family) return null;
      const component = typeof value.component === 'string' ? value.component : null;
      const declaredHandler = typeof value.handler === 'string' ? value.handler : null;
      const handlerEdge = (incidentByNode.get(node.id) ?? []).find(edge =>
        edge.status === 'resolved' && edge.from === node.id && edge.kind === 'binds_to' && Boolean(edge.to));
      const handlerNode = handlerEdge?.to ? byId.get(handlerEdge.to) : undefined;
      const directConsequences = handlerNode ? graph.edges
        .filter(edge =>
          edge.status === 'resolved'
          && edge.from === handlerNode.id
          && edge.kind === 'invokes'
          && Boolean(edge.to)
          && DIRECT_CONSEQUENCE_KINDS.has(byId.get(edge.to!)?.kind ?? ''))
        .slice(0, 20)
        .map(edge => {
          const consequence = byId.get(edge.to!);
          return {
            edgeId: edge.id,
            relationshipKind: edge.kind,
            id: consequence!.id,
            kind: consequence!.kind,
            name: displayName(consequence!),
            locator: consequence!.locator,
            value: consequence!.value ?? null,
            evidence: edge.evidence ?? [],
            proof: 'resolved-handler-direct-edge',
          };
        }) : [];
      return {
        id: node.id,
        family,
        component,
        prop,
        declaredHandler,
        resolvedHandler: handlerNode ? {
          id: handlerNode.id,
          name: displayName(handlerNode),
          kind: handlerNode.kind,
          locator: handlerNode.locator,
        } : null,
        directConsequences,
        evidence: {
          nodeId: node.id,
          nodeKind: node.kind,
          locator: node.locator,
          sourceFile: sourceFile(node.locator),
          plane: 'source',
        },
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .sort((a, b) =>
      INTERACTION_FAMILY_ORDER.indexOf(a.family) - INTERACTION_FAMILY_ORDER.indexOf(b.family)
      || String(a.component ?? '').localeCompare(String(b.component ?? ''))
      || a.prop.localeCompare(b.prop)
      || a.id.localeCompare(b.id));
  const mechanismSampleLimit = limit;
  const resolvedHandlerCount = mechanismItems.filter(item => item.resolvedHandler).length;
  const directConsequenceMechanismCount = mechanismItems.filter(item => item.directConsequences.length > 0).length;
  const directConsequenceCount = mechanismItems.reduce((sum, item) => sum + item.directConsequences.length, 0);
  const interactionMechanisms = {
    total: mechanismItems.length,
    resolvedHandlerCount,
    unresolvedHandlerCount: mechanismItems.length - resolvedHandlerCount,
    directConsequenceMechanismCount,
    directConsequenceCount,
    families: INTERACTION_FAMILY_ORDER
      .map(family => {
        const familyItems = mechanismItems.filter(item => item.family === family);
        return {
          family,
          count: familyItems.length,
          items: familyItems.slice(0, mechanismSampleLimit),
        };
      })
      .filter(group => group.count > 0),
    policy: {
      sourceObservedOnly: true,
      declaredHandlerIsNotResolvedHandler: true,
      runtimeOccurrenceProven: false,
      stateEffectsInferred: false,
      directConsequencesRequireResolvedHandler: true,
      directConsequencesRequireResolvedInvokesEdge: true,
    },
  };

  const uncertaintyEdges = touchingEdges.filter(edge => edge.status !== 'resolved');
  const runtimeSources = graph.sources.filter(isInterfaceRuntimeObservationSource);
  const observedKinds = new Set(nodes.map(node => node.kind));
  const unknowns: string[] = [];
  if (!runtimeSources.length) {
    unknowns.push('Rendered visibility, geometry, stacking, scroll ownership, pointer/focus ownership, and actual runtime state transitions are not proven by source-only evidence.');
  }
  if (!state.length) unknowns.push('No source-derived state binding/write nodes were observed in this scope.');
  if (!representation.length) unknowns.push('No CSS representation nodes were observed in this scope; layout/visibility behavior may require source or runtime inspection.');

  const combined = [...surfaces, ...state, ...interactions, ...transitions, ...effects]
    .filter((item, index, all) => all.findIndex(other => other.id === item.id) === index)
    .sort((a: any, b: any) => Number(b.resolvedRelationshipCount ?? 0) - Number(a.resolvedRelationshipCount ?? 0));

  return {
    project: input.project,
    graphId: graph.graphId,
    revision: graph.repositoryRevision,
    ambiguous: false,
    scope: {
      kind: selected.kind,
      value: selected.value,
      nodeCount: nodes.length,
      neighborhoodDepth: selected.kind === 'entity' ? 2 : 0,
    },
    summary: [
      surfaces.length ? String(surfaces.length) + ' surface/route item(s)' : 'no surface/route items',
      state.length ? String(state.length) + ' state item(s)' : 'no state items',
      interactions.length ? String(interactions.length) + ' interaction item(s)' : 'no interaction items',
      mechanismItems.length ? String(mechanismItems.length) + ' source-observed interaction mechanism(s)' : 'no classified interaction mechanisms',
      transitions.length ? String(transitions.length) + ' transition item(s)' : 'no transition items',
      effects.length ? String(effects.length) + ' external/persistence effect item(s)' : 'no external/persistence effects',
    ].join('; ') + ' observed in the selected scope.',
    capabilities: {
      surfaces: surfaces.length > 0,
      state: state.length > 0,
      interactions: interactions.length > 0,
      interactionMechanisms: mechanismItems.length > 0,
      transitions: transitions.length > 0,
      effects: effects.length > 0,
      representation: representation.length > 0,
      runtimeObservations: runtimeSources.length > 0,
    },
    surfaces,
    state,
    interactions,
    interactionMechanisms,
    transitions,
    effects,
    representation,
    investigation: investigationSelection(graph, 'interface', { nodeIds: combined.map(item => item.id), edgeIds: combined.flatMap(item => item.links.map(link => link.edgeId)), scope: { kind: selected.kind, value: selected.value }, page: { limit } }),
    runtimeObservationContract: interfaceRuntimeObservationContract(),
    runtimeObservations: {
      available: runtimeSources.length > 0,
      sources: runtimeSources.map(source => ({
        id: source.id,
        kind: source.kind,
        locator: source.locator,
        revision: source.revision,
        observedAt: source.observedAt,
        available: source.available,
      })),
    },
    uncertainty: {
      candidateEdges: uncertaintyEdges.filter(edge => edge.status === 'candidate').length,
      unresolvedEdges: uncertaintyEdges.filter(edge => edge.status === 'unresolved').length,
      examples: uncertaintyEdges.slice(0, limit).map(edge => ({
        edgeId: edge.id,
        kind: edge.kind,
        status: edge.status,
        from: edge.from,
        to: edge.to,
      })),
      unknowns,
    },
    nextInspections: combined.slice(0, limit).map((item: any) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      locator: item.locator,
      reason: String(item.resolvedRelationshipCount ?? 0) + ' resolved relationship(s) in the interface projection.',
    })),
    coverage: compactCoverage(graph),
    policy: {
      deterministic: true,
      evidenceLinked: true,
      persisted: false,
      semanticAuthority: false,
      runtimeClaimsRequireObservation: true,
      note: 'This is a derived interface/interaction view over the canonical graph. It does not create UI truth, semantic product intent, or runtime state.',
    },
    observedNodeKinds: [...observedKinds].sort(),
  };
}

function normalizedMention(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}_./:@-]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function decomposeQuestionText(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const pieces: string[] = [];
  let start = 0;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== '?') continue;
    const piece = trimmed.slice(start, index + 1).trim();
    if (piece) pieces.push(piece);
    start = index + 1;
  }
  const remainder = trimmed.slice(start).trim();
  if (remainder && pieces.length && /^(?:(?:and|also)\s+)?(?:what|which|where|when|why|how|who|show|find|inspect|tell|explain|trace|list|does|do|is|are|can|could|would)\b/iu.test(remainder)) {
    pieces.push(remainder);
  }
  if (pieces.length > 1) return pieces;
  return [trimmed];
}

export async function queryWorkbenchRequest(input: {
  project: string;
  text?: string | undefined;
  questions?: string[] | undefined;
  ref?: string | undefined;
  graphId?: string | undefined;
  sourceId?: string | undefined;
  capability?: TechnicalSourceCapability | undefined;
  scope?: string | undefined;
  rankBy?: ScopeRankBy | undefined;
  semanticDepth?: SemanticQueryDepth | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  nodeKinds?: string[] | undefined;
  relationshipKinds?: string[] | undefined;
  statuses?: string[] | undefined;
  direction?: 'inbound' | 'outbound' | 'both' | undefined;
  comparisonIds?: string[] | undefined;
  comparisonScope?: string | undefined;
  comparisonKinds?: string[] | undefined;
  conditionContains?: string | undefined;
  conditionTruth?: boolean | undefined;
  effectKinds?: string[] | undefined;
  depth?: number | undefined;
  maxPasses?: number | undefined;
}): Promise<Record<string, unknown>> {
  const requestStarted = Date.now();
  // Preserve explicit positions: a blank item is an isolated failure, never a silently removed question.
  const explicit = (input.questions ?? []).map(question => question.trim());
  const originalText = input.text?.trim() ?? '';
  if (explicit.length && originalText) throw new Error('provide text or questions, not both');

  const questions = explicit.length ? explicit : decomposeQuestionText(originalText);
  if (!questions.length) throw new Error('text or questions must contain at least one question');

  const maxPasses = input.maxPasses ?? 5;
  if (!Number.isSafeInteger(maxPasses) || maxPasses < 1) throw new Error('Maximum investigation passes must be a positive whole number');
  // One language interpretation travels with the question through planning,
  // graph selection and presentation. Resolve only actual POS ambiguity here;
  // ordinary related-word expansion waits until the direct graph pass is weak.
  const interpretations = new Map(questions.map(question => [question, interpretGraphLanguage(question)]));
  const lexicalHints = new Map<string, Record<string, Awaited<ReturnType<typeof lexicalActionHints>>>>();
  for (const question of questions) {
    const language = interpretations.get(question)!;
    const enabled = !input.sourceId && !language.negated && language.termGroups.length > 1;
    const ambiguous = enabled ? ambiguousActionCandidates(language.tokens) : [];
    const lookups = await Promise.all(ambiguous.map(async token => [token.lemma, await lexicalActionHints(token.lemma)] as const));
    const inferred = new Set(lookups.filter(([, hints]) => hints.length > 0).map(([lemma]) => lemma));
    const tokens = enabled ? requestedActionTokens(language.tokens, inferred).filter(token => language.termGroups.some(group => group.includes(token.lemma))) : [];
    lexicalHints.set(question, Object.fromEntries(tokens.map(token => [token.lemma, []])));
  }
  type PassOptions = { includeWeakerSubjects: boolean; offset?: number };
  const passOptions = new Map<number, PassOptions>();
  const settledItems = new Map<number, Record<string, any>>();
  let activeQuestionIndex = 0;
  const filterInput = (question: string, effectiveScope?: string): GraphFilterInput => {
    const offset = passOptions.get(activeQuestionIndex)?.offset ?? input.offset;
    return { text: question,
        ...(Object.keys(lexicalHints.get(question) ?? {}).length ? { lexicalHints: lexicalHints.get(question)! } : {}),
        ...(effectiveScope ? { scope: effectiveScope } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.nodeKinds?.length ? { nodeKinds: input.nodeKinds } : {}),
        ...(input.relationshipKinds?.length ? { relationshipKinds: input.relationshipKinds } : {}),
        ...(input.statuses?.length ? { statuses: input.statuses } : {}),
        ...(input.direction ? { direction: input.direction } : {}),
        ...(input.comparisonIds?.length ? { comparisonIds: input.comparisonIds } : {}),
        ...(input.comparisonScope ? { comparisonScope: input.comparisonScope } : {}),
        ...(input.comparisonKinds?.length ? { comparisonKinds: input.comparisonKinds } : {}),
        ...(input.conditionContains ? { conditionContains: input.conditionContains } : {}),
        ...(input.conditionTruth !== undefined ? { conditionTruth: input.conditionTruth } : {}),
        ...(input.effectKinds?.length ? { effectKinds: input.effectKinds } : {}),
        ...(input.depth !== undefined ? { depth: input.depth } : {}),
        ...(passOptions.get(activeQuestionIndex)?.includeWeakerSubjects ? { includeWeakerSubjects: true } : {}),
    };
  };

  type PreparedQuestion = { input: GraphFilterInput; plan: ReturnType<typeof planGraphSubjects>; sequence: { maxPasses: number; passes: Array<{ number: number; method: string; matchedSubjects: number; matchingActions: number; targetRefinementCandidates: number }>; stopReason: string } };
  let indexedPrepared: PreparedQuestion | undefined;
  const requestedNounGroups = (language: ReturnType<typeof interpretGraphLanguage>, filter: GraphFilterInput): number[] => {
    const actions = requestedActionTokens(language.tokens, new Set(Object.keys(filter.lexicalHints ?? {})))
      .filter(token => language.termGroups.some(group => group.includes(token.lemma)));
    const actionStart = actions.length ? Math.min(...actions.map(token => token.start)) : -1;
    const nouns = language.termGroups.flatMap((group, index) => language.tokens.some(token =>
      ['NOUN', 'PROPN'].includes(token.partOfSpeech) && group.includes(token.lemma)) ? [index] : []);
    const afterAction = nouns.filter(index => language.tokens.some(token => token.start > actionStart
      && ['NOUN', 'PROPN'].includes(token.partOfSpeech) && language.termGroups[index]!.includes(token.lemma)));
    return afterAction.length ? afterAction : nouns;
  };
  const prepareQuestion = async (graph: IntelligenceGraph, question: string, scope?: string, aliasesOnly = false): Promise<PreparedQuestion> => {
    const language = interpretations.get(question)!;
    let filter = filterInput(question, scope);
    let plan = planGraphSubjects(graph, filter, language);
    const pass = (number: number, method: string) => ({ number, method, matchedSubjects: plan.subjects.length,
      matchingActions: [...plan.actionFacts.values()].reduce((total, facts) => total + facts.length, 0),
      targetRefinementCandidates: plan.targetRefinementCandidates });
    const methods = Object.values(filter.lexicalHints ?? {}).some(hints => hints.length)
      ? ['literal', 'related-action'] : ['literal'];
    const actions = Object.keys(filter.lexicalHints ?? {});
    const nounGroups = requestedNounGroups(language, filter);
    const modifierGroups = language.termGroups.flatMap((group, index) => language.tokens.some(token => token.partOfSpeech === 'ADJ' && group.includes(token.lemma)) ? [index] : []);
    const selected = new Set(plan.subjects.map(node => node.id));
    const grounded = () => [...plan.actionFacts].some(([owner, facts]) => selected.has(owner) && facts.some(fact =>
      nounGroups.length > 0 && nounGroups.every(index => fact.objectGroups.includes(index)) && modifierGroups.every(index => fact.objectGroups.includes(index))));
    const canExpand = !aliasesOnly && plan.selection === 'terms' && actions.length > 0 && !language.negated && !grounded();
    let stopReason = aliasesOnly ? 'exact-name' : grounded() ? 'matching-action-context' : 'no-further-expansion';
    if (canExpand) {
      const hints = Object.fromEntries(await Promise.all(actions.map(async action => [action, await lexicalActionHints(action)] as const)));
      if (Object.values(hints).some(items => items.length)) {
        lexicalHints.set(question, hints); filter = filterInput(question, scope);
        plan = planGraphSubjects(graph, filter, language);
        if (!methods.includes('related-action')) methods.push('related-action');
        const secondSelected = new Set(plan.subjects.map(node => node.id));
        const matched = [...plan.actionFacts].some(([owner, facts]) => secondSelected.has(owner) && facts.some(fact =>
          nounGroups.length > 0 && nounGroups.every(index => fact.objectGroups.includes(index)) && modifierGroups.every(index => fact.objectGroups.includes(index))));
        stopReason = matched ? 'matching-action-context' : 'no-further-expansion';
      } else stopReason = 'no-further-expansion';
    }
    return { input: filter, plan, sequence: { maxPasses, passes: [pass(1, methods.join('+'))], stopReason } };
  };

  const run = async (graph: IntelligenceGraph): Promise<Record<string, unknown>> => {
  const mode = explicit.length ? 'explicit' : questions.length > 1 ? 'decomposed' : 'single';

  // All ordinary language questions use one graph selection and navigation
  // contract. Explicit technical-source queries retain their source adapter.
  if (!input.sourceId) {
    let previousSubject: string | undefined;
    const items: Array<Record<string, any>> = [];
    for (const [index, question] of questions.entries()) {
      activeQuestionIndex = index;
      const settled = settledItems.get(index);
      if (settled) { items.push(settled); previousSubject = settled.subject?.id; continue; }
      if (!question) { previousSubject = undefined; items.push({ index, question, status: 'error', error: 'Question is empty' }); continue; }
      const inheritedScope = !input.scope && previousSubject && /\b(?:it|its|itself)\b/iu.test(question)
        ? previousSubject : undefined;
      const effectiveScope = input.scope ?? inheritedScope;
      const prepared = indexedPrepared ?? await prepareQuestion(graph, question, effectiveScope);
      indexedPrepared = undefined;
      rememberGraphSubjects(graph, prepared.input, prepared.plan);
      const result = filterGraph(graph, prepared.input, interpretations.get(question)) as any;
      if (result.interpretation.selection === 'repository' && !result.navigation.operation) {
        const orientation = await scopeOrientation({ project: input.project, graphId: graph.graphId, semanticSummaryOnly: true, orientationReuse: { graph }, rankBy: input.rankBy, semanticDepth: input.semanticDepth, limit: input.limit });
        previousSubject = undefined;
        items.push({ index, question, status: 'ok', intent: 'graph-filter', subject: null,
          answer: orientation.summary, sequence: prepared.sequence, investigation: questionSelection(graph, result), routing: { tool: 'graph-filter', selection: 'repository' },
          result: { ...orientation, interpretation: result.interpretation } });
        continue;
      }
      const subject = ['exact-name', 'scope'].includes(result.interpretation.selection) && result.subjectTotal === 1
        ? result.subjects[0] : null;
      previousSubject = subject?.id;
      const focus = subject && !result.interpretation.negated && (result.interpretation.requestedEffects.length || result.interpretation.requestedFactKinds.length)
        && (!result.navigation.relationshipKinds.length || result.navigation.direction === 'outbound')
        ? (result.sourceFamilies.find((family: any) => family.subjectId === subject.id)?.focusedFacts ?? [])
          .filter((fact: any) => fact.matchedKind || (fact.effectKind && result.interpretation.requestedEffects.some((effect: string) => fact.effectKind.split('-').includes(effect))))
        : [];
      const related = result.navigation.relationships.filter((item: any) => item.edge.status === 'resolved' || item.edge.status === 'candidate');
      const effectsByCall = new Map<string, Set<string>>();
      for (const edge of graph.edges) if (edge.kind === 'contains-source-call' && edge.status === 'resolved' && edge.to && edge.from) {
        const effects = effectsByCall.get(edge.to) ?? new Set<string>(); effects.add(edge.from); effectsByCall.set(edge.to, effects);
      }
      // A call occurrence and a source effect are distinct graph facts. Join
      // only the same callable, file and exact syntax offset; a declaration
      // edge may represent several sites with different guards.
      const callConditions = (item: any): string => {
        const fact = sourceEffectForCall(item, result.sourceFamilies, effectsByCall.get(item.to?.id) ?? new Set<string>());
        if (!fact) return '';
        const conditions = (fact.requirements ?? []).map((requirement: any) =>
          `${requirement.expectedTruth ? '' : 'not '}(${requirement.predicate ?? requirement.conditionId})`);
        const contexts = (fact.controlContext ?? []).map((context: any) =>
          `${context.kind}${context.expression ? ` (${context.expression})` : ''}`);
        return `${conditions.length ? ` when ${conditions.join(' and ')}` : ''}${contexts.length ? ` within ${contexts.join(' > ')}` : ''}${fact.requirementsComplete ? '' : ' (additional control requirements not yet derived)'}`;
      };
      const describeRelationship = (item: any) => item.edge.kind === 'calls-site'
          ? `${item.from?.name ?? item.edge.from} has ${item.edge.status === 'candidate' ? 'possible source call' : 'source call'} ${item.to?.name ?? item.edge.to} at ${item.to?.locator ?? item.edge.evidence?.[0] ?? 'source'}${item.to?.value?.interpretation === 'call-or-conversion' ? ' (may be a type conversion)' : ''}${callConditions(item)}`
          : `${item.from?.name ?? item.edge.from}${item.from?.locator ? ` (${item.from.locator})` : ''} ${item.edge.kind}${item.edge.status === 'candidate' ? ' (candidate)' : ''} ${item.to?.name ?? item.edge.to}${item.to?.locator ? ` (${item.to.locator})` : ''}`;
      const relationshipPath = result.navigation.path;
      const relatedById = new Map<string, any>(related.map((item: any) => [item.edge.id, item]));
      const children = new Map<string, any[]>();
      for (const step of relationshipPath?.steps ?? []) {
        const list = children.get(step.parentId) ?? []; list.push(step); children.set(step.parentId, list);
      }
      const stack = [...(children.get(relationshipPath?.rootId) ?? [])].reverse(), orderedPath: string[] = [];
      while (stack.length) {
        const step = stack.pop()!, item = relatedById.get(step.edgeId);
        if (!item) continue;
        orderedPath.push(`${'  '.repeat(Math.max(0, step.depth - 1))}• ${describeRelationship(item)}${step.reference ? ' (shared or revisited node)' : ''}`);
        if (!step.reference) {
          const next = children.get(step.nodeId) ?? [];
          for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
        }
      }
      const remainingPath = (relationshipPath?.remainingEdgeIds ?? []).flatMap((id: string) => {
        const item = relatedById.get(id); return item ? [`• ${describeRelationship(item)}`] : [];
      });
      const relationshipAnswer = !result.interpretation.negated && result.interpretation.selection !== 'terms' && result.navigation.relationshipKinds.length && related.length
        ? (orderedPath.length ? `Paths ${result.navigation.direction} from ${subject?.name ?? 'the selected subject'}:\n${orderedPath.join('\n')}${remainingPath.length ? `\nOther relationships on this page:\n${remainingPath.join('\n')}` : ''}` : related.map(describeRelationship).join('; '))
          + (related.some((item: any) => item.edge.kind === 'calls-site') ? '. Source call occurrences do not by themselves bind target declarations.' : '')
          + ((result.page.offset + result.navigation.relationships.length < result.navigation.total)
            ? `; showing ${result.page.offset + 1}–${result.page.offset + result.navigation.relationships.length} of ${result.navigation.total} matching relationships (continue at offset ${result.page.offset + result.page.limit})` : '')
        : '';
      const comparisonAnswer = result.comparison?.state === 'evaluated'
          ? `Compared ${result.comparison.total} subjects: ${result.comparison.counts.related} related, ${result.comparison.counts.candidate} candidate, ${result.comparison.counts.notRelated} established not related, and ${result.comparison.counts.unknown} unknown.`
          : result.comparison?.reason ?? '';
      // A source fact can be reached through several connected subjects.
      // Present a given qualified source line once while keeping every graph
      // record and path available in the result details.
      const presentedLines = new Set<string>();
      const presentedBindings = new Set<string>();
      const bindingNodes = new Map<string, any>((result.bindingGraph?.nodes ?? []).map((node: any) => [node.id, node]));
      const bindingEdges = new Map<string, any[]>();
      for (const edge of result.bindingGraph?.edges ?? []) {
        const list = bindingEdges.get(edge.from) ?? []; list.push(edge); bindingEdges.set(edge.from, list);
      }
      const directBindings = (start: string): any[] => (bindingEdges.get(start) ?? [])
        .map((edge: any) => bindingNodes.get(edge.to)).filter((node: any) => node?.kind === 'source-binding');
      const describeReferencedValues = (start: string): string => {
        const linked = directBindings(start);
        return linked.length ? `; referenced values: ${linked.map((node: any) => `${node.name ?? node.id} (${node.locator})`).join(', ')}` : '';
      };
      const describeFamily = (item: any, groupIds?: Set<string>, includeSource = true): string => {
        const family = result.families.find((value: any) => value.id === item.id);
        const linked = (family?.members ?? []).filter((member: any) =>
          member.roles.some((role: string) => ['dependency', 'caller', 'callback', 'related', 'candidate'].includes(role)));
        const additional = groupIds ? linked.filter((member: any) => !groupIds.has(member.id)
          && !member.roles.includes('caller')) : [];
        const groupedConnections = new Map<string, number>();
        for (const member of additional.filter((value: any) => value.matchedGroups > 0)) {
          const roles = member.roles.filter((role: string) => ['dependency', 'caller', 'callback', 'related', 'candidate'].includes(role)).join('/');
          const label = `${roles} ${member.name ?? member.kind}`;
          groupedConnections.set(label, (groupedConnections.get(label) ?? 0) + 1);
        }
        const connectionLabels = [...groupedConnections].map(([label, count]) => `${label}${count > 1 ? ` (${count} locations)` : ''}`);
        const matchedAdditional = additional.filter((member: any) => member.matchedGroups > 0).length;
        const connections = groupIds
          ? [connectionLabels.join(', '), additional.length > matchedAdditional ? `${additional.length - matchedAdditional} other connected subjects in details` : ''].filter(Boolean).join(', ')
          : linked.map((member: any) => `${member.roles.filter((role: string) => ['dependency', 'caller', 'callback', 'related', 'candidate'].includes(role)).join('/')} ${member.name ?? member.kind} (${member.locator})`).join(', ');
        const familyIds = new Set([item.id, ...linked.filter((member: any) => member.roles.includes('callback')).map((member: any) => member.id)]);
        const families = result.sourceFamilies.filter((value: any) => familyIds.has(value.subjectId));
        const available = families.flatMap((value: any) => value.facts ?? [])
          .filter((fact: any) => typeof fact.expression === 'string');
        const subjectGroups = new Set<number>(result.sourceFamilies.find((value: any) => value.subjectId === item.id)?.subjectMatchedGroups ?? []);
        // A connected source path can bind the subject in one callable and the
        // action in a linked callback. Preserve each fact's actual owner while
        // matching its context against its lexical owner and callbacks, not
        // unrelated terms from every dependency on the same broader path.
        const contextGroups = new Set(subjectGroups);
        if (groupIds) for (const family of result.sourceFamilies) if (familyIds.has(family.subjectId)) {
          for (const group of family.subjectMatchedGroups ?? []) contextGroups.add(group);
        }
        const minimumGroups = Math.min(2, result.interpretation.termGroups.length);
        const matchingFacts = (includeSource ? available : []).flatMap((fact: any) => {
          // Calls, conditions and direct effects have distinct graph identities.
          // Do not summarize nested callable bodies as effects of their creator.
          if (fact.nestedCallable || !(fact.kind === 'call-reference' || fact.kind === 'source-condition'
            || (fact.kind === 'source-effect' && (isCallEffectKind(fact.effectKind) || ['write', 'return', 'throw'].includes(fact.effectKind))))) return [];
          const contextualCall = fact.kind === 'source-effect' && isCallEffectKind(fact.effectKind);
          if (contextualCall && !(fact.controlContext ?? []).length) return [];
          let matches = (fact.matchedLines ?? []).filter((line: any) => {
            const groups: number[] = line.groupIndexes ?? [];
            const combined = new Set([...(contextualCall ? contextGroups : subjectGroups), ...groups]);
            return combined.size >= minimumGroups
              && (groups.some(group => !subjectGroups.has(group)) || subjectGroups.size >= result.interpretation.termGroups.length);
          });
          const declarationGroups = [...new Set<number>((fact.externalDeclarations ?? []).flatMap((declaration: any) => declaration.matchedGroups ?? []))];
          if (!matches.length && declarationGroups.length && new Set([...(contextualCall ? contextGroups : subjectGroups), ...declarationGroups]).size >= minimumGroups) {
            matches = [{ text: fact.expression, line: Number(/:(\d+)(?::|$)/u.exec(fact.locator)?.[1] ?? 0) || null,
              groupIndexes: declarationGroups, groups: declarationGroups.length }];
          }
          return matches.length ? [{ ...fact, matchedLines: matches }] : [];
        });
        // Prefer expressions that directly mention more distinct concepts in
        // the question. Keep every tied fact and all graph records in details;
        // the owner's name alone must not promote every incidental expression.
        const contextualCalls = matchingFacts.filter((fact: any) => fact.kind === 'source-effect' && isCallEffectKind(fact.effectKind));
        const distinctFacts = matchingFacts.filter((fact: any) => fact.kind !== 'call-reference' || !contextualCalls.some((effect: any) =>
          effect.sourceId === fact.sourceId && typeof fact.expression === 'string' && typeof effect.expression === 'string'
          && effect.expression.includes(fact.expression) && effect.matchedLines.some((line: any) => fact.matchedLines.some((other: any) => other.line === line.line))));
        const directGroups = (fact: any): number => fact.matchedLines.reduce((best: number, line: any) => Math.max(best, (line.groupIndexes ?? []).length), 0);
        const strongestDirectMatch = distinctFacts.reduce((best: number, fact: any) => Math.max(best, directGroups(fact)), 0);
        const facts = groupIds ? distinctFacts.filter((fact: any) => fact.kind !== 'call-reference'
          || directGroups(fact) === strongestDirectMatch) : distinctFacts;
        // Name each distinct condition once so a sequence of guarded effects
        // remains readable without discarding which condition governs which fact.
        const conditions = new Map<string, number>();
        const shownLines = new Set<string>();
        let shownFacts = 0;
        const bindingDetails: string[] = [];
        const details = facts.flatMap((fact: any) => {
          const matches = Array.isArray(fact.matchedLines) ? fact.matchedLines : [];
          const qualification = JSON.stringify([(fact.requirements ?? []).map((requirement: any) => [requirement.predicate ?? requirement.conditionId, requirement.expectedTruth]),
            fact.requirementsComplete, fact.kind === 'call-reference' && fact.relationship?.status === 'candidate']);
          const unique = matches.filter((line: any) => {
            const key = JSON.stringify([fact.sourceId, line.line, line.text, qualification]);
            if (shownLines.has(key) || presentedLines.has(key)) return false;
            shownLines.add(key); presentedLines.add(key); return true;
          });
          if (matches.length && !unique.length) return [];
          const expression = matches.length ? unique.map((line: any) => `${line.text}${line.line ? ` (line ${line.line})` : ''}`).join(' / ') : fact.expression;
          const requires = (fact.requirements ?? []).map((requirement: any) => {
            const text = String(requirement.predicate ?? requirement.conditionId);
            if (!conditions.has(text)) conditions.set(text, conditions.size + 1);
            return `${requirement.expectedTruth ? '' : 'not '}C${conditions.get(text)}`;
          });
          const prefix = fact.kind === 'call-reference' && fact.relationship?.status === 'candidate'
            ? fact.interpretation === 'call-or-conversion' ? 'possible invocation or conversion: ' : 'possible source call: '
            : '';
          shownFacts += 1;
          for (const binding of directBindings(fact.id)) if (!presentedBindings.has(binding.id)) {
            presentedBindings.add(binding.id);
            const controls = (binding.value?.controlContext ?? []).map((item: any) => `${item.kind}${item.expression ? ` (${item.expression})` : ''}`);
            const conditional = (binding.value?.requiredConditions ?? []).length ? ' (source conditions apply)' : '';
            bindingDetails.push(`${binding.name ?? binding.id} at ${binding.locator}${conditional}${controls.length ? ` within ${controls.join(' > ')}` : ''}: ${binding.raw ?? ''}`);
          }
          const context = (fact.controlContext ?? []).map((item: any) => `${item.kind}${item.expression ? ` (${item.expression})` : ''}`);
          const declarations = (fact.externalDeclarations ?? []).filter((declaration: any) => declaration.matchedGroups?.length)
            .map((declaration: any) => `declared API at ${declaration.locator}: ${declaration.description.split(/\n\s*\n/u)[0]}`).join('; ');
          return [`${prefix}expression at ${fact.locator}${requires.length ? ` when ${requires.join(' and ')}` : ''}${context.length ? ` within ${context.join(' > ')}` : ''}${fact.requirementsComplete ? '' : ' (additional control requirements not yet derived)'}: ${expression}${declarations ? `; ${declarations}` : ''}`];
        }).join('; ');
        const remainingFacts = available.length - shownFacts;
        const otherMatchingFacts = matchingFacts.length - facts.length;
        const conditionDetails = [...conditions].map(([condition, number]) => `C${number}: ${condition}`).join('; ');
        const description = typeof item.value?.description === 'string' ? item.value.description : '';
        const interaction = item.kind === 'interaction-handler' && typeof item.value?.expression === 'string' ? item.value.expression : '';
        const sourceCalls = result.sourceFamilies.find((value: any) => value.subjectId === item.id)?.sourceCalls ?? [];
        const callSequence = sourceCalls.map((call: any) => {
          const line = /:(\d+)(?::|$)/u.exec(call.locator)?.[1];
          const target = call.name === call.targetName ? '' : ` → ${call.targetName}`;
          const status = call.occurrenceStatus === 'candidate' || call.bindingStatus === 'candidate' ? ' [candidate]' : '';
          return `${call.name}${line ? ` (line ${line})` : ''}${target}${status}`;
        }).join('; ');
        return `${item.name ?? item.id} (${item.locator})${description ? `: ${description}` : ''}${interaction ? `; handler expression: ${interaction}` : ''}${connections ? `; connected: ${connections}${groupIds ? ' (locations in connection details)' : ''}` : ''}${callSequence ? `; bound call sites in source order (branches and loops may apply): ${callSequence}` : ''}${details ? `; matching lines from source expressions: ${details}` : ''}${conditionDetails ? `; conditions: ${conditionDetails}` : ''}${bindingDetails.length ? `; referenced source bindings: ${bindingDetails.join('; ')}` : ''}${remainingFacts ? `; ${remainingFacts} other source facts in details${otherMatchingFacts ? ` (${otherMatchingFacts} additional matching expressions)` : ''}` : ''}${family?.nextOffset !== null && family?.nextOffset !== undefined ? `; more related subjects at offset ${family.nextOffset}` : ''}`;
      };
      // Broad term matches are a ranked source scope, not one bound subject.
      // Compose visible source facts for that scope instead of asserting that
      // every incident relationship answers the question.
      const describedSubjects = new Map<string, boolean>();
      // Sibling paths with the same actual target, relationship and status
      // can share one presentation. Keep every original node and edge; this
      // neither merges entities nor treats candidate edges as resolved.
      const displayGroups: any[] = [];
      const siblingGroups = new Map<string, any>();
      for (const group of result.connectedGroups ?? []) {
        const edge = group.links?.length === 1 ? group.links[0] : null;
        const ids = new Set((group.subjects ?? []).map((node: any) => node.id));
        const sibling = edge && edge.from !== edge.to && ids.size === 2 && ids.has(edge.from) && ids.has(edge.to)
          && !(group.linkNodes?.length) ? JSON.stringify([group.sourceCategory, edge.kind, edge.status, edge.to]) : null;
        const existing = sibling ? siblingGroups.get(sibling) : null;
        if (!existing) {
          const copy = { ...group, subjects: [...group.subjects], links: [...group.links], linkNodes: [...(group.linkNodes ?? [])] };
          displayGroups.push(copy);
          if (sibling) siblingGroups.set(sibling, copy);
        } else {
          const members = new Set(existing.subjects.map((node: any) => node.id));
          for (const node of group.subjects) if (!members.has(node.id)) { members.add(node.id); existing.subjects.push(node); }
          const links = new Set(existing.links.map((item: any) => item.id));
          for (const item of group.links) if (!links.has(item.id)) { links.add(item.id); existing.links.push(item); }
          const matches = [...(existing.ranking?.actionFacts ?? []), ...(group.ranking?.actionFacts ?? [])];
          const paths = [existing.ranking?.actionPathEdgeIds, group.ranking?.actionPathEdgeIds].filter(Array.isArray).flat();
          if (matches.length) existing.ranking = { ...existing.ranking, actionFacts: matches, actionPathEdgeIds: [...new Set(paths)] };
        }
      }
      const language = interpretations.get(question)!;
      const nounGroups = requestedNounGroups(language, prepared.input);
      const modifierGroups = language.termGroups.flatMap((group, i) => language.tokens.some(token => token.partOfSpeech === 'ADJ' && group.includes(token.lemma)) ? [i] : []);
      const groundedAction = (fact: any) => nounGroups.length > 0 && nounGroups.every(i => fact.objectGroups.includes(i)) && modifierGroups.every(i => fact.objectGroups.includes(i));
      const groundedGroups = displayGroups.filter(group => (group.ranking?.actionFacts ?? []).some(groundedAction));
      // Keep the complete selection in the investigation, while leading the
      // written answer with paths matching the requested action and target.
      const answerGroups = groundedGroups.length ? groundedGroups : displayGroups;
      const hasMatchedActions = groundedGroups.length > 0;
      const searchingForAction = Object.keys(prepared.input.lexicalHints ?? {}).length > 0;

      const presentedPathEdges = new Set<string>();
      const presentedActionFacts = new Set<string>();
      const selectedNodesById = new Map(graph.nodes.map(node => [node.id, node]));
      const matchedSourceFacts = new Map<string, { owner: any; fact: any }>();
      for (const family of result.sourceFamilies ?? []) for (const fact of family.facts ?? [])
        matchedSourceFacts.set(fact.id, { owner: family, fact });
      const presentedGroups: any[] = [];
      const scopedAnswer = !result.interpretation.negated && result.interpretation.selection === 'terms' && result.subjects.length
        ? (Array.isArray(result.connectedGroups)
          ? `${!hasMatchedActions && searchingForAction ? 'No source call has yet matched the requested action and target terms together. The following are connected candidates.\n\n' : ''}Connected source paths (${result.subjectTotal} matching subjects; ${hasMatchedActions ? `${result.connectedGroupTotal} candidate paths` : `${answerGroups.length} shown of ${result.connectedGroupTotal} candidate paths`}):\n\n`
            + answerGroups.map((group: any) => {
              const focusedIds = Array.isArray(group.ranking?.actionPathEdgeIds) ? new Set<string>(group.ranking.actionPathEdgeIds) : null;
              const visibleLinks = focusedIds ? group.links.filter((edge: any) => focusedIds.has(edge.id)) : group.links;
              const hasNewPath = visibleLinks.some((edge: any) => !presentedPathEdges.has(edge.id));
              const pathNodes = focusedIds ? new Set<string>([group.anchorId, ...(group.ranking?.actionFacts ?? []).map((match: any) => match.subjectId), ...visibleLinks.flatMap((edge: any) => [edge.from, edge.to])]) : null;
              const members: any[] = [...group.subjects, ...(group.linkNodes ?? [])].filter((node: any) => !pathNodes || pathNodes.has(node.id));
              const byMember = new Map<string, any>(members.map((item: any) => [item.id, item]));
              const groupIds = new Set<string>([...group.subjects, ...(group.linkNodes ?? [])].map((item: any) => item.id));
              const outgoing = new Map<string, any[]>();
              const incoming = new Set<string>();
              const incomingEdges = new Map<string, any[]>();
              for (const edge of visibleLinks) {
                const rows = outgoing.get(edge.from) ?? [];
                rows.push(edge); outgoing.set(edge.from, rows); incoming.add(edge.to);
                const reverse = incomingEdges.get(edge.to) ?? []; reverse.push(edge); incomingEdges.set(edge.to, reverse);
              }
              // Preserve a shared prefix when a later path adds a branch, but
              // do not print an already displayed subtree again in full.
              const leadsToNew = new Set<string>();
              const reverseQueue: string[] = [];
              for (const edge of visibleLinks) if (!presentedPathEdges.has(edge.id) && !leadsToNew.has(edge.from)) {
                leadsToNew.add(edge.from); reverseQueue.push(edge.from);
              }
              for (let at = 0; at < reverseQueue.length; at++) for (const edge of incomingEdges.get(reverseQueue[at]!) ?? []) {
                if (!leadsToNew.has(edge.from)) { leadsToNew.add(edge.from); reverseQueue.push(edge.from); }
              }
              // Display the captured directed graph as branches. A shared or
              // cyclic node is named again without recursively duplicating its
              // subtree; every original edge remains in the investigation.
              const visitedNodes = new Set<string>(), visitedEdges = new Set<string>(), lines: string[] = [];
              const describeNode = (id: string) => {
                const node = byMember.get(id);
                return `${node?.name ?? id}${node?.locator ? ` (${node.locator})` : ''}`;
              };
              const walk = (root: string): void => {
                if (visitedNodes.has(root)) return;
                visitedNodes.add(root);
                lines.push(describeNode(root));
                const stack: Array<{ edge: any; depth: number }> = [];
                const initial = outgoing.get(root) ?? [];
                for (let i = initial.length - 1; i >= 0; i--) stack.push({ edge: initial[i], depth: 1 });
                while (stack.length) {
                  const { edge, depth } = stack.pop()!;
                  if (visitedEdges.has(edge.id)) continue;
                  visitedEdges.add(edge.id);
                  const sharedEdge = presentedPathEdges.has(edge.id);
                  presentedPathEdges.add(edge.id);
                  const seen = visitedNodes.has(edge.to);
                  lines.push(`${'  '.repeat(depth)}↳ ${edge.kind}${edge.status === 'candidate' ? ' (candidate)' : ''} ${sharedEdge ? (byMember.get(edge.to)?.name ?? edge.to) : describeNode(edge.to)}${seen || sharedEdge ? ' (shared or revisited)' : ''}`);
                  if (seen || (sharedEdge && !leadsToNew.has(edge.to))) continue;
                  visitedNodes.add(edge.to);
                  const next = outgoing.get(edge.to) ?? [];
                  for (let i = next.length - 1; i >= 0; i--) stack.push({ edge: next[i], depth: depth + 1 });
                }
              };
              walk(group.anchorId);
              for (const item of members.filter(item => !incoming.has(item.id))) walk(item.id);
              for (const item of members) if ((outgoing.get(item.id) ?? []).some((edge: any) => !visitedEdges.has(edge.id) && !presentedPathEdges.has(edge.id))) walk(item.id);
              const anchor = group.subjects.find((item: any) => item.id === group.anchorId) ?? group.subjects[0];
              const actionLines = (group.ranking?.actionFacts ?? []).filter((match: any) => hasMatchedActions && groundedAction(match)).flatMap((match: any) => {
                const detail = matchedSourceFacts.get(match.factId);
                if (!detail || presentedActionFacts.has(match.factId)) return [];
                const line = (detail.fact.matchedLines ?? []).find((item: any) => item.line === match.line);
                if (!line) return [];
                presentedActionFacts.add(match.factId);
                const conditions = (detail.fact.requirements ?? []).map((item: any) => `${item.expectedTruth ? '' : 'not '}(${item.predicate ?? item.conditionId})`);
                const contexts = (detail.fact.controlContext ?? []).map((item: any) => `${item.kind}${item.expression ? ` (${item.expression})` : ''}`);
                const declaration = match.language ? selectedNodesById.get(match.language.declarationId) : undefined;
                const description = declaration?.value && typeof declaration.value === 'object' && !Array.isArray(declaration.value)
                  ? (declaration.value as { description?: unknown }).description : undefined;
                const declaredMeaning = typeof description === 'string' ? (description.trim().split(/(?<=[.!?])\s+|[,;:]/u)[0] ?? '') : '';
                return [`• ${detail.owner.subjectName ?? match.subjectId} (${detail.fact.locator}): ${line.text}${conditions.length ? ` when ${conditions.join(' and ')}` : ''}${contexts.length ? ` within ${contexts.join(' > ')}` : ''}${detail.fact.requirementsComplete ? '' : ' (additional control requirements not yet derived)'}${match.language ? ` [${match.language.relation === 'literal' ? `declared action: ${match.language.requested}` : `language candidate: ${match.language.requested} → ${match.language.word}`}; declared API ${declaration?.locator ?? match.language.declarationId}${declaredMeaning ? `: ${declaredMeaning}` : ''}]` : ''}`];
              });
              // Another group may describe the same action and the same path.
              // Its original records remain available in the complete result.
              if (hasMatchedActions && presentedGroups.length && !actionLines.length && !hasNewPath) return '';
              presentedGroups.push(group);
              const pathLabel = group.sourceCategory === 'test-source' ? 'Test source' : 'Source';
              const relevance = hasMatchedActions ? ((group.ranking?.actionFacts ?? []).length ? ' (matching source call)' : ' (other connected candidate)') : '';
              return `${pathLabel} path${relevance}:\n${lines.join('\n')}${actionLines.length ? `\nMatching source calls:\n${actionLines.join('\n')}` : ''}\n${anchor ? [anchor].map((item: any) => {
                // Repeated action paths remain context; do not append unrelated facts.
                const includeSource = !hasMatchedActions;
                const previous = describedSubjects.get(item.id);
                if (previous === true || (previous === false && !includeSource)) return `• ${item.name ?? item.id} (${item.locator}; described above)`;
                describedSubjects.set(item.id, includeSource);
                return `• ${describeFamily(item, groupIds, includeSource)}`;
              }).join('\n') : ''}`;
            }).filter(Boolean).join('\n\n')
          : `Relevant source subjects (${result.subjects.length} shown of ${result.subjectTotal}): ${result.subjects.map((item: any) => describeFamily(item)).join(' | ')}`)
          + `${hasMatchedActions && answerGroups.length < displayGroups.length ? '\n\nOther connected candidates remain in the investigation details' : ''}. Paths follow source relationships; a subject can appear in multiple paths, and candidate links identify possible handoffs. Inspect source and connection details for full records.`
        : '';
      const familyAnswer = !result.interpretation.negated && subject && !result.navigation.operation
        && result.families.some((family: any) => family.id === subject.id && family.total)
        ? `${describeFamily(subject)}. Inspect the related subjects and source details for the complete records.` : '';
      const ambiguousAnswer = result.interpretation.selection === 'exact-name' && result.subjectTotal > 1 && !relationshipAnswer
        ? `The name matches ${result.subjectTotal} distinct source subjects:\n${result.subjects.map((item: any) => `• ${item.kind}: ${item.name ?? item.id} (${item.locator})`).join('\n')}\nChoose a subject or scope to investigate its connected evidence${result.subjectTotal > result.subjects.length ? '; additional subjects are available in the result details' : ''}.`
        : '';
      const answer = comparisonAnswer || (result.interpretation.negated
        ? 'The graph matches subjects for this question, but the requested negative conclusion is not established. Narrow the subject and relationship or supply a comparison scope.'
        : '') || relationshipAnswer || scopedAnswer || (focus.length
        ? `${subject.name ?? subject.id}: ${focus.map((fact: any) => `${fact.expression}${fact.locator ? ` at ${fact.locator}` : ''}${fact.requirements.length ? ` when ${fact.requirements.map((requirement: any) => `${requirement.expectedTruth ? '' : 'not '}(${requirement.predicate ?? requirement.conditionId})`).join(' and ')}` : ''}${fact.controlContext.length ? ` within ${fact.controlContext.map((context: any) => `${context.kind}${context.expression ? ` (${context.expression}${context.caseValue ? `; case ${context.caseValue}` : ''})` : ''}`).join(' > ')}` : ''}${fact.requirementsComplete ? '' : ' (additional control requirements not yet derived)'}${describeReferencedValues(fact.id)}`).join('; ')}`
        : '') || familyAnswer || ambiguousAnswer || `Found ${result.subjectTotal} matching subjects and ${result.navigation.total} matching relationships in the ${result.navigation.direction} direction.${result.interpretation.negated ? ' The question’s negative wording is retained in the result.' : ''}`;
      const lexicalCoverage = result.interpretation.lexicalCoverage;
      const selectionNote = lexicalCoverage && lexicalCoverage.bestDisplayedSubject < lexicalCoverage.termGroups
        ? `\n\nSelection is incomplete: the strongest displayed subject matches ${lexicalCoverage.bestDisplayedSubject} of ${lexicalCoverage.termGroups} question-term groups. These sources may not answer the full question; refine the subject or inspect more results.` : '';
      const presentedSubjects = new Set<string>(presentedGroups.flatMap(group => [
        ...(group.subjects ?? []).map((node: any) => node.id),
        ...(group.linkNodes ?? []).map((node: any) => node.id),
        ...(group.ranking?.actionFacts ?? []).map((match: any) => match.subjectId),
      ]));
      // Follow bindings outward from the action facts shown in the answer.
      // The result retains the full binding graph for deeper investigation.
      const bindingRoots = new Set<string>(presentedGroups.flatMap(group =>
        (group.ranking?.actionFacts ?? []).filter(groundedAction).map((match: any) => match.factId)));
      const bindingEdgesBySource = new Map<string, any[]>();
      for (const edge of result.bindingGraph?.edges ?? []) {
        const edges = bindingEdgesBySource.get(edge.from) ?? [];
        edges.push(edge); bindingEdgesBySource.set(edge.from, edges);
      }
      const bindingNodeIds = new Set(bindingRoots), bindingEdgeIds = new Set<string>(), pendingBindings = [...bindingRoots];
      for (let at = 0; at < pendingBindings.length; at++) for (const edge of bindingEdgesBySource.get(pendingBindings[at]!) ?? []) {
        bindingEdgeIds.add(edge.id);
        if (edge.to && !bindingNodeIds.has(edge.to)) { bindingNodeIds.add(edge.to); pendingBindings.push(edge.to); }
      }
      const selection = hasMatchedActions ? { ...result, connectedGroups: presentedGroups,
        sourceFamilies: (result.sourceFamilies ?? []).filter((family: any) => presentedSubjects.has(family.subjectId)),
        bindingGraph: result.bindingGraph ? {
          nodes: result.bindingGraph.nodes.filter((node: any) => bindingNodeIds.has(node.id)),
          edges: result.bindingGraph.edges.filter((edge: any) => bindingEdgeIds.has(edge.id)),
        } : result.bindingGraph,
      } : result;
      items.push({ index, question, status: 'ok', intent: 'graph-filter', subject, sequence: prepared.sequence,
        ...(inheritedScope ? { inheritedSubject: inheritedScope } : {}),
        ...(searchingForAction && result.interpretation.selection === 'terms'
          ? { assessment: { actionRequested: true, actionAndTargetMatched: presentedActionFacts.size > 0 } } : {}),
        answer: `${answer}${selectionNote}`,
        routing: { tool: 'graph-filter', selection: result.interpretation.selection }, investigation: questionSelection(graph, selection), result });
    }
    const request = { mode, graphId: graph.graphId, revision: graph.repositoryRevision, ...(graph.sourceState ? { sourceState: graph.sourceState } : {}),
      questionCount: questions.length, originalText: originalText || null,
      ...((input.rankBy || input.semanticDepth) && items.some(item => item.intent === 'graph-filter') ? { unappliedOptions: [
        ...(input.rankBy ? ['rankBy'] : []), ...(input.semanticDepth ? ['semanticDepth'] : []),
      ] } : {}) };
    if (items.length === 1 && items[0]!.status === 'ok') return { ...items[0], request };
    return { project: input.project, graphId: graph.graphId, revision: graph.repositoryRevision, request, items };
  }

  const items: Array<Record<string, unknown>> = [];
  for (const [index, question] of questions.entries()) {
    try {
      if (!question) throw new Error('Question is empty');
      const result = await queryTechnicalSource({ project: input.project, sourceId: input.sourceId,
        capability: input.capability, query: question });
      items.push({ index, question, status: 'ok', intent: 'source-query', subject: null,
        routing: { tool: 'query_source', sourceId: input.sourceId },
        answer: `Read-only query sent to ${input.sourceId}.`, result });
    } catch (error) {
      items.push({ index, question, status: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  }
  const request = { mode, graphId: graph.graphId, revision: graph.repositoryRevision, ...(graph.sourceState ? { sourceState: graph.sourceState } : {}),
    questionCount: questions.length, originalText: originalText || null };
  if (items.length === 1 && items[0]!.status === 'ok') return { ...items[0], request };
  return { project: input.project, graphId: graph.graphId, revision: graph.repositoryRevision, request, items };
  };

  // Each pass completes selection, navigation and composition. An unsupported
  // action may need additional target candidates or another ranked path page;
  // neither lookup is itself counted as a completed investigation.
  const investigate = async (attempt: () => Promise<Record<string, unknown> | null>): Promise<Record<string, unknown> | null> => {
    passOptions.clear(); settledItems.clear(); activeQuestionIndex = 0;
    if (input.sourceId) return await attempt();
    type AttemptItem = Record<string, any>;
    type State = { history: Array<Record<string, unknown>>; best?: AttemptItem; widened: boolean; visited: Set<number> };
    const states = new Map<number, State>();
    let response: Record<string, unknown> | null = null;
    for (let pass = 1; pass <= maxPasses; pass++) {
      activeQuestionIndex = 0;
      response = await attempt();
      if (!response) return null;
      const items: AttemptItem[] = Array.isArray(response.items) ? response.items as AttemptItem[] : [response];
      let hasPending = false;
      for (const [position, item] of items.entries()) {
        const index = typeof item.index === 'number' ? item.index : position;
        if (settledItems.has(index)) continue;
        if (item.status !== 'ok' || !item.sequence) { settledItems.set(index, item); continue; }
        let state = states.get(index);
        if (!state) { state = { history: [], widened: false, visited: new Set() }; states.set(index, state); }
        const options = passOptions.get(index) ?? { includeWeakerSubjects: false };
        const offset = options.offset ?? input.offset ?? 0;
        state.visited.add(offset);
        const evidence = item.assessment;
        const grounded = evidence?.actionRequested === true && evidence.actionAndTargetMatched === true;
        const connected = (item.result?.connectedGroups ?? []).some((group: any) => (group.links ?? []).length > 0);
        const bestConnected = (state.best?.result?.connectedGroups ?? []).some((group: any) => (group.links ?? []).length > 0);
        if (!state.best || grounded || (!evidence?.actionRequested && connected && !bestConnected)) state.best = item;
        const attemptSummary = item.sequence.passes?.[0] ?? {};
        state.history.push({ ...attemptSummary, number: state.history.length + 1, offset,
          ...(options.includeWeakerSubjects ? { method: `target-candidates+${attemptSummary.method}` } : {}),
          ...(offset !== (input.offset ?? 0) ? { source: 'next-ranked-paths' } : {}) });
        const canRefine = item.result?.interpretation?.selection === 'terms' && !item.result?.interpretation?.negated
          && (evidence?.actionRequested ? !evidence.actionAndTargetMatched : !connected);
        let next: PassOptions | null = null;
        if (canRefine && !state.widened && Number(attemptSummary.targetRefinementCandidates ?? 0) > 0) {
          state.widened = true;
          next = { includeWeakerSubjects: true, offset: input.offset ?? 0 };
        } else if (canRefine) {
          const nextOffset = item.result?.page?.nextOffset;
          if (Number.isSafeInteger(nextOffset) && nextOffset >= 0 && !state.visited.has(nextOffset)) {
            next = { includeWeakerSubjects: state.widened, offset: nextOffset };
          }
        }
        if (next && pass < maxPasses) { passOptions.set(index, next); hasPending = true; continue; }
        const best = state.best ?? item;
        const stopReason = grounded ? 'matching-action-context' : next ? 'pass-limit'
          : canRefine ? 'no-further-expansion'
            : best.assessment?.actionRequested && !best.assessment.actionAndTargetMatched ? 'no-grounded-answer'
              : best.sequence.stopReason;
        const note = stopReason === 'pass-limit'
          ? `\n\nInvestigation stopped after ${state.history.length} complete passes; additional candidate subjects or ranked paths remain to inspect.` : '';
        settledItems.set(index, { ...best, answer: `${best.answer ?? ''}${note}`,
          sequence: { maxPasses, passes: state.history, stopReason } });
      }
      if (!hasPending) break;
    }
    if (!response) return null;
    const items = Array.isArray(response.items) ? response.items as AttemptItem[] : [response];
    const finalItems = items.map((item, index) => settledItems.get(typeof item.index === 'number' ? item.index : index) ?? item);
    return Array.isArray(response.items) ? { ...response, items: finalItems } : finalItems[0]!;
  };

  if (!input.sourceId && !input.rankBy && !input.semanticDepth && questions.length === 1 && questions.every(Boolean)) {
    const analyzed = questions.map(text => ({ text, terms: interpretations.get(text)!.terms }));
    const repositoryWords = new Set(['project', 'repository', 'repo', 'codebase']);
    const needsRepository = analyzed.some(item => item.terms.length && item.terms.every(term => repositoryWords.has(term)));
    if (!needsRepository) {
      let candidateSource: IntelligenceGraph | undefined;
      const result = await withIndexedLocalGraph(input.project, { ref: input.ref, graphId: input.graphId }, async envelope => {
        const selections = new Map<boolean, { graph: IntelligenceGraph; prepared: PreparedQuestion }>();
        return investigate(async () => {
        candidateSource = envelope;
        const widened = Boolean(passOptions.get(0)?.includeWeakerSubjects);
        const cached = selections.get(widened);
        if (cached) {
          indexedPrepared = { ...cached.prepared, input: filterInput(questions[0]!, input.scope) };
          rememberGraphSubjects(cached.graph, indexedPrepared.input, indexedPrepared.plan);
          return run(cached.graph);
        }
        const plannedInput = filterInput(questions[0]!, input.scope);
        let prepared: PreparedQuestion | undefined;
        const graph = await materializeIndexedQuestionGraph(envelope, analyzed, {
          includeDeclaredActions: Boolean(Object.keys(plannedInput.lexicalHints ?? {}).length),
          async selectSubjects(candidate, phase) {
            prepared = await prepareQuestion(candidate, questions[0]!, input.scope, phase === 'aliases');
            return { ids: prepared.plan.subjects.map(node => node.id), selection: prepared.plan.selection };
          },
          rememberSelection(selected) {
            if (!prepared) return;
            const fullSubjects = new Map(selected.nodes.map(node => [node.id, node]));
            prepared.plan.subjects = prepared.plan.subjects.map(node => {
              const full = fullSubjects.get(node.id);
              if (!full) throw new Error(`Selected graph subject is unavailable: ${node.id}`);
              return full;
            });
            indexedPrepared = prepared;
            rememberGraphSubjects(selected, prepared.input, prepared.plan);
          },
          ...(input.depth !== undefined ? { depth: input.depth } : {}),
          ...(input.scope ? { scope: input.scope } : {}),
          ...(input.comparisonIds?.length ? { comparisonIds: input.comparisonIds } : {}),
          ...(input.comparisonScope ? { comparisonScope: input.comparisonScope } : {}),
          ...(input.comparisonKinds?.length ? { comparisonKinds: input.comparisonKinds } : {}),
        });
        if (graph && prepared) selections.set(widened, { graph, prepared });
        return graph ? await run(graph) : null;
      });
      }, async graph => investigate(async () => run(graph)));
      if (result) return { ...result, observability: { instanceId: runtimeInstanceId, graphAccess: null, generationColdBuild: null,
        queryArtifacts: null, analysisMs: null, elapsedBeforeSerializationMs: Date.now() - requestStarted,
        mode: 'local-selection', serializationMs: null } };
      if (candidateSource) {
        const { graph, access } = await graphContext(input.project, { ...(input.ref ? { ref: input.ref } : {}), ...(input.graphId ? { graphId: input.graphId } : {}) });
        const analysisStarted = Date.now();
        const answer = await investigate(async () => run(graph));
        if (!answer) throw new Error('Graph investigation did not return a result');
        return { ...answer, observability: { instanceId: runtimeInstanceId, graphAccess: access?.accessTiming ?? null,
          generationColdBuild: access?.buildTiming ?? null, queryArtifacts: access?.queryArtifacts ?? null,
          analysisMs: Date.now() - analysisStarted, elapsedBeforeSerializationMs: Date.now() - requestStarted,
          mode: 'full-graph-fallback', serializationMs: null } };
      }
    }
  }
  const { graph, access } = await graphContext(input.project, { ...(input.ref ? { ref: input.ref } : {}), ...(input.graphId ? { graphId: input.graphId } : {}) });
  const analysisStarted = Date.now();
  const answer = await investigate(async () => run(graph));
  if (!answer) throw new Error('Graph investigation did not return a result');
  return { ...answer, observability: { instanceId: runtimeInstanceId, graphAccess: access?.accessTiming ?? null,
    generationColdBuild: access?.buildTiming ?? null, queryArtifacts: access?.queryArtifacts ?? null,
    analysisMs: Date.now() - analysisStarted, elapsedBeforeSerializationMs: Date.now() - requestStarted,
    mode: 'full-graph', serializationMs: null } };
}

export async function workbenchSources(project: string, ref?: string | undefined, graphId?: string | undefined): Promise<Record<string, unknown>> {
  const configured = await listTechnicalSources(project);
  const describe = (graph: Awaited<ReturnType<typeof graphSourceMetadata>>) => ({
    project,
    graphId: graph.graphId,
    revision: graph.repositoryRevision,
    sources: configured,
    observedGraphSources: graph.sources,
    unavailableSourceIds: graph.unavailableSourceIds,
    coverage: graph.coverage ?? null,
    note: 'Technical sources are operational read-only inputs. Query results retain their own evidence and observation provenance.',
  });
  // The generation envelope already retains source and coverage metadata.
  // Reading it does not need to materialize every node and relationship.
  return describe(await graphSourceMetadata(project, ref, graphId));
}
