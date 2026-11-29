import path from 'node:path';
import ts from 'typescript';
import type { GraphNode } from '../types.js';
import { compilerTypeScriptReferences, type CompilerBindingResult } from './typescriptCompilerLens.js';

/** TypeScript owns config inheritance, include/exclude and project references. */
export function compilerProjectPlan(root: string, sourcePaths: Iterable<string>, configPaths: string[], fallback: ts.CompilerOptions) {
  const sources = [...sourcePaths].sort();
  const byAbsolute = new Map(sources.map(file => [path.resolve(root, file), file]));
  const groups: Array<{ config: string | null; options: ts.CompilerOptions; references?: readonly ts.ProjectReference[]; files: string[] }> = [];
  const claimed = new Set<string>();
  const diagnostics: string[] = [];
  // Analyze every project that includes a file; nested and ordinary configs
  // come first when a consumer needs one default for module navigation.
  const configs = [...configPaths].sort((a, b) => {
    const depth = b.split('/').length - a.split('/').length;
    if (depth) return depth;
    const standard = (name: string) => /(?:^|\/)(?:tsconfig|jsconfig)\.json$/iu.test(name) ? 0 : 1;
    return standard(a) - standard(b) || a.localeCompare(b);
  });
  for (const config of configs) {
    const absolute = path.resolve(root, config);
    const read = ts.readConfigFile(absolute, ts.sys.readFile);
    if (read.error) { diagnostics.push(`${config}: ${ts.flattenDiagnosticMessageText(read.error.messageText, ' ')}`); continue; }
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(absolute), undefined, absolute);
    for (const error of parsed.errors) diagnostics.push(`${config}: ${ts.flattenDiagnosticMessageText(error.messageText, ' ')}`);
    const files = parsed.fileNames.map(name => byAbsolute.get(path.resolve(name)))
      .filter((name): name is string => Boolean(name));
    if (!files.length) continue;
    for (const file of files) claimed.add(file);
    groups.push({ config, options: { ...parsed.options, noEmit: true },
      ...(parsed.projectReferences ? { references: parsed.projectReferences } : {}), files });
  }
  const uncovered = sources.filter(file => !claimed.has(file));
  if (uncovered.length) {
    groups.push({ config: null, options: fallback, files: uncovered });
    diagnostics.push(`${uncovered.length} source files are outside the selected TypeScript projects; analyzed with inferred options`);
  }
  return { groups, diagnostics };
}

/** Apply the compiler once per actual project, retaining one canonical graph. */
export function compilerProjectReferences(input: {
  root: string; sourceTexts: Map<string, string>; configPaths: string[]; fallback: ts.CompilerOptions;
  nodes: GraphNode[]; fileNodes: Map<string, GraphNode>;
  plan?: ReturnType<typeof compilerProjectPlan>;
}): CompilerBindingResult {
  const plan = input.plan ?? compilerProjectPlan(input.root, input.sourceTexts.keys(), input.configPaths, input.fallback);
  const nodes: GraphNode[] = [], edges: CompilerBindingResult['edges'] = [];
  const problems = [...plan.diagnostics];
  let resolvedBindings = 0, visitedFiles = 0, sourceBytes = 0;
  let state: CompilerBindingResult['state'] = plan.groups.length ? 'completed' : 'not-applicable';
  const allPaths = new Set(input.sourceTexts.keys());
  for (const group of plan.groups) {
    const result = compilerTypeScriptReferences({ root: input.root,
      sourceTexts: new Map(group.files.map(file => [file, input.sourceTexts.get(file)!])),
      nodes: input.nodes, fileNodes: input.fileNodes, options: group.options,
      trackedSourcePaths: allPaths, ...(group.references ? { projectReferences: group.references } : {}) });
    nodes.push(...result.nodes);
    for (const edge of result.edges) edges.push({ ...edge,
      evidence: [...new Set([...edge.evidence, `TypeScript project: ${group.config ?? 'inferred'}`])] });
    resolvedBindings += result.resolvedBindings;
    visitedFiles += result.coverage?.visitedFiles ?? 0;
    sourceBytes += result.coverage?.sourceBytes ?? 0;
    if (result.state === 'unavailable' || result.state === 'bounded-out') state = result.state;
    if (result.reason) problems.push(`${group.config ?? 'inferred project'}: ${result.reason}`);
  }
  return { nodes, edges, sourceFiles: allPaths.size, resolvedBindings, state,
    reason: problems.length ? problems.join('; ') : null,
    coverage: { sourceBytes, visitedFiles, maxFiles: Number.MAX_SAFE_INTEGER, maxSourceBytes: Number.MAX_SAFE_INTEGER,
      maxBindings: Number.MAX_SAFE_INTEGER, completeForEligibleSources: state === 'completed' && !problems.length && visitedFiles >= allPaths.size } };
}
