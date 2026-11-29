import type { IntelligenceGraph } from '../types.js';

/** Coverage for a particular subject, direction, relationship and target. */
export function relationshipCovered(graph: IntelligenceGraph, subjectId: string, kind: string,
  direction: 'inbound' | 'outbound', targetId?: string): boolean {
  return (graph.relationshipCoverage ?? []).some(item => item.complete && item.subjectId === subjectId
    && item.relationshipKind === kind && item.direction === direction
    && (item.allTargets === true || (targetId !== undefined && item.comparisonIds?.includes(targetId))));
}

/** A bounded traversal is exhaustive only if every explored frontier is covered. */
export function traversalCovered(graph: IntelligenceGraph, subjects: string[], kinds: string[],
  direction: 'inbound' | 'outbound', maxDepth: number): boolean {
  if (!subjects.length || !kinds.length) return false;
  const allowed = new Set(kinds), adjacency = new Map<string, typeof graph.edges>();
  for (const edge of graph.edges) {
    if (!allowed.has(edge.kind)) continue;
    const id = direction === 'outbound' ? edge.from : edge.to;
    if (!id) continue;
    const entries = adjacency.get(id) ?? []; entries.push(edge); adjacency.set(id, entries);
  }
  let frontier = new Set(subjects);
  const seen = new Set(subjects);
  for (let hop = 0; hop < maxDepth && frontier.size; hop++) {
    const next = new Set<string>();
    for (const id of frontier) {
      if (!kinds.every(kind => relationshipCovered(graph, id, kind, direction))) return false;
      for (const edge of adjacency.get(id) ?? []) {
        const target = direction === 'outbound' ? edge.to : edge.from;
        if (edge.status !== 'resolved' || !target) return false;
        if (!seen.has(target)) { seen.add(target); next.add(target); }
      }
    }
    frontier = next;
  }
  return true;
}
