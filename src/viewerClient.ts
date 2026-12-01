import { MultiGraph } from 'graphology';
import FA2Layout from 'graphology-layout-forceatlas2/worker.js';
import Sigma from 'sigma';
import { basicSetup, EditorView } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { oneDark } from '@codemirror/theme-one-dark';
import { createDockview, type DockviewApi } from 'dockview';
import dockviewCss from 'dockview/dist/styles/dockview.css';

declare global {
  interface Window {
    __DI_SHARED_PANES__?: Record<string, HTMLElement>;
    __DEVINT_VIEWER__?: { project: string; ref?: string; graphId?: string; accountGraphId?: string; graphName?: string; runOptions?: Array<{ id: string; label: string }>; section?: string; local?: boolean; machineBuild?: boolean; buildRevision?: string; revision?: string | null; shellOnly?: boolean; graphDocument?: boolean };
  }
}

const retainedViews = new Map<string, { head: DocumentFragment; body: DocumentFragment; epoch: number }>();
function viewerElement(id: string): HTMLElement | null {
  const local = document.getElementById(id);
  if (local) return local;
  for (const pane of Object.values(window.__DI_SHARED_PANES__ ?? {})) {
    if (pane.id === id) return pane;
    const found = pane.querySelector<HTMLElement>('[id="' + CSS.escape(id) + '"]');
    if (found) return found;
  }
  for (const view of retainedViews.values()) {
    const found = view.body.querySelector<HTMLElement>('[id="' + CSS.escape(id) + '"]');
    if (found) return found;
  }
  return null;
}

type Section = 'overview' | 'explore' | 'semantics' | 'parity' | 'query' | 'sources' | 'changes' | 'local';
type ExploreMode = 'summary' | 'list' | 'table' | 'graph' | 'raw';
type GraphLens = 'architecture' | 'parity' | 'code';
type ProjectionNode = { id: string; kind: string; layer?: string; name?: string; locator?: string; value?: unknown; evidenceIds?: string[] };
type ProjectionEdge = { id: string; from: string | null; to: string | null; kind: string; status: string; strategy?: string; confidence?: number | null; evidenceIds?: string[] };
type Projection = { project: string; graphId?: string; revision?: string | null; sourceState?: { headRevision: string }; sourceFingerprint?: string | null; analyzerVersion?: string; selected?: string; ambiguous?: boolean; candidatesTruncated?: boolean; candidates?: Array<{ id: string; kind: string; layer: string; name: string | null; locator: string }>; nodes: ProjectionNode[]; edges: ProjectionEdge[]; evidence?: unknown[]; coverage?: any; truncated?: boolean };

const config = window.__DEVINT_VIEWER__;
if (!config?.project) throw new Error('Development Intelligence Workbench is missing project context');
const viewerConfig = config;
const sessionParameters = new URLSearchParams(window.location.search);
const documentGraphSession = sessionParameters.has('sessionSlot') && sessionParameters.has('sessionGeneration') ? { slot: sessionParameters.get('sessionSlot')!, generation: sessionParameters.get('sessionGeneration')! } : undefined;
const newWorkbenchSessionId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
const workbenchSessionSlot = newWorkbenchSessionId();
let workbenchSessionSequence = 0;
function clearWorkbenchGraphSession(): void {
  if (!viewerConfig.shellOnly) return;
  const generation = newWorkbenchSessionId(), sequence = ++workbenchSessionSequence;
  void fetch('/account/workspace', { method: 'POST', headers: { 'content-type': 'application/json' }, keepalive: true, body: JSON.stringify({ action: 'clear-graph-session', slot: workbenchSessionSlot, generation, sequence }) }).catch(() => {});
}

function savedPositiveSetting(name: string, fallback: number): number {
  try {
    const value = Number(window.localStorage.getItem(`di:${viewerConfig.project}:${name}`));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  } catch { return fallback; }
}
function savePositiveSetting(name: string, value: number): void {
  try { window.localStorage.setItem(`di:${viewerConfig.project}:${name}`, String(value)); } catch { /* session control remains usable */ }
}

const sectionHead = viewerElement('section-head') as HTMLElement;
const content = viewerElement('content') as HTMLElement;
const inspectorContext = viewerElement('inspector-context') as HTMLElement;
const inspectorTabs = viewerElement('inspector-tabs') as HTMLElement;
const inspectorBody = viewerElement('inspector-body') as HTMLElement;
const inspectorProgress = document.createElement('div');
inspectorProgress.id = 'inspector-progress';
inspectorProgress.setAttribute('role', 'status');
inspectorProgress.setAttribute('aria-live', 'polite');
inspectorBody.before(inspectorProgress);
const projectSelect = viewerElement('project-select') as HTMLSelectElement;
const revisionForm = viewerElement('revision-form') as HTMLFormElement;
const revisionInput = viewerElement('revision-input') as HTMLInputElement;
const globalForm = viewerElement('global-query') as HTMLFormElement;
const globalInput = viewerElement('global-query-input') as HTMLInputElement;
const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-section]'));

let section: Section = (['overview', 'explore', 'semantics', 'parity', 'query', 'sources', 'changes', 'local'].includes(viewerConfig.section ?? '') ? viewerConfig.section : 'overview') as Section;
let sectionEpoch = 0;
let exploreMode: ExploreMode = 'graph';
let graphLens: GraphLens = 'architecture';
let graphLimit = savedPositiveSetting('graphNodes', 700);
let graphDepth = savedPositiveSetting('graphDepth', 2);
let queryPageSize = savedPositiveSetting('queryPageSize', 20);
let queryMaxPasses = savedPositiveSetting('queryMaxPasses', 5);
let exploreQuery = '';
let auditOffset = 0;
let graphSelected = '';
let lastExplore: any = null;
let exploreSequence = 0;
let explorePending: { query: string; promise: Promise<void> } | null = null;
let querySequence = 0;
let graphIntentSequence = 0;
let selectedInspection: any = null;
let inspectionSequence = 0;
let inspectorTab = 'summary';
let renderer: Sigma | null = null;
let graphResizeObserver: ResizeObserver | null = null;
let graphKindFilter = '';
let graphStatusFilter = '';
let graphDirectionFilter = '';
let graphRelationshipFilter = '';
type GraphPositions = Record<string, { x: number; y: number }>;
type GraphContext = { subject: string; query: string; investigation: boolean; direction: string; lens: GraphLens; kind: string; relationship: string; status: string; limit: number; depth: number; focus?: string; selectedNodes?: string[]; selectedEdges?: string[]; camera?: { x: number; y: number; ratio: number; angle: number }; projection?: Projection; positions?: GraphPositions; bounds?: { x: [number, number]; y: [number, number] } };
const graphHistory: GraphContext[] = [];
let visibleGraphProjection: Projection | null = null;
let suspendedGraph: { projection: Projection; positions: GraphPositions; camera: NonNullable<GraphContext['camera']>; bounds: NonNullable<GraphContext['bounds']>; intent: number; investigation: unknown } | null = null;
type LayoutSupervisor = { start(): void; kill(): void };
const ForceLayout = FA2Layout as unknown as new (graph: MultiGraph, options: { settings: { barnesHutOptimize: boolean; scalingRatio: number; gravity: number; slowDown: number; linLogMode: boolean; strongGravityMode: boolean } }) => LayoutSupervisor;
let layoutSupervisor: LayoutSupervisor | null = null;
let layoutTimer: number | undefined;
const expansionLimits = new Map<string, { limit: number; complete: boolean }>();
function stopGraphLayout(): void {
  window.clearTimeout(layoutTimer); layoutTimer = undefined;
  layoutSupervisor?.kill(); layoutSupervisor = null;
}
let preferredQuerySource = '';
let queryDraft = '';
const queryPanel = document.createElement('div');
const graphStyles = document.createElement('style');
graphStyles.textContent = `
  #inspector-progress:not(:empty),#explore-progress:not(:empty),#graph-progress:not(:empty),#query-progress:not(:empty){padding:7px 9px;color:#c6d8e8;font-size:12px;line-height:1.45}
  #inspector-progress:empty,#explore-progress:empty,#graph-progress:empty,#query-progress:empty{display:none}
  .inspector:has(#inspector-progress:not(:empty):not([hidden])){grid-template-rows:auto auto auto minmax(0,1fr)}
  .di-dockview .inspector:has(#inspector-progress:not(:empty):not([hidden])){grid-template-rows:auto auto auto auto minmax(0,1fr)}
  .graph-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:7px}
  .graph-toolbar button,.graph-toolbar summary,.graph-selection button{font-size:12px}
  .graph-filters,.graph-browse{position:relative;color:#c6d8e8;font-size:12px}
  .graph-filters summary,.graph-browse summary{cursor:pointer;list-style:none;border:1px solid #38516e;border-radius:6px;background:#14243a;padding:6px 9px}
  .graph-filter-menu{position:absolute;top:calc(100% + 5px);left:0;z-index:12;width:min(360px,calc(100vw - 36px));max-height:min(480px,65vh);overflow:auto;padding:10px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:7px;background:#101c2b;border:1px solid #38516e;border-radius:8px;box-shadow:0 10px 30px #000a}
  .graph-filter-menu label{display:grid;gap:3px;min-width:0}.graph-filter-menu label:nth-of-type(-n+3){grid-column:1/-1}.graph-filter-menu select,.graph-filter-menu input{width:100%;min-width:0;background:#0d1624;color:#edf4ff;border:1px solid #38516e;border-radius:5px;padding:5px}
  .graph-browse-menu{position:absolute;top:calc(100% + 5px);left:0;z-index:15;width:min(400px,calc(100vw - 36px));max-height:min(500px,65vh);overflow:auto;padding:10px;background:#101c2b;border:1px solid #38516e;border-radius:8px;box-shadow:0 10px 30px #000a}.graph-browse-menu label{display:grid;gap:4px}.graph-browse-menu input{width:100%;min-width:0;padding:7px;background:#0d1624;color:#edf4ff;border:1px solid #38516e;border-radius:5px}.graph-browse-menu p{font-size:11px;color:#b6c7d7;margin:8px 0}.graph-browse-list{display:grid;gap:3px}.graph-browse-list button{display:block;width:100%;text-align:left}.graph-browse-list strong,.graph-browse-list small{display:block;overflow-wrap:anywhere}.graph-browse-list small{color:#a9bed2;margin-top:3px}.graph-browse-more{margin-top:8px}
  .graph-menu-close{justify-self:end}.graph-filter-menu .graph-menu-close,.graph-filter-menu #graph-filter-error{grid-column:1/-1}.graph-filter-menu #graph-filter-error{margin:0;color:#ffb6aa}.graph-filter-menu #graph-filter-error:empty{display:none}
  @media(max-height:600px){
    html.di-graph-document .graph-filter-menu,html.di-graph-document .graph-browse-menu{position:fixed;top:8px;right:8px;left:auto;width:min(400px,calc(100vw - 16px));max-height:calc(100vh - 16px)}
  }
  .graph-selection{position:relative;z-index:3;display:flex;align-items:center;gap:5px;flex-wrap:wrap;pointer-events:none}
  .graph-selection:not(:has([data-selection-name]:not([hidden]))){display:none}.graph-selection{padding:0 0 7px}.graph-selection>*{pointer-events:auto}.graph-selection [data-selection-name]{padding:6px 8px;border-radius:5px;background:#152a3b;color:#e8f7ff;font-size:12px;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .graph-shell{background:radial-gradient(ellipse at 50% 35%,#12283a 0%,#0a1523 55%,#070d15 100%)}
  .graph-shell canvas{outline-offset:-3px}.graph-status{max-width:calc(100% - 24px);line-height:1.4}
  .graph-toolbar button:focus-visible,.graph-filters summary:focus-visible,.graph-selection button:focus-visible{outline:2px solid #82dcff;outline-offset:2px}
  .graph-toolbar .active{border-color:#75d6f5;background:#1b3850;color:#fff}
  .graph-filter-summary{font-size:11px;color:#a9bed2;padding:0 0 5px;overflow-wrap:anywhere}
  .graph-selection [data-selection-name]{max-width:min(45%,320px)}
  @media(prefers-reduced-motion:reduce){.graph-shell *{scroll-behavior:auto!important;transition:none!important;animation:none!important}}
`;
document.head.append(graphStyles);
if (viewerConfig.graphDocument) document.documentElement.classList.add('di-graph-document');
let queryPanelReady = false;
function updateQuestionScope(): void {
  const scope = queryPanel.querySelector<HTMLInputElement>('#query-scope');
  const label = queryPanel.querySelector<HTMLElement>('#query-active-scope');
  const clear = queryPanel.querySelector<HTMLButtonElement>('#query-clear-scope');
  if (!scope || !label || !clear) return;
  const value = scope.value.trim();
  label.textContent = value ? `Scoped to: ${scope.dataset.displayName || value}` : 'Scope: entire selected graph';
  clear.hidden = !value;
}
let graphRenderSequence = 0;
let activeInvestigation: any = null;
let investigationVisible = true;
let selectedGraphNodes = new Set<string>();
let selectedGraphEdges = new Set<string>();

function followInvestigation(selection: any): void {
  if (!selection?.graph?.graphId || !Array.isArray(selection.nodes) || !Array.isArray(selection.edges)) return;
  if (viewerConfig.accountGraphId && selection.graph.graphId !== viewerConfig.graphId) {
    inspectorProgress.textContent = 'This selection belongs to the compared snapshot. Inspect its evidence here, or open that graph from Graph Library to explore it as the primary.';
    return;
  }
  ++graphIntentSequence;
  graphHistory.length = 0;
  activeInvestigation = selection; investigationVisible = true; selectedGraphNodes.clear(); selectedGraphEdges.clear(); graphSelected = ''; graphDirectionFilter = '';
  exploreMode = 'graph';
  if (section === 'explore') void renderExploreResult(sectionEpoch);
  else void activateSection('explore');
}
function investigationGraphId(): string | undefined {
  return section === 'explore' && investigationVisible ? activeInvestigation?.graph?.graphId : undefined;
}
let parityContractText = `{
  "version": 1,
  "name": "Feature parity",
  "relationships": [
    {
      "from": "capability:example",
      "kind": "exposed-on",
      "to": "surface:example",
      "requirement": "required",
      "rationale": "Replace these IDs with the expected project relationship."
    }
  ]
}`;

const sectionCopy: Record<Section, { title: string; description: string }> = {
  overview: { title: 'Overview', description: 'Readable project intelligence: current state, quick notes, important concepts, coverage and meaningful change.' },
  explore: { title: 'Explore', description: 'Navigate connected source knowledge. Search for a subject, select a node, and inspect its evidence.' },
  semantics: { title: 'Semantics', description: 'Explore evidence-derived understanding from the selected graph.' },
  parity: { title: 'Parity', description: 'Compare interaction paths across revisions and inspect their supporting graph evidence. Optional expectations can be evaluated separately.' },
  query: { title: 'Query', description: 'Ask Development Intelligence about the project or run a bounded read-only query against a configured technical source.' },
  sources: { title: 'Sources', description: 'See what DI can actually inspect: Git, runtime origins, databases/log adapters, freshness, coverage and query capabilities.' },
  changes: { title: 'Changes', description: 'Compare source states, including current files and selected revisions.' },
  local: { title: 'Local setup', description: 'Choose storage and manage the graphs used by the Workbench, terminal and local agents.' },
};

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** Resolve account graph names only through snapshots available to this query service. */
function accountComparisonTargets(targets: Array<{ name: string; graphId: string }>, baseId: string, headId: string): void {
  const graphListDocument = viewerConfig.graphDocument ? parent.document : document;
  const rows = Array.from(graphListDocument.querySelectorAll<HTMLElement>('#graphs [data-graph-id]'));
  const primaryName = rows.find(item => item.dataset.graphId === viewerConfig.accountGraphId)?.dataset.graphName || viewerConfig.graphName || 'Graph';
  const primary = targets.find(item => item.graphId === viewerConfig.graphId);
  const baseInput = viewerElement(baseId)!;
  const base = document.createElement('select'); base.id = baseId; base.setAttribute('aria-label', 'Primary graph');
  const baseOption = new Option(`${primaryName} (primary) · ${String(viewerConfig.revision || viewerConfig.graphId).slice(0, 12)}`, primary?.name ?? '');
  baseOption.dataset.graphId = viewerConfig.graphId ?? ''; base.add(baseOption); base.disabled = true; baseInput.replaceWith(base);
  const headInput = viewerElement(headId)!;
  const head = document.createElement('select'); head.id = headId; head.setAttribute('aria-label', 'Compare with saved graph');
  head.add(new Option('Choose a saved graph', ''));
  for (const row of rows) {
    const snapshotId = row.dataset.snapshotGraphId;
    if (!snapshotId || row.dataset.graphId === viewerConfig.accountGraphId) continue;
    const match = targets.find(item => item.graphId === snapshotId);
    if (!match) continue;
    const option = new Option(`${row.dataset.graphName || 'Graph'} · ${snapshotId.slice(0, 12)}`, match.name);
    option.dataset.graphId = snapshotId; head.add(option);
  }
  headInput.replaceWith(head);
  if (!primary) throw new Error('The primary snapshot is not available to this query computer. Reopen the graph or choose a computer that can read it.');
}

function expectedComparisonIds(baseId: string, headId: string): { baseGraphId: string; headGraphId: string } {
  const base = viewerElement(baseId) as HTMLSelectElement;
  const head = viewerElement(headId) as HTMLSelectElement;
  const baseGraphId = base.selectedOptions[0]?.dataset.graphId ?? '';
  const headGraphId = head.selectedOptions[0]?.dataset.graphId ?? '';
  if (!base.value || !head.value || !baseGraphId || !headGraphId) throw new Error('Choose an available saved graph to compare with the primary.');
  return { baseGraphId, headGraphId };
}

function graphContextLabel(graphId: string | undefined): string {
  if (!graphId) return 'Graph identity unavailable';
  const rows = Array.from((viewerConfig.graphDocument ? parent.document : document).querySelectorAll<HTMLElement>('#graphs [data-graph-id]'));
  if (graphId === viewerConfig.graphId) return `${rows.find(item => item.dataset.graphId === viewerConfig.accountGraphId)?.dataset.graphName || viewerConfig.graphName || 'Graph'} (primary) · ${graphId.slice(0, 12)}`;
  const row = rows.find(item => item.dataset.snapshotGraphId === graphId);
  return `${row?.dataset.graphName || 'Comparison snapshot'} · ${graphId.slice(0, 12)}`;
}

function withContext(params: URLSearchParams): URLSearchParams {
  params.set('project', viewerConfig.project);
  if (!params.has('graphId') && !params.has('ref')) {
    if (viewerConfig.graphId) params.set('graphId', viewerConfig.graphId);
    else if (viewerConfig.ref) params.set('ref', viewerConfig.ref);
  }
  return params;
}

type ProgressReporter = (message: string) => void;

async function readResponseJson(response: Response, action: string): Promise<any> {
  const text = await response.text();
  let value: any;
  try { value = JSON.parse(text); } catch { throw new Error(`${action} is temporarily unavailable (HTTP ${response.status}). Please try again.`); }
  if (!response.ok) throw new Error(typeof value?.error === 'string' ? value.error : `${action} failed (HTTP ${response.status}). Please try again.`);
  return value;
}

async function getJson(path: string, params: URLSearchParams, progress?: ProgressReporter): Promise<any> {
  if (viewerConfig.accountGraphId) return await accountInvestigation({ path, method: 'GET', query: withContext(params).toString() }, progress);
  const response = await fetch(`${path}?${withContext(params).toString()}`, { headers: { accept: 'application/json' } });
  if (response.status === 401) { window.location.assign(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); throw new Error('Authentication required'); }
  if (!response.ok) throw new Error(await response.text());
  return await response.json();
}

async function postJson(path: string, body: Record<string, unknown>, progress?: ProgressReporter, runOn?: string): Promise<any> {
  if (viewerConfig.accountGraphId) return await accountInvestigation({ path, method: 'POST', body }, progress, runOn);
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ project: viewerConfig.project, ...(!body.graphId && viewerConfig.ref ? { ref: viewerConfig.ref } : {}), ...(!body.graphId && viewerConfig.graphId ? { graphId: viewerConfig.graphId } : {}), ...body }) });
  if (response.status === 401) { window.location.assign(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); throw new Error('Authentication required'); }
  if (!response.ok) throw new Error(await response.text());
  return await response.json();
}

if (viewerConfig.shellOnly) window.addEventListener('pagehide', event => { if (!event.persisted) clearWorkbenchGraphSession(); });
const pendingInvestigations = new Set<string>();
window.addEventListener('pagehide', () => {
  for (const jobId of pendingInvestigations) navigator.sendBeacon('/account/workspace', new Blob([JSON.stringify({ action: 'discard-investigation', jobId })], { type: 'application/json' }));
});
async function discardInvestigation(jobId: string): Promise<void> {
  const response = await fetch('/account/workspace', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'discard-investigation', jobId }), keepalive: true });
  if (!response.ok) throw new Error('Could not discard the temporary request');
  pendingInvestigations.delete(jobId);
}

async function accountInvestigation(request: Record<string, unknown>, progress?: ProgressReporter, runOn?: string, sourceContext?: { accountGraphId: string; snapshotGraphId: string }): Promise<any> {
  progress?.('Starting request for the saved snapshot…');
  let created: Response;
  try { created = await fetch('/account/workspace', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'investigate-graph', graphId: sourceContext?.accountGraphId ?? viewerConfig.accountGraphId, snapshotGraphId: sourceContext?.snapshotGraphId ?? viewerConfig.graphId, request, ...(!sourceContext && documentGraphSession ? { graphSession: documentGraphSession } : {}), ...(runOn ? { runOn } : {}) }) }); }
  catch { throw new Error('Could not confirm whether the request started. It may still be running; try again only if needed.'); }
  if (created.status === 401) { window.location.assign('/account'); throw new Error('Sign in to continue'); }
  let job: any;
  try { job = await readResponseJson(created, 'Starting the investigation'); }
  catch (error) {
    if (created.ok || created.status >= 500) throw new Error('Could not confirm whether the request started. It may still be running; try again only if needed.');
    throw error;
  }
  pendingInvestigations.add(job.id);
  try {
  let interruptions = 0;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, interruptions ? 3000 : 1000));
    let response: Response;
    try { response = await fetch(`/account/workspace?job=${encodeURIComponent(job.id)}`); }
    catch {
      progress?.('Connection interrupted; checking the same request again…');
      if (++interruptions < 4) continue;
      throw new Error('The connection to this request was lost. Run the question again.');
    }
    if (response.status === 401) { window.location.assign('/account'); throw new Error('Sign in to continue'); }
    const current = await readResponseJson(response, 'Checking the investigation');
    if (!current) throw new Error('Investigation unavailable. Please try again.');
    interruptions = 0;
    const stage = current.progress?.stage;
    const stages: Record<string, string> = { 'starting-hosted-worker': 'Starting the hosted worker…', 'preparing-hosted-worker': 'Preparing the hosted worker…', starting: 'Starting the query service…', 'querying-snapshot': 'Reading the saved snapshot…', 'transferring-investigation': 'Transferring the result…' };
    progress?.(current.state === 'queued' ? 'Waiting for the query service…' : stages[stage] ?? 'Working with the saved snapshot…');
    if (current.state === 'complete') {
      if (!current.resultParts) return current.result;
      progress?.('Retrieving the result…');
      const chunks: Uint8Array[] = [];
      for (let index = 0; index < current.resultParts; index++) {
        const partResponse = await fetch(`/account/workspace?job=${encodeURIComponent(job.id)}&part=${index}`);
        if (!partResponse.ok) {
          const problem = await partResponse.json().catch(() => null);
          throw new Error(problem?.error ?? 'Could not retrieve investigation result');
        }
        const { part } = await readResponseJson(partResponse, 'Retrieving the investigation result');
        const binary = atob(part);
        chunks.push(Uint8Array.from(binary, character => character.charCodeAt(0)));
      }
      const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0), bytes = new Uint8Array(length);
      let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      return JSON.parse(new TextDecoder().decode(bytes));
    }
    if (current.state === 'failed') throw new Error(current.error ?? 'Investigation failed');
  }
  } finally { void discardInvestigation(job.id).catch(() => {}); }
}

function setHead(actions = ''): void {
  const copy = sectionCopy[section];
  sectionHead.innerHTML = `<div><div class="section-title">${copy.title}</div><div class="section-description">${copy.description}</div></div><div class="section-actions">${actions}</div>`;
}

function metric(label: string, value: unknown): string {
  return `<div class="metric"><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
}

function empty(title: string, message: string): string {
  return `<div class="empty"><div><strong>${esc(title)}</strong>${esc(message)}</div></div>`;
}

function nodeRow(node: any): string {
  return `<button class="row row-button" data-node="${esc(node.id)}"><span class="badge">${esc(node.kind)}</span><span class="row-main"><strong>${esc(node.name ?? node.id)}</strong><small>${esc(node.locator ?? node.layer ?? '')}</small></span><span>→</span></button>`;
}

function preserveGraphSelection(): void {
  const progress = viewerElement('graph-progress');
  if (progress?.textContent) {
    ++graphRenderSequence;
    progress.textContent = 'Selection changed. The previous graph request will not replace it.';
  }
}

function wireNodeButtons(root: ParentNode = content, graphId?: string): void {
  for (const button of Array.from(root.querySelectorAll<HTMLButtonElement>('[data-node]'))) {
    button.addEventListener('click', () => {
      const id = button.dataset.node!;
      ++graphIntentSequence; preserveGraphSelection();
      const explicitGraph = button.dataset.graphId || graphId;
      if (section === 'explore' && renderer && (!explicitGraph || explicitGraph === investigationGraphId())) {
        const graph = renderer.getGraph();
        if (graph.hasNode(id)) {
          graphSelected = id; selectedGraphNodes.clear(); selectedGraphNodes.add(id);
          renderer.refresh();
          const scope = viewerElement('graph-scope') as HTMLButtonElement | null;
          if (scope) { scope.disabled = false; scope.hidden = false; }
          const compare = viewerElement('graph-compare-selection'); if (compare) compare.hidden = false;
          const label = viewerElement('graph-selected-label');
          if (label) { label.textContent = `Selected: ${graph.getNodeAttribute(id, 'label')}`; label.hidden = false; }
          for (const id of ['graph-expand', 'graph-neighborhood', 'graph-clear-selection']) { const control = viewerElement(id); if (control) control.hidden = false; }
          const neighborhood = viewerElement('graph-neighborhood') as HTMLButtonElement | null; if (neighborhood) neighborhood.disabled = false;
        }
      }
      void openInspector(id, explicitGraph, button.querySelector('strong')?.textContent ?? undefined);
    });
  }
}

function assessmentStatusClass(status: string): string {
  if (status === 'supported') return 'status-good';
  if (status === 'contradicted') return 'status-bad';
  return 'status-warn';
}

function renderAssessment(data: any, compact = false, context?: any): string {
  if (!data?.claims || !Array.isArray(data.claims)) return '';
  const claims = data.claims as any[];
  const findings = Array.isArray(data.findings) ? data.findings as any[] : [];
  const hypotheses = Array.isArray(data.hypotheses?.items) ? data.hypotheses.items as any[] : [];
  const findingGroups = Array.isArray(data.findingSummary?.groups) ? data.findingSummary.groups as any[] : [];
  const facets = Object.entries(data.realization?.facets ?? {}) as Array<[string, any]>;
  const requiredFacets = new Set<string>(data.realization?.requiredFacets ?? []);
  const coverage = data.coverage;
  const coverageLabel = coverage?.completeForTrackedSources === true ? 'exhaustive tracked-source coverage' : coverage?.completeForEligibleSources === true ? 'eligible sources complete · tracked coverage not exhaustive' : coverage ? 'incomplete eligible-source coverage' : 'coverage unavailable';
  const facetRows = facets.map(([name, facet]) => {
    const required = requiredFacets.has(name);
    const statusClass = facet.observed ? 'status-good' : required ? 'status-warn' : '';
    const label = facet.observed ? 'proven' : required ? 'required · proof incomplete' : 'not proven';
    return `<div class="assessment-facet"><span class="badge ${statusClass}">${esc(label)}</span><strong>${esc(name)}</strong>${compact ? '' : `<small>${esc((facet.nodeIds ?? []).length)} supporting node(s)</small>`}</div>`;
  }).join('');
  const reachDimensions = (Object.entries(data.reach?.dimensions ?? {}) as Array<[string, any]>).filter(([, dimension]) => dimension?.observed);
  const reachRows = reachDimensions.map(([name, dimension]) => {
    const shortest = Array.isArray(dimension.paths) ? dimension.paths[0] : null;
    const pathLabel = shortest?.relationshipKinds?.length ? shortest.relationshipKinds.join(' → ') : 'resolved graph path';
    return `<div class="assessment-facet"><span class="badge status-good">resolved</span><strong>${esc(name)}</strong><small>${esc(dimension.count ?? dimension.targetIds?.length ?? 0)} reachable target(s)${compact ? '' : ` · shortest: ${esc(pathLabel)}`}</small></div>`;
  }).join('');
  const reachMechanisms = (Object.entries(data.reach?.mechanisms ?? {}) as Array<[string, unknown]>)
    .filter(([, count]) => Number(count) > 0)
    .map(([name, count]) => `<span class="badge">${esc(name)} · ${esc(Number(count))}</span>`)
    .join(' ');
  const reachExcluded = data.reach?.excludedRelationships;
  const reachSection = reachDimensions.length
    ? `<div class="assessment-section"><h3>Typed reach</h3><p class="muted">Resolved paths only · reach describes connection, not impact severity.</p><div class="assessment-facets">${reachRows}</div>${!compact && reachMechanisms ? `<p class="muted" style="margin-top:8px">Connection mechanisms</p><div>${reachMechanisms}</div>` : ''}${!compact && reachExcluded ? `<p class="muted" style="margin-top:8px">${esc(reachExcluded.candidate ?? 0)} candidate and ${esc(reachExcluded.unresolved ?? 0)} unresolved relationship(s) excluded from reach paths.</p>` : ''}</div>`
    : '';
  const claimRows = claims.map(item => {
    const proof = item.proof ?? {};
    const proofSummary = `${(proof.nodeIds ?? []).length} nodes · ${(proof.edgeIds ?? []).length} admissible relationships · ${(proof.evidenceIds ?? []).length} evidence records`;
    const scope = proof.coverage?.claimScope;
    const scopeLabel = scope ? `${scope.scope} scope · ${scope.completeForClaimScope ? 'source-file processing complete' : 'source-file processing incomplete'}${scope.supportsNegative ? ' · absence may support a bounded negative' : ''}` : 'claim coverage unavailable';
    const rejected = proof.admissibility?.rejectedEdgeIds?.length ? ` · ${proof.admissibility.rejectedEdgeIds.length} relationship(s) excluded for this proof purpose` : '';
    const evidence = (proof.evidence ?? []).map((record: any) => `<li>${esc(record.locator ?? record.id)}</li>`).join('');
    return `<div class="assessment-item"><div><span class="badge ${assessmentStatusClass(item.status)}">${esc(item.status)}</span> <span class="muted">${esc(proof.ruleId ?? item.type)}</span></div><strong>${esc(item.statement)}</strong><small>${esc(proofSummary + rejected)}</small><small>${esc(scopeLabel)}</small>${!compact && evidence ? `<details><summary class="muted">Evidence locations</summary><ul>${evidence}</ul></details>` : ''}</div>`;
  }).join('');
  const hypothesisRows = hypotheses.map(item => `<div class="assessment-item"><div><span class="badge status-warn">suggested · proof incomplete</span> <span class="muted">${esc(item.kind)}</span></div><strong>${esc((item.from ?? 'unknown') + ' → ' + (item.to ?? 'unresolved'))}</strong><small>Candidate relationship ${esc(item.edgeId)} · does not satisfy proof</small></div>`).join('');
  const findingRows = findings.map(item => `<div class="assessment-item"><div><span class="badge status-warn">${esc(item.category)}</span> <span class="muted">${esc(item.ruleId)}</span></div><strong>${esc(item.summary)}</strong><small>${esc((item.affectedIds ?? []).length)} affected graph record(s)</small></div>`).join('');
  const findingGroupRows = findingGroups.map(item => `<div class="assessment-item"><div><span class="badge status-warn">${esc(item.count)} finding${item.count === 1 ? '' : 's'}</span> <span class="muted">${esc(item.relationshipKind ?? item.ruleId)}</span></div><strong>${esc(item.ruleId)}</strong><small>${esc((item.affectedIds ?? []).length)} distinct affected graph record(s)</small></div>`).join('');
  const findingScope = data.findingSummary?.scope;
  const findingScopeLabel = findingScope ? `Resolved radius ${findingScope.resolvedDepth} from ${findingScope.rootId} · ${findingScope.nodeCount} nodes in scope` : 'Repository-wide or coverage-only scope';
  return `<div class="assessment"><div class="assessment-head"><div><h3>Evidence-backed assessment</h3><h2 class="${assessmentStatusClass(data.answerStatus)}">${esc(data.answerStatus)}</h2></div><div class="assessment-meta">Revision ${esc(data.revision ?? (context?.sourceState?.headRevision ? `working files · HEAD ${context.sourceState.headRevision}` : context?.revision ?? 'unknown'))}<br>${esc(coverageLabel)}</div></div>${facets.length ? `<div class="assessment-section"><h3>Capability realization</h3><div class="assessment-facets">${facetRows}</div></div>` : ''}${reachSection}<div class="assessment-section"><h3>Claims and proof</h3><div class="list">${claimRows}</div></div>${hypotheses.length ? `<div class="assessment-section"><h3>Suggested relationships</h3><p class="muted">Candidates are hypotheses for follow-up inspection, not findings and not proof.</p><div class="list">${hypothesisRows}</div></div>` : ''}${findings.length ? `<div class="assessment-section"><h3>Finding groups</h3><p class="muted">${esc(findingScopeLabel)}</p><div class="list">${findingGroupRows}</div>${compact ? '' : `<details><summary class="muted">${esc(findings.length)} underlying findings</summary><div class="list" style="margin-top:8px">${findingRows}</div></details>`}</div>` : ''}${compact ? '' : `<details><summary class="muted">Raw assessment record</summary><pre class="raw">${esc(JSON.stringify(data, null, 2))}</pre></details>`}</div>`;
}

function setInspectorTabs(): void {
  const tabs = ['summary', 'connections', 'code', 'evidence', 'changes'];
  inspectorTabs.innerHTML = tabs.map(tab => `<button data-inspector-tab="${tab}" class="${inspectorTab === tab ? 'active' : ''}">${tab[0]!.toUpperCase()}${tab.slice(1)}</button>`).join('');
  for (const button of Array.from(inspectorTabs.querySelectorAll<HTMLButtonElement>('[data-inspector-tab]'))) {
    button.addEventListener('click', () => { inspectorTab = button.dataset.inspectorTab!; setInspectorTabs(); renderInspector(); });
  }
}

function renderInspector(): void {
  if (!selectedInspection || selectedInspection.ambiguous) {
    inspectorContext.textContent = selectedInspection?.ambiguous ? 'Choose a result' : '';
    if (selectedInspection?.ambiguous) {
      inspectorTabs.innerHTML = '';
      inspectorBody.innerHTML = `<div class="list">${(selectedInspection.candidates ?? []).map((item: any) => nodeRow(item)).join('')}</div>`;
      wireNodeButtons(inspectorBody);
    }
    return;
  }
  const data = selectedInspection;
  const entity = data.entity;
  inspectorContext.textContent = viewerConfig.accountGraphId ? `${entity.kind ?? 'Selection'} · ${graphContextLabel(data.graphId)}` : entity.kind ?? '';
  setInspectorTabs();
  if (inspectorTab === 'summary') {
    const families = (data.families ?? []).filter((family: any) => family.subject && family.id !== entity.id);
    const facts = (data.facts ?? []).map((item: any) => `<button class="row row-button" data-node="${esc(item.fact.id)}"><span class="row-main"><strong>${esc(item.relationship.kind)}</strong><small>${esc(String(item.fact.raw ?? item.fact.name ?? '').split('\n')[0])}${String(item.fact.raw ?? item.fact.name ?? '').includes('\n') ? ' …' : ''}</small></span></button>`).join('');
    inspectorBody.innerHTML = `<div class="inspector-title">${esc(entity.name ?? entity.id)}</div><div class="inspector-sub">${esc(entity.locator ?? '')}</div><div style="margin:10px 0"><span class="badge">${esc(entity.kind)}</span> <span class="badge">${esc(entity.layer ?? 'structural')}</span></div>${(data.quickNotes ?? []).map((note: string) => `<div class="quick-note">${esc(note)}</div>`).join('')}${facts ? `<h3>Source facts</h3><div class="list">${facts}</div>` : ''}${families.length ? `<h3>Related subjects</h3><div class="list">${families.map((family: any) => `<button class="row row-button" data-node="${esc(family.id)}"><span class="row-main"><strong>${esc(family.subject.name)}</strong><small>${esc(family.roles.join(', '))} · ${esc(family.subject.locator)}</small></span></button>`).join('')}</div>` : ''}${(data.familyMembers ?? []).length ? `<details><summary>Connected context (${data.familyMembers.length})</summary><div class="list">${data.familyMembers.map((member: any) => `<button class="row row-button" data-node="${esc(member.id)}"><span class="row-main"><strong>${esc(member.name)}</strong><small>${esc(member.roles.join(', '))} · ${esc(member.locator)}</small></span></button>`).join('')}</div></details>` : ''}${(entity.contributions ?? []).length ? `<h3>Source analysis contributions</h3>${entity.contributions.map((item: any) => `<div class="quick-note">${esc(item.producer)} ${esc(item.version)} · ${esc(item.locator)}</div>`).join('')}` : ''}${renderAssessment(data.assessment, true, data)}<details style="margin-top:12px"><summary class="muted">Technical record</summary><pre class="raw">${esc(JSON.stringify(entity, null, 2))}</pre></details>`;
    wireNodeButtons(inspectorBody, data.graphId);
    if (data.investigation) { const button = document.createElement('button'); button.textContent = 'Show connections on graph'; button.addEventListener('click', () => followInvestigation(data.investigation)); inspectorBody.prepend(button); }
    return;
  }
  if (inspectorTab === 'connections') {
    inspectorBody.innerHTML = (data.connections ?? []).length ? `<div class="list">${data.connections.map((item: any) => `<div><button class="row row-button" ${item.neighbor ? `data-node="${esc(item.neighbor.id)}"` : 'disabled'}><span class="badge ${item.status === 'resolved' ? 'status-good' : item.status === 'candidate' ? 'status-warn' : 'status-bad'}">${esc(item.status)}</span><span class="row-main"><strong>${esc(item.direction === 'outbound' ? '→' : '←')} ${esc(item.neighbor?.name ?? 'unresolved')}</strong><small>${esc(item.kind)} · ${esc(item.neighbor?.kind ?? '')}</small></span></button><button type="button" data-relationship="${esc(item.edgeId)}">Inspect relationship</button></div>`).join('')}</div>` : empty('No visible connections', 'This entity has no relationships in the selected graph context.');
    wireNodeButtons(inspectorBody, data.graphId);
    for (const button of Array.from(inspectorBody.querySelectorAll<HTMLButtonElement>('[data-relationship]'))) button.addEventListener('click', () => {
      const item = data.connections.find((value: any) => value.edgeId === button.dataset.relationship);
      if (!item) return;
      const name = entity.name ?? entity.id, other = item.neighbor?.name ?? 'unresolved';
      void openRelationship({ id: item.edgeId, kind: item.kind, status: item.status, from: null, to: null },
        item.direction === 'outbound' ? name : other, item.direction === 'outbound' ? other : name, data.graphId);
    });
    return;
  }
  if (inspectorTab === 'code') {
    const code = data.code;
    if (!code?.lines?.length) { inspectorBody.innerHTML = empty('No single code location', 'This entity does not map cleanly to one exact source snippet. Use Explore or Query to find related implementation.'); return; }
    inspectorBody.innerHTML = `<div class="quick-note">${esc(code.file)} · revision ${esc(code.revision)}</div><div class="raw">${code.lines.map((line: any) => `<div class="code-line">${esc(String(line.line).padStart(4, ' '))}  ${esc(line.text)}</div>`).join('')}</div>`;
    if (viewerConfig.accountGraphId && typeof data.graphId === 'string') {
      const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open full file';
      open.onclick = () => document.dispatchEvent(new CustomEvent('di-open-source-file', { detail: { file: code.file, graphId: data.graphId, revision: code.revision } }));
      inspectorBody.prepend(open);
    }
    return;
  }
  if (inspectorTab === 'evidence') {
    inspectorBody.innerHTML = (data.evidence ?? []).length ? data.evidence.map((item: any) => `<div class="evidence-item"><strong>${esc(item.message ?? item.kind ?? 'evidence')}</strong><br><span class="muted">${esc(item.locator ?? item.sourceId ?? '')}</span></div>`).join('') : empty('No attached evidence', 'No first-class evidence records are attached to this entity or its visible relationships.');
    return;
  }
  const change = data.change;
  inspectorBody.innerHTML = change ? `<div class="card"><h3>Default → selected</h3><h2 class="${change.state === 'unchanged' ? 'status-good' : 'status-warn'}">${esc(change.state)}</h2><p>${change.state === 'unchanged' ? 'No semantic topology change is currently recorded for this entity.' : 'This entity participates in the current source comparison.'}</p></div>${change.record ? `<pre class="raw">${esc(JSON.stringify(change.record, null, 2))}</pre>` : ''}` : empty('Change unavailable', 'Change inspection is unavailable for this snapshot context.');
}

async function openInspector(node: string, selectedGraphId?: string, displayName?: string): Promise<void> {
  const sequence = ++inspectionSequence;
  const hasPrevious = Boolean(selectedInspection || inspectorContext.textContent === 'Relationship');
  const update = (message: string) => { if (sequence === inspectionSequence) inspectorProgress.textContent = message ? `Inspecting ${displayName ?? node}: ${message}${hasPrevious ? ' Previous details remain visible.' : ''}` : ''; };
  update('Starting…');
  const graphId = selectedGraphId ?? investigationGraphId();
  try {
    const result = await getJson('/workbench/data', new URLSearchParams({ action: 'inspect', node, ...(graphId ? { graphId } : {}) }), update);
    if (sequence !== inspectionSequence) return;
    selectedInspection = result; inspectorTab = 'summary'; update(''); renderInspector();
  } catch (error) {
    if (sequence !== inspectionSequence) return;
    inspectorProgress.textContent = `Could not inspect selection: ${error instanceof Error ? error.message : String(error)} `;
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry inspection';
    retry.onclick = () => void openInspector(node, selectedGraphId, displayName); inspectorProgress.append(retry);
  }
}

async function openRelationship(edge: ProjectionEdge, from: string, to: string, selectedGraphId?: string): Promise<void> {
  const sequence = ++inspectionSequence;
  const update = (message: string) => { if (sequence === inspectionSequence) inspectorProgress.textContent = message ? `Inspecting ${from} → ${to}: ${message} Previous details remain visible.` : ''; };
  update('Starting…');
  const graphId = selectedGraphId ?? investigationGraphId();
  try {
    const data = await getJson('/workbench/data', new URLSearchParams({ action: 'relationship', edge: edge.id, ...(graphId ? { graphId } : {}) }), update) as any;
    if (sequence !== inspectionSequence) return;
    update(''); inspectorContext.textContent = viewerConfig.accountGraphId ? `Relationship · ${graphContextLabel(data.graphId ?? graphId)}` : 'Relationship'; inspectorTabs.innerHTML = '';
    const record = data.edge ?? edge;
    inspectorBody.innerHTML = `<div class="inspector-title">${esc(from)} → ${esc(to)}</div><div class="inspector-sub">${esc(record.kind)} · ${esc(record.status)}</div>${record.strategy ? `<div class="quick-note">Source: ${esc(record.strategy)}</div>` : ''}<h3>Evidence</h3>${(data.evidence ?? []).map((item: any) => `<div class="evidence-item"><strong>${esc(item.message ?? item.kind ?? 'evidence')}</strong><br><span class="muted">${esc(item.locator ?? item.sourceId ?? '')}</span></div>`).join('')}${(record.evidence ?? []).map((item: string) => `<div class="quick-note">${esc(item)}</div>`).join('') || (!(data.evidence ?? []).length ? '<p>No attached evidence records.</p>' : '')}<details><summary class="muted">Technical record</summary><pre class="raw">${esc(JSON.stringify(record, null, 2))}</pre></details>`;
  } catch (error) {
    if (sequence !== inspectionSequence) return;
    inspectorProgress.textContent = `Could not inspect relationship: ${error instanceof Error ? error.message : String(error)} `;
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry relationship';
    retry.onclick = () => void openRelationship(edge, from, to, selectedGraphId); inspectorProgress.append(retry);
  }
}

function sectionIsCurrent(epoch: number, expected: Section): boolean {
  return sectionEpoch === epoch && section === expected;
}
function comparisonViewIsAlive(epoch: number, expected: 'changes' | 'parity'): boolean {
  return sectionIsCurrent(epoch, expected) || retainedViews.get(expected)?.epoch === epoch;
}

async function renderOverview(epoch: number): Promise<void> {
  setHead();
  content.innerHTML = empty('Building overview', 'Synthesizing current project state from graph, coverage, checkpoint and sources…');
  const data = await getJson('/workbench/data', new URLSearchParams({ action: 'overview' }));
  if (!sectionIsCurrent(epoch, 'overview')) return;
  const counts = data.counts ?? {};
  const overviewFindings = (data.findings ?? []).slice(0, 8);
  content.innerHTML = `<div class="hero-grid"><div class="card"><h3>Quick documentation</h3><h2>${esc(viewerConfig.project)}</h2><p>${esc(data.summary)}</p>${(data.quickNotes ?? []).map((note: string) => `<div class="note"><span class="note-dot"></span><span>${esc(note)}</span></div>`).join('')}</div><div class="card"><h3>Current state</h3><div class="metric-grid">${metric('semantic concepts', counts.semantic ?? 0)}${metric('code entities', counts.structural ?? 0)}${metric('representations', counts.representation ?? 0)}${metric('evidence records', counts.evidence ?? 0)}${metric('candidate relations', counts.relationships?.candidate ?? 0)}${metric('conflicts', counts.conflicts ?? 0)}</div></div></div>${overviewFindings.length ? `<div class="card" style="margin-top:14px"><h3>Evidence findings</h3><div class="list">${overviewFindings.map((item: any) => `<div class="assessment-item"><div><span class="badge status-warn">${esc(item.category)}</span> <span class="muted">${esc(item.ruleId)}</span></div><strong>${esc(item.summary)}</strong><small>${esc((item.affectedIds ?? []).length)} affected graph record(s)</small></div>`).join('')}</div></div>` : ''}<div class="hero-grid" style="margin-top:14px"><div class="card"><h3>Important concepts</h3><div class="list">${(data.highlights ?? []).slice(0, 12).map((item: any) => nodeRow(item)).join('') || '<p>No explicit semantic concepts were discovered. Structural intelligence is still available in Explore.</p>'}</div></div><div class="card"><h3>Repository areas</h3><div class="list">${(data.areas ?? []).map((area: any) => `<div class="row"><span class="row-main"><strong>${esc(area.name)}</strong><small>${esc(area.count)} mapped entities</small></span></div>`).join('')}</div></div></div><div class="card" style="margin-top:14px"><h3>Sources at a glance</h3><div class="grid">${(data.sources ?? []).map((source: any) => `<div class="source-card card"><span class="badge">${esc(source.type)}</span><h2 style="font-size:15px;margin-top:9px">${esc(source.label)}</h2><p>${esc((source.capabilities ?? []).join(' · '))}</p><div class="source-status status-good">${source.configured ? 'configured' : 'not configured'} · ${esc(source.access ?? 'read-only')}</div></div>`).join('')}</div></div>`;
  wireNodeButtons();
}

function exploreActions(): string {
  return `<div class="segmented" id="explore-modes">${(['summary', 'list', 'table', 'graph', 'raw'] as ExploreMode[]).map(mode => `<button data-mode="${mode}" class="${exploreMode === mode ? 'active' : ''}">${mode[0]!.toUpperCase()}${mode.slice(1)}</button>`).join('')}</div>`;
}

async function loadExplore(epoch: number, query = exploreQuery): Promise<void> {
  exploreQuery = query;
  setHead(exploreActions());
  for (const button of Array.from(sectionHead.querySelectorAll<HTMLButtonElement>('[data-mode]'))) button.addEventListener('click', () => { exploreMode = button.dataset.mode as ExploreMode; if (exploreMode !== 'graph' && !lastExplore?.nodes) void fetchExplore(epoch); else void renderExploreResult(epoch); });
  content.innerHTML = `<form id="explore-search" class="query-box" style="grid-template-columns:minmax(0,1fr) auto auto"><input id="explore-input" aria-label="Search the graph" placeholder="Search the graph" value="${esc(exploreQuery)}"><button class="primary" type="submit">Search</button><button type="button" id="explore-audit">Audit</button></form><div id="explore-progress" role="status" aria-live="polite"></div><div id="graph-progress" role="status" aria-live="polite"></div><div class="investigation-layout"><div id="explore-result">${empty('Loading intelligence', 'Searching the selected graph context…')}</div><aside id="investigation-query" aria-label="Questions and answers"></aside></div>`;
  const form = viewerElement('explore-search') as HTMLFormElement;
  form.addEventListener('submit', event => { event.preventDefault(); exploreQuery = (viewerElement('explore-input') as HTMLInputElement).value.trim(); ++graphIntentSequence; graphHistory.length = 0; selectedGraphNodes.clear(); selectedGraphEdges.clear(); graphSelected = ''; graphDirectionFilter = ''; investigationVisible = false; if (exploreMode === 'graph') { ++exploreSequence; explorePending = null; lastExplore = {}; void renderExploreResult(epoch); } else void fetchExplore(epoch); });
  const showAudit = async () => {
    try {
      const result = await getJson('/workbench/data', new URLSearchParams({ action: 'audit', offset: String(auditOffset), ...(investigationGraphId() ? { graphId: investigationGraphId()! } : {}) }));
      const panel = viewerElement('query-result');
      if (panel) {
        panel.innerHTML = `<div class="card"><h3>Repository audit</h3><p>${esc(result.findingSummary?.total ?? 0)} findings · ${(result.investigationTargets ?? []).length} investigation targets shown</p><div class="list">${(result.investigationTargets ?? []).map((item: any, index: number) => `<div class="row"><span class="row-main">${esc(item.summary ?? item.title ?? item.kind ?? '')}</span>${item.investigation?.nodes?.length ? `<button type="button" data-audit-target="${index}">Show on graph</button>` : ''}</div>`).join('')}</div>${result.interactionReachability?.page?.nextOffset != null ? '<button type="button" id="audit-next">More unconnected callables</button>' : ''}</div>`;
        panel.querySelectorAll<HTMLButtonElement>('[data-audit-target]').forEach(button => button.addEventListener('click', () => followInvestigation(result.investigationTargets[Number(button.dataset.auditTarget)].investigation)));
        panel.querySelector<HTMLButtonElement>('#audit-next')?.addEventListener('click', () => { auditOffset = result.interactionReachability.page.nextOffset; void showAudit(); });
      }
      if (result.investigation) followInvestigation(result.investigation);
    } catch (error) { const panel = viewerElement('query-result'); if (panel) panel.textContent = String(error); }
  };
  viewerElement('explore-audit')?.addEventListener('click', () => { auditOffset = 0; void showAudit(); });
  const queryHost = (viewerElement('question-dock') ?? viewerElement('investigation-query')) as HTMLElement;
  if (exploreMode === 'graph') { lastExplore = {}; await Promise.all([renderExploreResult(epoch), renderQuery(epoch, '', queryHost)]); }
  else await Promise.all([fetchExplore(epoch), renderQuery(epoch, '', queryHost)]);
}

async function fetchExplore(epoch: number): Promise<void> {
  const query = exploreQuery;
  if (explorePending?.query === query) return explorePending.promise;
  const sequence = ++exploreSequence;
  const status = viewerElement('explore-progress');
  const current = () => sequence === exploreSequence && sectionIsCurrent(epoch, 'explore');
  const update = (message: string) => { if (current() && status?.isConnected) status.textContent = message ? `${query ? `Searching for “${query}”` : 'Loading graph list'}: ${message}` : ''; };
  update('Starting…');
  const promise = (async () => {
    try {
      const result = await getJson('/workbench/data', new URLSearchParams({ action: 'explore', ...(query ? { query } : {}) }), update);
      if (!current()) return;
      lastExplore = result;
      update('');
      await renderExploreResult(epoch);
    } catch (error) {
      if (!current() || !status?.isConnected) return;
      status.textContent = `Search unavailable: ${error instanceof Error ? error.message : String(error)} `;
      const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry search';
      retry.onclick = () => { explorePending = null; void fetchExplore(epoch); }; status.append(retry);
    } finally {
      if (sequence === exploreSequence) explorePending = null;
    }
  })();
  explorePending = { query, promise };
  return promise;
}

async function renderExploreResult(epoch: number): Promise<void> {
  if (!sectionIsCurrent(epoch, 'explore')) return;
  const root = viewerElement('explore-result') as HTMLElement;
  for (const button of Array.from(sectionHead.querySelectorAll<HTMLButtonElement>('[data-mode]'))) button.classList.toggle('active', button.dataset.mode === exploreMode);
  if (!lastExplore) return;
  if (exploreMode !== 'graph') { stopGraphLayout(); graphResizeObserver?.disconnect(); graphResizeObserver = null; renderer?.kill(); renderer = null; }
  const nodes = lastExplore.nodes ?? [];
  if (exploreMode === 'summary') {
    root.innerHTML = `<div class="card"><h3>Search summary</h3><h2>${esc(lastExplore.summary)}</h2><p>${(lastExplore.topKinds ?? []).map((item: any) => `${esc(item.kind)} (${esc(item.count)})`).join(' · ') || 'No entity kinds to summarize.'}</p></div><div class="card" style="margin-top:12px"><h3>Top results</h3><div class="list">${nodes.slice(0, 30).map(nodeRow).join('') || empty('No results', 'Try a broader term or use Query for a question-shaped request.')}</div></div>`;
    wireNodeButtons(root); return;
  }
  if (exploreMode === 'list') { root.innerHTML = `<div class="list">${nodes.map(nodeRow).join('') || empty('No results', 'Nothing matched this search.')}</div>`; wireNodeButtons(root); return; }
  if (exploreMode === 'table') {
    root.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>Name</th><th>Kind</th><th>Layer</th><th>Source</th></tr></thead><tbody>${nodes.map((node: any) => `<tr class="row-button" data-node="${esc(node.id)}"><td>${esc(node.name ?? node.id)}</td><td>${esc(node.kind)}</td><td>${esc(node.layer ?? 'structural')}</td><td>${esc(node.locator ?? '')}</td></tr>`).join('')}</tbody></table></div>`; wireNodeButtons(root); return;
  }
  if (exploreMode === 'raw') { root.innerHTML = `<pre class="raw">${esc(JSON.stringify(lastExplore, null, 2))}</pre>`; return; }
  const saved = suspendedGraph;
  suspendedGraph = null;
  if (saved && saved.intent === graphIntentSequence && saved.investigation === (investigationVisible ? activeInvestigation : false)) {
    await renderGraph(root, epoch, saved.camera, { projection: saved.projection, positions: saved.positions, bounds: saved.bounds, ...(graphSelected ? { focus: graphSelected } : {}) });
  } else await renderGraph(root, epoch);
}

function hash(value: string): number { let output = 2166136261; for (let i = 0; i < value.length; i += 1) output = Math.imul(output ^ value.charCodeAt(i), 16777619); return output >>> 0; }
function graphColor(node: ProjectionNode): string { return node.layer === 'semantic' ? '#67d3f5' : node.layer === 'representation' ? '#ffc857' : '#aa91ff'; }
function graphPoint(node: ProjectionNode, index: number, total: number): { x: number; y: number } {
  const h = hash(`${node.kind}:${node.id}`);
  const angle = ((h % 100000) / 100000) * Math.PI * 2;
  const radius = 12 + Math.sqrt((index + 1) / Math.max(total, 1)) * Math.max(25, Math.sqrt(total) * 4);
  return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
}

async function renderGraph(root: HTMLElement, epoch: number, restoreCamera?: GraphContext['camera'], supplied?: { projection: Projection; positions?: GraphPositions; bounds?: GraphContext['bounds']; focus?: string; settle?: boolean; notice?: string }): Promise<void> {
  const sequence = ++graphRenderSequence;
  if (!supplied) expansionLimits.clear();
  const selected = investigationVisible && activeInvestigation;
  const displayedContext: GraphContext = { subject: supplied ? supplied.projection.selected ?? '' : graphSelected, query: exploreQuery, investigation: Boolean(selected), direction: graphDirectionFilter, lens: graphLens, kind: graphKindFilter, relationship: graphRelationshipFilter, status: graphStatusFilter, limit: graphLimit, depth: graphDepth };
  const progress = viewerElement('graph-progress');
  const current = () => sectionIsCurrent(epoch, 'explore') && sequence === graphRenderSequence && exploreMode === 'graph';
  const graphRequest = graphSelected ? 'Loading selected subject' : exploreQuery ? `Searching graph for “${exploreQuery}”` : 'Loading graph';
  const update = (message: string) => { if (current() && progress?.isConnected) progress.textContent = message ? `${graphRequest}: ${message}` : ''; };
  update('Starting…');
  let allProjection: Projection;
  try {
    allProjection = supplied?.projection ?? (selected ? { ...selected.graph, nodes: selected.nodes, edges: selected.edges, evidence: selected.evidence, coverage: selected.coverage } as Projection
      : await getJson('/graph/data', new URLSearchParams({ view: graphLens, ...(graphSelected ? { node: graphSelected } : exploreQuery ? { query: exploreQuery } : {}), limit: String(graphLimit), depth: String(graphDepth) }), update) as Projection);
  } catch (error) {
    if (!current() || !progress?.isConnected) return;
    progress.textContent = `Graph unavailable: ${error instanceof Error ? error.message : String(error)}${renderer ? ' Previous graph remains visible.' : ''} `;
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry graph';
    retry.onclick = () => void renderGraph(root, epoch); progress.append(retry);
    return;
  }
  if (!current()) return;
  visibleGraphProjection = allProjection;
  if (supplied?.focus) graphSelected = supplied.focus;
  update('');
  stopGraphLayout();
  graphResizeObserver?.disconnect(); graphResizeObserver = null;
  renderer?.kill(); renderer = null;
  root.innerHTML = `<div class="graph-toolbar"><div class="segmented" aria-label="Graph view">${(['architecture', 'parity', 'code'] as GraphLens[]).map(lens => `<button type="button" data-lens="${lens}" aria-pressed="${graphLens === lens}" class="${graphLens === lens ? 'active' : ''}">${lens}</button>`).join('')}</div><details class="graph-filters"><summary>Filters${graphKindFilter || graphStatusFilter || graphRelationshipFilter || graphDirectionFilter || graphLimit !== 700 || graphDepth !== 2 ? ' • active' : ''}</summary><div class="graph-filter-menu"><button class="graph-menu-close" type="button" aria-label="Close graph filters">Close</button><p id="graph-filter-error" role="status" aria-live="polite"></p><label>Subject kind<select id="graph-kind" aria-label="Subject kind"><option value="">All visible kinds</option></select></label><label>Relationship kind<select id="graph-edge-kind" aria-label="Relationship kind"><option value="">All visible relationships</option></select></label><label>Relationship status<select id="graph-edge-status" aria-label="Relationship status"><option value="">All statuses</option><option value="resolved">Resolved</option><option value="candidate">Candidate</option><option value="unresolved">Unresolved</option></select></label><label>Direction from selected subject<select id="graph-direction" aria-label="Direction from selected subject"><option value="">Both directions</option><option value="outbound">Outgoing</option><option value="inbound">Incoming</option></select></label><label>Maximum nodes<input id="graph-limit" aria-label="Graph node limit" type="number" min="1" value="${graphLimit}"></label><label>Traversal depth<input id="graph-depth" aria-label="Graph traversal depth" type="number" min="1" value="${graphDepth}"></label><button id="graph-apply" type="button">Apply</button><button id="graph-clear-filters" type="button">Clear filters</button></div></details><details class="graph-browse" hidden><summary>Browse subjects</summary><div class="graph-browse-menu"><button class="graph-menu-close" type="button" aria-label="Close subject browser">Close</button><label>Find in displayed graph<input type="search" id="graph-browse-search" placeholder="Name, kind, or source path"></label><p id="graph-browse-count" role="status"></p><div id="graph-browse-list" class="graph-browse-list"></div><button id="graph-browse-more" class="graph-browse-more" type="button" hidden>Show more</button></div></details><button id="graph-back" type="button" ${graphHistory.length ? '' : 'disabled'}>Back</button><button id="graph-zoom-in" type="button" aria-label="Zoom in">+</button><button id="graph-zoom-out" type="button" aria-label="Zoom out">−</button><button id="graph-reset" type="button">Fit graph</button>${activeInvestigation ? `<button id="graph-follow" type="button">${investigationVisible ? 'Show graph context' : 'Show investigation'}</button>` : ''}</div><div class="graph-filter-summary" id="graph-filter-summary"></div><div class="graph-selection"><span id="graph-selected-label" data-selection-name role="status" aria-live="polite" hidden></span><button id="graph-expand" type="button" hidden>Expand neighbors</button><button id="graph-neighborhood" type="button" hidden>Focus neighborhood</button><button id="graph-clear-selection" type="button" hidden>Clear selection</button><button id="graph-scope" type="button" disabled hidden>Use for question</button><button id="graph-compare-selection" type="button" hidden>Use for comparison</button><button id="graph-inspect" type="button" hidden>Open Inspector</button></div><div class="graph-shell"><div id="graph" class="graph" role="img" aria-label="Development Intelligence graph. Use the list view for keyboard navigation."></div><div id="graph-status" class="graph-status" role="status">Loading graph…</div></div><div id="graph-information"></div><div id="graph-choices"></div>`;
  const renderFilteredProjection = () => {
    if (!renderer) { void renderGraph(root, epoch); return; }
    const positions: GraphPositions = { ...supplied?.positions };
    renderer.getGraph().forEachNode((id, attributes) => { positions[id] = { x: attributes.x, y: attributes.y }; });
    const camera = renderer.getCamera().getState();
    const bounds = renderer.getCustomBBox() ?? renderer.getBBox();
    void renderGraph(root, epoch, camera, { projection: allProjection, positions, bounds, ...(graphSelected ? { focus: graphSelected } : {}), ...(supplied?.notice ? { notice: supplied.notice } : {}) });
  };
  for (const button of Array.from(root.querySelectorAll<HTMLButtonElement>('[data-lens]'))) button.addEventListener('click', () => { ++graphIntentSequence; graphLens = button.dataset.lens as GraphLens; void renderGraph(root, epoch); });
  root.querySelector<HTMLButtonElement>('#graph-apply')?.addEventListener('click', () => {
    const size = Number(root.querySelector<HTMLInputElement>('#graph-limit')?.value);
    const depth = Number(root.querySelector<HTMLInputElement>('#graph-depth')?.value);
    const error = root.querySelector<HTMLElement>('#graph-filter-error');
    if (!Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(depth) || depth < 1) {
      if (error) error.textContent = 'Enter positive whole numbers for nodes and depth.';
      return;
    }
    const direction = root.querySelector<HTMLSelectElement>('#graph-direction')?.value ?? '';
    if (direction && !graphSelected) { if (error) error.textContent = 'Select a subject before choosing a direction.'; return; }
    if (error) error.textContent = '';
    const requestChanged = size !== graphLimit || depth !== graphDepth;
    ++graphIntentSequence;
    graphKindFilter = root.querySelector<HTMLSelectElement>('#graph-kind')?.value ?? '';
    graphStatusFilter = root.querySelector<HTMLSelectElement>('#graph-edge-status')?.value ?? '';
    graphRelationshipFilter = root.querySelector<HTMLSelectElement>('#graph-edge-kind')?.value ?? '';
    graphDirectionFilter = direction;
    graphLimit = size; graphDepth = depth;
    savePositiveSetting('graphNodes', size); savePositiveSetting('graphDepth', depth);
    if (requestChanged) void renderGraph(root, epoch); else renderFilteredProjection();
  });
  root.querySelector<HTMLButtonElement>('#graph-clear-filters')?.addEventListener('click', () => {
    const requestChanged = graphLimit !== 700 || graphDepth !== 2;
    ++graphIntentSequence;
    graphKindFilter = ''; graphStatusFilter = ''; graphRelationshipFilter = ''; graphDirectionFilter = ''; graphLimit = 700; graphDepth = 2;
    savePositiveSetting('graphNodes', graphLimit); savePositiveSetting('graphDepth', graphDepth);
    if (requestChanged) void renderGraph(root, epoch); else renderFilteredProjection();
  });
  root.querySelector<HTMLButtonElement>('#graph-follow')?.addEventListener('click', () => { ++graphIntentSequence; graphHistory.length = 0; investigationVisible = !investigationVisible; graphSelected = ''; graphDirectionFilter = ''; selectedGraphNodes.clear(); selectedGraphEdges.clear(); void renderGraph(root, epoch); });
  root.querySelector<HTMLButtonElement>('#graph-back')?.addEventListener('click', () => {
    const previous = graphHistory.pop(); if (!previous) return;
    expansionLimits.clear();
    ++graphIntentSequence; graphSelected = previous.subject; exploreQuery = previous.query; investigationVisible = previous.investigation; graphDirectionFilter = previous.direction;
    graphLens = previous.lens; graphKindFilter = previous.kind; graphRelationshipFilter = previous.relationship; graphStatusFilter = previous.status; graphLimit = previous.limit; graphDepth = previous.depth;
    selectedGraphNodes = new Set(previous.selectedNodes ?? []); selectedGraphEdges = new Set(previous.selectedEdges ?? []);
    const input = viewerElement('explore-input') as HTMLInputElement | null; if (input) input.value = exploreQuery;
    void renderGraph(root, epoch, previous.camera, previous.projection ? { projection: previous.projection, ...(previous.positions ? { positions: previous.positions } : {}), ...(previous.bounds ? { bounds: previous.bounds } : {}), ...(previous.focus ? { focus: previous.focus } : {}) } : undefined);
  });
  for (const details of Array.from(root.querySelectorAll<HTMLDetailsElement>('.graph-filters, .graph-browse'))) {
    const close = () => { details.open = false; details.querySelector<HTMLElement>('summary')?.focus(); };
    details.querySelector<HTMLButtonElement>('.graph-menu-close')?.addEventListener('click', close);
    details.addEventListener('keydown', event => { if (event.key === 'Escape' && details.open) { event.preventDefault(); event.stopPropagation(); close(); } });
  }
  const kindSelect = root.querySelector<HTMLSelectElement>('#graph-kind')!;
  for (const kind of [...new Set(allProjection.nodes.map(node => node.kind))].sort()) kindSelect.add(new Option(kind, kind));
  if (graphKindFilter && !Array.from(kindSelect.options).some(option => option.value === graphKindFilter)) kindSelect.add(new Option(`${graphKindFilter} (not in this view)`, graphKindFilter));
  kindSelect.value = graphKindFilter;
  const edgeKind = root.querySelector<HTMLSelectElement>('#graph-edge-kind')!;
  for (const kind of [...new Set(allProjection.edges.map(edge => edge.kind))].sort()) edgeKind.add(new Option(kind, kind));
  if (graphRelationshipFilter && !Array.from(edgeKind.options).some(option => option.value === graphRelationshipFilter)) edgeKind.add(new Option(`${graphRelationshipFilter} (not in this view)`, graphRelationshipFilter));
  edgeKind.value = graphRelationshipFilter;
  root.querySelector<HTMLSelectElement>('#graph-edge-status')!.value = graphStatusFilter;
  const filterSummary = root.querySelector<HTMLElement>('#graph-filter-summary')!;
  const activeFilters = [graphKindFilter && `subjects: ${graphKindFilter}`, graphRelationshipFilter && `relationships: ${graphRelationshipFilter}`, graphStatusFilter && `status: ${graphStatusFilter}`, graphDirectionFilter && `direction: ${graphDirectionFilter}`, graphLimit !== 700 && `limit: ${graphLimit}`, graphDepth !== 2 && `depth: ${graphDepth}`].filter(Boolean);
  filterSummary.textContent = activeFilters.length ? `Active filters: ${activeFilters.join(' · ')}` : '';
  root.querySelector<HTMLSelectElement>('#graph-direction')!.value = graphDirectionFilter;
  const visibleNodes = allProjection.nodes.filter(node => !graphKindFilter || node.kind === graphKindFilter || (!!graphDirectionFilter && node.id === graphSelected));
  const visibleIds = new Set(visibleNodes.map(node => node.id));
  const projection: Projection = { ...allProjection, nodes: visibleNodes, edges: allProjection.edges.filter(edge => (!graphStatusFilter || edge.status === graphStatusFilter) && (!graphRelationshipFilter || edge.kind === graphRelationshipFilter) && (!graphDirectionFilter || (graphDirectionFilter === 'outbound' ? edge.from === graphSelected : edge.to === graphSelected)) && !!edge.from && !!edge.to && visibleIds.has(edge.from) && visibleIds.has(edge.to)) };
  if (!selected && !allProjection.nodes.length && !projection.ambiguous && graphLens === 'architecture') {
    graphLens = 'code';
    await renderGraph(root, epoch);
    return;
  }
  const container = viewerElement('graph') as HTMLElement;
  const graphStatus = viewerElement('graph-status') as HTMLElement;
  const information = root.querySelector<HTMLElement>('#graph-information');
  if (information) {
    const coverage = projection.coverage;
    const source = projection.revision ?? (projection.sourceState ? `working files · HEAD ${projection.sourceState.headRevision}` : 'unknown');
    information.innerHTML = `<details><summary>Graph source and coverage</summary><p>Source: ${esc(source)}<br>Analyzer: ${esc(projection.analyzerVersion ?? 'unknown')}<br>Graph: ${esc(projection.graphId ?? 'unknown')}</p>${coverage ? `<p>Files: ${esc(coverage.analyzedFiles)} analyzed of ${esc(coverage.eligibleFiles)} eligible · ${esc(coverage.partialFiles)} partial · ${esc(coverage.failedFiles)} failed · ${esc(coverage.unsupportedFiles)} unsupported</p>${(coverage.producerCoverage ?? []).map((item: any) => `<p>${esc(item.producer)}: ${esc(item.state)}${item.reason ? ` — ${esc(item.reason)}` : ''}</p>`).join('')}` : '<p>Coverage is unavailable.</p>'}</details>`;
  }
  if (projection.ambiguous) {
    container.innerHTML = empty('Choose a subject', 'Several graph subjects match. Select one below to see its neighborhood.');
    graphStatus.textContent = `${projection.candidates?.length ?? 0} candidates${projection.candidatesTruncated ? ' shown · increase Nodes to see more' : ''}`;
    const choices = viewerElement('graph-choices')!;
    choices.innerHTML = `<div class="card"><h3>Matching subjects</h3><div class="list">${(projection.candidates ?? []).map(node => `<button class="row row-button" data-graph-choice="${esc(node.id)}"><span class="badge">${esc(node.kind)}</span><span class="row-main"><strong>${esc(node.name ?? node.id)}</strong><small>${esc(node.locator)}</small></span><span>→</span></button>`).join('')}</div></div>`;
    for (const button of Array.from(choices.querySelectorAll<HTMLButtonElement>('[data-graph-choice]'))) button.addEventListener('click', () => { ++graphIntentSequence; graphSelected = button.dataset.graphChoice!; void renderGraph(root, epoch); });
    return;
  }
  if (!projection.nodes.length) { container.innerHTML = empty('No graph subjects visible', graphKindFilter ? 'Clear the subject filter or choose another kind.' : selected ? 'This result has no graph records to display. Its findings or missing expectations remain in the result.' : 'Try another search or choose a different view.'); graphStatus.textContent = `0 shown · ${allProjection.nodes.length} in this view`; return; }
  if (graphSelected && projection.nodes.some(node => node.id === graphSelected)) {
    selectedGraphNodes.add(graphSelected);
    const button = root.querySelector<HTMLButtonElement>('#graph-scope');
    if (button) { button.disabled = false; button.hidden = false; }
    const compare = root.querySelector<HTMLElement>('#graph-compare-selection'); if (compare) compare.hidden = false;
    const label = root.querySelector<HTMLElement>('#graph-selected-label');
    if (label) { label.textContent = `Selected: ${projection.nodes.find(node => node.id === graphSelected)?.name ?? graphSelected}`; label.hidden = false; }
    const neighborhood = root.querySelector<HTMLButtonElement>('#graph-neighborhood')!;
    neighborhood.hidden = false; neighborhood.disabled = displayedContext.subject === graphSelected && !displayedContext.investigation;
    root.querySelector<HTMLButtonElement>('#graph-expand')!.hidden = false;
    const inspect = root.querySelector<HTMLButtonElement>('#graph-inspect')!;
    inspect.hidden = false; inspect.onclick = () => { if (viewerConfig.graphDocument) parent.postMessage({ type: 'di-show-shared-pane', kind: 'inspector' }, location.origin); else document.dispatchEvent(new Event('di-show-inspector')); };
    root.querySelector<HTMLButtonElement>('#graph-clear-selection')!.hidden = false;
  }
  const graph = new MultiGraph({ allowSelfLoops: false });
  const densityScale = Math.max(.3, Math.min(1, Math.sqrt(100 / projection.nodes.length)));
  projection.nodes.forEach((node, index) => {
    const known = supplied?.positions?.[node.id];
    const seed = graphPoint(node, index, projection.nodes.length);
    const anchor = supplied?.positions?.[graphSelected];
    const point = known ?? (anchor ? { x: anchor.x + seed.x * .3, y: anchor.y + seed.y * .3 } : seed);
    graph.addNode(node.id, { label: node.name ?? node.id, x: point.x, y: point.y, size: (node.layer === 'semantic' ? 8 : node.kind === 'file' ? 6 : 4) * densityScale, color: selected?.focusNodeIds?.includes(node.id) ? '#f6c95f' : graphColor(node), node });
  });
  for (const edge of projection.edges) {
    if (!edge.from || !edge.to || !graph.hasNode(edge.from) || !graph.hasNode(edge.to) || edge.from === edge.to) continue;
    try { graph.addEdgeWithKey(edge.id, edge.from, edge.to, { size: (edge.status === 'resolved' ? 1.2 : .75) * Math.max(.5, densityScale), color: edge.status === 'resolved' ? '#53667e' : edge.status === 'candidate' ? '#b9823c' : '#b94f56', edge }); } catch { /* graph truth stays inspectable in list/raw modes */ }
  }
  let hoveredNode = '';
  let focusVersion = -1, focusHover = '';
  let focusCache = new Set<string>(), neighborCache = new Set<string>();
  const focusedNodes = () => {
    if (focusVersion !== graphIntentSequence || focusHover !== hoveredNode) {
      focusVersion = graphIntentSequence; focusHover = hoveredNode;
      focusCache = hoveredNode ? new Set([hoveredNode]) : new Set([...selectedGraphNodes].filter(id => graph.hasNode(id)));
      neighborCache = new Set(focusCache);
      for (const id of focusCache) for (const neighbor of graph.neighbors(id)) neighborCache.add(neighbor);
    }
    return focusCache;
  };
  const showGraphUnavailable = () => {
    if (!current()) return;
    stopGraphLayout(); graphResizeObserver?.disconnect(); graphResizeObserver = null;
    const previous = renderer; renderer = null;
    try { previous?.kill(); } catch { /* A lost graphics context may already be unusable. */ }
    container.removeAttribute('role'); container.removeAttribute('aria-label');
    container.style.overflow = 'auto'; container.style.padding = '16px';
    container.innerHTML = `<div class="card"><h3>Graph display unavailable</h3><p>The browser could not display the graph. You can inspect the subjects below, use File Tree, or retry the graph.</p><button type="button" id="retry-graph-display">Retry graph display</button><h3>Visible subjects</h3><div class="list">${projection.nodes.map(nodeRow).join('')}</div></div>`;
    graphStatus.textContent = `${projection.nodes.length} subjects available in the list`;
    for (const id of ['graph-zoom-in', 'graph-zoom-out', 'graph-reset']) { const button = root.querySelector<HTMLButtonElement>('#' + id); if (button) button.disabled = true; }
    wireNodeButtons(container, projection.graphId);
    container.querySelector<HTMLButtonElement>('#retry-graph-display')?.addEventListener('click', () => {
      void renderGraph(root, epoch, restoreCamera, { ...supplied, projection: allProjection });
    });
  };
  try {
    renderer = new Sigma(graph, container, { allowInvalidContainer: true, enableEdgeEvents: true, renderEdgeLabels: projection.nodes.length < 120, labelColor: { color: '#dcecff' }, edgeLabelColor: { color: '#aabed3' }, labelDensity: projection.nodes.length > 150 ? .2 : .65, labelGridCellSize: 100, labelRenderedSizeThreshold: projection.nodes.length > 150 ? 5 : 3, zIndex: true,
    nodeReducer: (id, data) => {
      const focus = focusedNodes();
      if (!focus.size) return { ...data, color: selected?.focusNodeIds?.includes(id) ? '#f6c95f' : data.color };
      const relevant = neighborCache.has(id);
      return { ...data, color: focus.has(id) ? '#f6c95f' : relevant ? data.color : '#34414f', size: focus.has(id) ? Math.max(6, data.size) : data.size, zIndex: focus.has(id) ? 2 : 0 };
    },
    edgeReducer: (id, data) => {
      const focus = focusedNodes();
      const explicit = selectedGraphEdges.has(id);
      if (!focus.size && !explicit) return data;
      const related = focus.has(graph.source(id)) || focus.has(graph.target(id));
      const edge = data.edge as ProjectionEdge;
      return { ...data, color: explicit ? '#f6c95f' : related ? (edge.status === 'resolved' ? '#a7ddf1' : edge.status === 'candidate' ? '#ffbd63' : '#ff858b') : '#293441', size: explicit || related ? 2.2 : .55, zIndex: explicit || related ? 1 : 0 };
    },
    defaultDrawNodeHover: (ctx, data) => {
      const label = String(data.label ?? ''); ctx.save(); ctx.font = '600 12px sans-serif';
      const x = data.x + data.size + 5, y = data.y - 12, width = ctx.measureText(label).width + 14;
      ctx.fillStyle = '#132a3c'; ctx.beginPath(); ctx.roundRect(x, y, width, 24, 5); ctx.fill();
      ctx.fillStyle = '#f2fbff'; ctx.textBaseline = 'middle'; ctx.fillText(label, x + 7, data.y); ctx.restore();
    },
    });
  } catch (error) {
    console.warn('Graph display could not be initialized:', error);
    showGraphUnavailable();
    return;
  }
  const activeRenderer = renderer;
  for (const canvas of Array.from(container.querySelectorAll('canvas'))) canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    if (renderer === activeRenderer) showGraphUnavailable();
  }, { once: true });
  if (supplied?.bounds) renderer.setCustomBBox(supplied.bounds);
  if (restoreCamera) renderer.getCamera().setState(restoreCamera);
  renderer.on('enterNode', ({ node }) => { hoveredNode = node; renderer?.refresh(); });
  renderer.on('leaveNode', () => { hoveredNode = ''; renderer?.refresh(); });
  const selectGraphNode = (node: string, extend = false): boolean => {
    ++graphIntentSequence; preserveGraphSelection();
    const directionChangedSubject = Boolean(graphDirectionFilter && graphSelected !== node);
    graphSelected = node;
    if (extend) { if (selectedGraphNodes.has(node)) selectedGraphNodes.delete(node); else selectedGraphNodes.add(node); }
    else { selectedGraphNodes.clear(); selectedGraphNodes.add(node); }
    renderer?.refresh();
    const button = root.querySelector<HTMLButtonElement>('#graph-scope');
    if (button) { button.disabled = false; button.hidden = false; }
    const compare = root.querySelector<HTMLElement>('#graph-compare-selection'); if (compare) compare.hidden = false;
    const label = root.querySelector<HTMLElement>('#graph-selected-label');
    if (label) { label.textContent = `Selected: ${graph.getNodeAttribute(node, 'label')}${selectedGraphNodes.size > 1 ? ` · ${selectedGraphNodes.size} selected` : ''}`; label.hidden = false; }
    const neighborhood = root.querySelector<HTMLButtonElement>('#graph-neighborhood')!;
    neighborhood.hidden = false; neighborhood.disabled = displayedContext.subject === graphSelected && !displayedContext.investigation;
    root.querySelector<HTMLButtonElement>('#graph-expand')!.hidden = false;
    const inspect = root.querySelector<HTMLButtonElement>('#graph-inspect')!;
    inspect.hidden = false; inspect.onclick = () => { if (viewerConfig.graphDocument) parent.postMessage({ type: 'di-show-shared-pane', kind: 'inspector' }, location.origin); else document.dispatchEvent(new Event('di-show-inspector')); };
    root.querySelector<HTMLButtonElement>('#graph-clear-selection')!.hidden = false;
    void openInspector(node, undefined, String(graph.getNodeAttribute(node, 'label')));
    if (directionChangedSubject) void renderGraph(root, epoch);
    return directionChangedSubject;
  };
  renderer.on('clickNode', event => { selectGraphNode(event.node, event.event.original.shiftKey); });
  let browseFocused = '';
  const centerSubject = (id: string) => {
    if (!renderer || !graph.hasNode(id)) return;
    const node = renderer.getNodeDisplayData(id); if (!node) return;
    const target = { x: node.x, y: node.y, ratio: Math.min(renderer.getCamera().getState().ratio, .32) };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) renderer.getCamera().setState(target);
    else void renderer.getCamera().animate(target, { duration: 180 });
  };
  const browser = root.querySelector<HTMLDetailsElement>('.graph-browse')!; browser.hidden = false;
  const search = root.querySelector<HTMLInputElement>('#graph-browse-search')!;
  const list = root.querySelector<HTMLElement>('#graph-browse-list')!;
  const count = root.querySelector<HTMLElement>('#graph-browse-count')!;
  const more = root.querySelector<HTMLButtonElement>('#graph-browse-more')!;
  let browseLimit = 30;
  const subjects = projection.nodes.filter(node => graph.hasNode(node.id)).sort((a, b) => graph.degree(b.id) - graph.degree(a.id) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  const drawSubjects = () => {
    const terms = search.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const matches = subjects.filter(node => { const text = `${node.name ?? ''} ${node.kind} ${node.locator ?? ''} ${node.id}`.toLocaleLowerCase(); return terms.every(term => text.includes(term)); });
    count.textContent = `Showing ${Math.min(browseLimit, matches.length)} of ${matches.length} matching subjects in this displayed graph${projection.truncated ? ' · projection is bounded' : ''}. Ordered by visible connections.`;
    list.replaceChildren();
    for (const node of matches.slice(0, browseLimit)) {
      const button = document.createElement('button'); button.type = 'button';
      const name = document.createElement('strong'); name.textContent = node.name ?? node.id;
      const detail = document.createElement('small'); detail.textContent = `${node.kind} · ${graph.degree(node.id)} visible connections${node.locator ? ` · ${node.locator}` : ''}`;
      button.append(name, detail); button.onclick = () => {
        browseFocused = node.id; const reloading = selectGraphNode(node.id);
        if (!reloading) centerSubject(node.id);
        browser.open = false; browser.querySelector<HTMLElement>('summary')?.focus();
      }; list.append(button);
    }
    more.hidden = matches.length <= browseLimit;
  };
  search.addEventListener('input', () => { browseLimit = 30; drawSubjects(); });
  more.onclick = () => { browseLimit += 30; drawSubjects(); if (more.hidden) search.focus(); };
  browser.addEventListener('toggle', () => { if (browser.open) { drawSubjects(); search.focus(); } });
  browser.addEventListener('keydown', event => { if (event.key === 'Escape' && browser.open) { event.preventDefault(); browser.open = false; browser.querySelector<HTMLElement>('summary')?.focus(); } });
  renderer.on('clickEdge', event => {
    ++graphIntentSequence; preserveGraphSelection();
    if (event.event.original.shiftKey) { if (selectedGraphEdges.has(event.edge)) selectedGraphEdges.delete(event.edge); else selectedGraphEdges.add(event.edge); }
    else { selectedGraphEdges.clear(); selectedGraphEdges.add(event.edge); }
    renderer?.refresh();
    const edge = graph.getEdgeAttribute(event.edge, 'edge') as ProjectionEdge;
    const from = graph.getNodeAttribute(graph.source(event.edge), 'label') as string;
    const to = graph.getNodeAttribute(graph.target(event.edge), 'label') as string;
    void openRelationship(edge, from, to);
  });
  root.querySelector<HTMLButtonElement>('#graph-expand')?.addEventListener('click', async () => {
    if (!graphSelected || !graph.hasNode(graphSelected) || !renderer) return;
    const subject = graphSelected;
    const key = `${allProjection.graphId ?? ''}\u0000${subject}`;
    const previous = expansionLimits.get(key);
    if (previous?.complete) { update('The requested one-hop resolved neighborhood is already loaded; other relationship statuses may still be incomplete.'); return; }
    const limit = Math.min(graphLimit, previous ? previous.limit * 2 : 80);
    if (previous && limit <= previous.limit) { update(`The request limit of ${limit} nodes has been reached. Increase Maximum nodes in Filters to request more.`); return; }
    const activeRenderer = renderer;
    const intent = ++graphIntentSequence;
    const isCurrentExpansion = () => current() && renderer === activeRenderer && graphIntentSequence === intent && graphSelected === subject;
    const report = (message: string) => { if (isCurrentExpansion()) update(message); };
    report('Loading one-hop neighbors…');
    const expand = root.querySelector<HTMLButtonElement>('#graph-expand')!; expand.disabled = true;
    try {
      const result = await getJson('/graph/data', new URLSearchParams({ view: graphLens, node: subject, depth: '1', limit: String(limit), ...(allProjection.graphId ? { graphId: allProjection.graphId } : {}) }), report) as Projection;
      if (!isCurrentExpansion()) return;
      if ((allProjection.graphId && result.graphId !== allProjection.graphId) || (allProjection.revision && result.revision !== allProjection.revision)) throw new Error('The returned neighborhood does not match the displayed snapshot.');
      const nodes = new Map(allProjection.nodes.map(node => [node.id, node]));
      const edges = new Map(allProjection.edges.map(edge => [edge.id, edge]));
      const before = nodes.size;
      const displayLimit = Math.max(2000, allProjection.nodes.length);
      let displayBounded = false;
      for (const node of result.nodes) { if (!nodes.has(node.id) && nodes.size >= displayLimit) { displayBounded = true; continue; } nodes.set(node.id, node); }
      for (const edge of result.edges) if ((!edge.from || nodes.has(edge.from)) && (!edge.to || nodes.has(edge.to))) edges.set(edge.id, edge);
      expansionLimits.set(key, { limit, complete: !result.truncated });
      const positions: GraphPositions = { ...supplied?.positions };
      graph.forEachNode((id, attributes) => { positions[id] = { x: attributes.x, y: attributes.y }; });
      const camera = activeRenderer.getCamera().getState();
      const bounds = activeRenderer.getCustomBBox() ?? activeRenderer.getBBox();
      graphHistory.push({ ...displayedContext, focus: subject, selectedNodes: [...selectedGraphNodes], selectedEdges: [...selectedGraphEdges], camera, projection: allProjection, positions, bounds });
      const added = nodes.size - before;
      const notice = `${added} added from ${String(graph.getNodeAttribute(subject, 'label'))} · ${result.truncated ? `request bounded at ${limit}; expand again for more` : 'one-hop request complete'}${displayBounded ? ' · display limit reached' : ''} · traversal follows resolved links`;
      const merged: Projection = { ...allProjection, nodes: [...nodes.values()], edges: [...edges.values()], truncated: Boolean(allProjection.truncated || result.truncated || displayBounded) };
      await renderGraph(root, epoch, camera, { projection: merged, positions, bounds, focus: subject, settle: added > 0, notice });
    } catch (error) {
      if (isCurrentExpansion()) update(`Could not expand neighbors: ${error instanceof Error ? error.message : String(error)}. Try again.`);
    } finally { if (expand.isConnected) expand.disabled = false; }
  });
  root.querySelector<HTMLButtonElement>('#graph-neighborhood')?.addEventListener('click', () => {
    if (!graphSelected || !graph.hasNode(graphSelected)) return;
    const camera = renderer?.getCamera().getState();
    const positions: GraphPositions = { ...supplied?.positions };
    graph.forEachNode((id, attributes) => { positions[id] = { x: attributes.x, y: attributes.y }; });
    const bounds = renderer?.getCustomBBox() ?? renderer?.getBBox();
    ++graphIntentSequence; graphHistory.push({ ...displayedContext, focus: graphSelected, selectedNodes: [...selectedGraphNodes], selectedEdges: [...selectedGraphEdges], projection: allProjection, positions, ...(camera ? { camera } : {}), ...(bounds ? { bounds } : {}) }); investigationVisible = false; graphDirectionFilter = '';
    selectedGraphNodes.clear(); selectedGraphEdges.clear(); void renderGraph(root, epoch);
  });
  root.querySelector<HTMLButtonElement>('#graph-clear-selection')?.addEventListener('click', () => {
    const directionWasActive = Boolean(graphDirectionFilter);
    ++graphIntentSequence; graphSelected = ''; graphDirectionFilter = ''; selectedGraphNodes.clear(); selectedGraphEdges.clear(); hoveredNode = '';
    if (directionWasActive) { void renderGraph(root, epoch); return; }
    root.querySelector<HTMLElement>('#graph-selected-label')!.hidden = true;
    for (const id of ['graph-expand', 'graph-neighborhood', 'graph-clear-selection', 'graph-scope', 'graph-compare-selection', 'graph-inspect']) root.querySelector<HTMLButtonElement>(`#${id}`)!.hidden = true;
    renderer?.refresh();
  });
  root.querySelector<HTMLButtonElement>('#graph-scope')?.addEventListener('click', () => {
    const scope = queryPanel.querySelector<HTMLInputElement>('#query-scope');
    if (scope && graphSelected) { scope.value = graphSelected; scope.dataset.displayName = graph.getNodeAttribute(graphSelected, 'label'); updateQuestionScope(); document.dispatchEvent(new Event('di-show-questions')); requestAnimationFrame(() => queryPanel.querySelector<HTMLTextAreaElement>('#query-text')?.focus()); }
  });
  root.querySelector<HTMLButtonElement>('#graph-compare-selection')?.addEventListener('click', () => {
    const comparison = queryPanel.querySelector<HTMLInputElement>('#query-comparison-ids');
    if (comparison && selectedGraphNodes.size) { comparison.value = [...selectedGraphNodes].join(', '); comparison.closest('details')!.open = true; document.dispatchEvent(new Event('di-show-questions')); requestAnimationFrame(() => queryPanel.querySelector<HTMLTextAreaElement>('#query-text')?.focus()); }
  });
  const moveCamera = (factor?: number) => {
    const camera = renderer?.getCamera(); if (!camera) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (factor === undefined) { if (reduced) camera.setState({ x: .5, y: .5, angle: 0, ratio: 1 }); else void camera.animatedReset(); }
    else { const ratio = camera.getState().ratio * factor; if (reduced) camera.setState({ ratio }); else void camera.animate({ ratio }, { duration: 180 }); }
  };
  root.querySelector<HTMLButtonElement>('#graph-reset')?.addEventListener('click', () => { renderer?.setCustomBBox(null); moveCamera(); });
  root.querySelector<HTMLButtonElement>('#graph-zoom-in')?.addEventListener('click', () => moveCamera(.7));
  root.querySelector<HTMLButtonElement>('#graph-zoom-out')?.addEventListener('click', () => moveCamera(1.4));
  graphResizeObserver = new ResizeObserver(() => { if (renderer && container.isConnected && container.clientWidth && container.clientHeight) renderer.refresh(); });
  graphResizeObserver.observe(container);
  const statusText = `${selected ? `Following ${selected.operation}${selected.page?.nextOffset != null ? ' · more results available' : ''} · ` : ''}${projection.nodes.length} of ${allProjection.nodes.length} shown · ${graph.size} relationships${graphDirectionFilter ? ` · ${graphDirectionFilter} from selected subject` : ''}${projection.edges.length !== graph.size ? ` · ${projection.edges.length - graph.size} not drawable` : ''}${projection.truncated ? ' · bounded' : ''}${supplied?.notice ? ` · ${supplied.notice}` : ''}`;
  graphStatus.textContent = statusText;
  if ((!supplied?.positions || supplied.settle) && graph.order > 1 && graph.size) {
    // Compute on a separate graph in a worker so interaction and reduced-motion
    // preferences are respected. Existing positions are fixed during expansion.
    const layoutGraph = graph.copy();
    if (supplied?.positions) layoutGraph.forEachNode(id => layoutGraph.setNodeAttribute(id, 'fixed', Boolean(supplied.positions?.[id])));
    const visibleRenderer = renderer;
    let layoutUpdated = false;
    layoutGraph.on('eachNodeAttributesUpdated', () => { layoutUpdated = true; });
    try {
      const supervisor = new ForceLayout(layoutGraph, { settings: { barnesHutOptimize: graph.order > 150, scalingRatio: 30, gravity: 1, slowDown: 5, linLogMode: true, strongGravityMode: true } });
      layoutSupervisor = supervisor;
      supervisor.start();
      graphStatus.textContent = `${statusText} · Arranging relationships…`;
      layoutTimer = window.setTimeout(() => {
        if (layoutSupervisor !== supervisor) return;
        supervisor.kill(); layoutSupervisor = null; layoutTimer = undefined;
        if (!current() || renderer !== visibleRenderer) return;
        if (!layoutUpdated) { graphStatus.textContent = `${statusText} · Relationship layout unavailable`; return; }
        graph.updateEachNodeAttributes((id, attributes) => {
          const point = layoutGraph.getNodeAttributes(id);
          return Number.isFinite(point.x) && Number.isFinite(point.y) ? { ...attributes, x: point.x, y: point.y } : attributes;
        }, { attributes: ['x', 'y'] });
        visibleRenderer.refresh(); if (browseFocused && graphSelected === browseFocused) centerSubject(browseFocused); graphStatus.textContent = statusText;
      }, graph.order > 250 ? 1600 : 900);
    } catch {
      stopGraphLayout();
      graphStatus.textContent = `${statusText} · Relationship layout unavailable`;
    }
  }
}

async function renderQuery(epoch: number, prefill = '', host: HTMLElement = content): Promise<void> {
  if (host === content) setHead();
  if (prefill) queryDraft = prefill;
  host.append(queryPanel);
  if (queryPanelReady) {
    if (prefill) queryPanel.querySelector<HTMLTextAreaElement>('#query-text')!.value = prefill;
    return;
  }
  if (prefill) queryDraft = prefill;
  prefill = queryDraft;
  queryPanel.innerHTML = `<div class="card"><h3>Ask / query</h3><div class="query-box"><textarea id="query-text" aria-label="Question about the selected graph" placeholder="Ask about this graph…">${esc(prefill)}</textarea><select id="query-source" hidden aria-label="Question source"><option value="">Development Intelligence</option></select>${viewerConfig.accountGraphId && viewerConfig.runOptions?.length ? `<label>Run on <select id="query-run-on" aria-label="Run question on">${viewerConfig.runOptions.map(option => `<option value="${esc(option.id)}">${esc(option.label)}</option>`).join('')}</select></label>` : ''}<button class="primary" id="run-query">Run</button></div><label><input type="checkbox" id="query-diagnostics"> Show timing for this run</label><p class="muted">Timings stay in this tab and exclude question and source text.</p><details id="query-diagnostics-panel" hidden><summary>Run timing</summary><pre id="query-diagnostics-output"></pre></details><details><summary>Refine graph selection</summary><div class="query-box"><input id="query-scope" aria-label="Scope" placeholder="File, directory or graph ID"><input id="query-node-kinds" aria-label="Node kinds" placeholder="Node kinds, comma-separated"><input id="query-edge-kinds" aria-label="Relationship kinds" placeholder="Relationship kinds, comma-separated"><select id="query-direction" aria-label="Relationship direction"><option value="">From the question</option><option value="both">Both directions</option><option value="outbound">Outbound</option><option value="inbound">Inbound</option></select><input id="query-comparison-ids" aria-label="Comparison IDs" placeholder="Comparison graph IDs, comma-separated"><input id="query-comparison-scope" aria-label="Comparison scope" placeholder="Comparison file or directory"><input id="query-comparison-kinds" aria-label="Comparison node kinds" placeholder="Comparison node kinds, comma-separated"><input id="query-condition" aria-label="Condition contains" placeholder="Condition contains"><select id="query-condition-truth" aria-label="Condition truth"><option value="">Either condition value</option><option value="true">Condition true</option><option value="false">Condition false</option></select><input id="query-effect-kinds" aria-label="Effect kinds" placeholder="Effect kinds, comma-separated"><input id="query-depth" aria-label="Relationship depth" type="number" min="1" value="1"><label>Investigation passes <input id="query-max-passes" aria-label="Maximum investigation passes" type="number" min="1" value="${queryMaxPasses}"></label><input id="query-limit" aria-label="Results per page" type="number" min="1" value="${queryPageSize}"></div></details><p class="muted"><span id="query-active-scope" role="status">Scope: entire selected graph</span> <button type="button" id="query-clear-scope" hidden>Clear scope</button></p><p class="muted">Answers use the selected saved graph and its source state.</p></div><button type="button" id="load-query-sources">Choose a technical source</button><div id="query-source-status" role="status" class="muted"></div><div id="query-progress" role="status" aria-live="polite" class="muted"></div><div id="query-result" class="query-result" aria-live="polite"></div>`;
  queryPanelReady = true;
  queryPanel.querySelector<HTMLInputElement>('#query-scope')?.addEventListener('input', event => { delete (event.currentTarget as HTMLInputElement).dataset.displayName; updateQuestionScope(); });
  queryPanel.querySelector<HTMLButtonElement>('#query-clear-scope')?.addEventListener('click', () => { const scope = queryPanel.querySelector<HTMLInputElement>('#query-scope'); if (scope) { scope.value = ''; delete scope.dataset.displayName; } updateQuestionScope(); });
  updateQuestionScope();
  queryPanel.querySelector<HTMLButtonElement>('#load-query-sources')?.addEventListener('click', async event => {
    const button = event.currentTarget as HTMLButtonElement;
    const status = queryPanel.querySelector<HTMLElement>('#query-source-status')!;
    button.disabled = true; status.textContent = 'Loading configured sources…';
    try {
      const sourceData = await getJson('/workbench/data', new URLSearchParams({ action: 'sources' }));
      const select = queryPanel.querySelector<HTMLSelectElement>('#query-source')!;
      for (const source of (sourceData.sources ?? []).filter((item: any) => item.type === 'read-only-http')) select.add(new Option(`${source.label} · ${(source.capabilities ?? []).join('/')}`, source.id));
      select.hidden = select.options.length === 1;
      status.textContent = select.hidden ? 'No additional query sources are available.' : '';
      button.hidden = true;
    } catch (error) { status.textContent = `Could not load sources: ${error instanceof Error ? error.message : String(error)}`; button.disabled = false; }
  });
  queryPanel.querySelector<HTMLInputElement>('#query-limit')?.addEventListener('change', event => {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isSafeInteger(value) && value > 0) { queryPageSize = value; savePositiveSetting('queryPageSize', value); }
  });
  (queryPanel.querySelector('#query-text') as HTMLTextAreaElement).addEventListener('input', event => { queryDraft = (event.target as HTMLTextAreaElement).value; });
  const run = async (offset = 0) => {
    const text = (viewerElement('query-text') as HTMLTextAreaElement).value.trim();
    const sourceId = (viewerElement('query-source') as HTMLSelectElement).value;
    preferredQuerySource = sourceId;
    if (!text) return;
    const target = viewerElement('query-result') as HTMLElement;
    const status = viewerElement('query-progress') as HTMLElement;
    const sequence = ++querySequence;
    const diagnosticEnabled = queryPanel.querySelector<HTMLInputElement>('#query-diagnostics')?.checked === true;
    const diagnosticPanel = queryPanel.querySelector<HTMLDetailsElement>('#query-diagnostics-panel')!;
    const diagnosticOutput = queryPanel.querySelector<HTMLElement>('#query-diagnostics-output')!;
    const startedAt = performance.now();
    const events: string[] = [];
    let lastStage = '';
    diagnosticPanel.hidden = !diagnosticEnabled;
    diagnosticPanel.open = diagnosticEnabled;
    diagnosticOutput.textContent = '';
    const recordStage = (stage: string) => {
      if (!diagnosticEnabled || !stage || stage === lastStage) return;
      lastStage = stage;
      events.push(`${((performance.now() - startedAt) / 1000).toFixed(2)}s · ${stage}`);
      diagnosticOutput.textContent = events.join('\n');
    };
    const graphIntent = graphIntentSequence;
    const hasPreviousAnswer = target.hasChildNodes();
    const runButton = viewerElement('run-query') as HTMLButtonElement;
    runButton.disabled = true;
    const update = (message: string) => { if (sequence === querySequence) { recordStage(message); status.textContent = message ? `Question “${text}”: ${message}${hasPreviousAnswer ? ' Previous answer remains visible.' : ''}` : ''; } };
    update('Running question…');
    try {
      const scope = (viewerElement('query-scope') as HTMLInputElement).value.trim();
      const splitKinds = (id: string) => (viewerElement(id) as HTMLInputElement).value.split(',').map(value => value.trim()).filter(Boolean);
      const nodeKinds = splitKinds('query-node-kinds');
      const relationshipKinds = splitKinds('query-edge-kinds');
      const direction = (viewerElement('query-direction') as HTMLSelectElement).value;
      const comparisonIds = splitKinds('query-comparison-ids');
      const comparisonScope = (viewerElement('query-comparison-scope') as HTMLInputElement).value.trim();
      const comparisonKinds = splitKinds('query-comparison-kinds');
      const conditionContains = (viewerElement('query-condition') as HTMLInputElement).value.trim();
      const conditionValue = (viewerElement('query-condition-truth') as HTMLSelectElement).value;
      const effectKinds = splitKinds('query-effect-kinds');
      const depth = Number((viewerElement('query-depth') as HTMLInputElement).value) || 1;
      const maxPasses = Number((viewerElement('query-max-passes') as HTMLInputElement).value);
      if (!Number.isSafeInteger(maxPasses) || maxPasses < 1) throw new Error('Investigation passes must be a positive whole number');
      queryMaxPasses = maxPasses; savePositiveSetting('queryMaxPasses', maxPasses);
      const limit = Number((viewerElement('query-limit') as HTMLInputElement).value);
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Results per page must be a positive whole number');
      queryPageSize = limit; savePositiveSetting('queryPageSize', limit);
      const result = await postJson('/workbench/query', { text, offset, depth, limit, maxPasses, ...(investigationGraphId() ? { graphId: investigationGraphId()! } : {}), ...(direction ? { direction } : {}),
        ...(scope ? { scope } : {}), ...(nodeKinds.length ? { nodeKinds } : {}),
        ...(relationshipKinds.length ? { relationshipKinds } : {}), ...(comparisonIds.length ? { comparisonIds } : {}), ...(comparisonScope ? { comparisonScope } : {}), ...(comparisonKinds.length ? { comparisonKinds } : {}), ...(conditionContains ? { conditionContains } : {}), ...(conditionValue ? { conditionTruth: conditionValue === 'true' } : {}), ...(effectKinds.length ? { effectKinds } : {}), ...(sourceId ? { sourceId } : {}) }, update, queryPanel.querySelector<HTMLSelectElement>('#query-run-on')?.value);
      if (sequence !== querySequence) return;
      recordStage('Result received');
      update('');
      const page = result.result?.page;
      const followResult = graphIntent === graphIntentSequence;
      if (followResult) {
        graphHistory.length = 0; activeInvestigation = result.investigation ?? null; investigationVisible = true; graphSelected = ''; selectedGraphNodes.clear(); selectedGraphEdges.clear();
        if (section === 'explore' && exploreMode === 'graph') void renderExploreResult(sectionEpoch);
      }
      const fullAnswer = String(result.answer ?? '');
      const capabilitiesMarker = '\n\nCurrent DI source-analysis capabilities';
      const capabilitiesAt = fullAnswer.indexOf(capabilitiesMarker);
      const capabilitiesEnd = capabilitiesAt < 0 ? -1 : fullAnswer.indexOf('\n\n', capabilitiesAt + capabilitiesMarker.length);
      const answer = capabilitiesAt < 0 ? fullAnswer : fullAnswer.slice(0, capabilitiesAt) + (capabilitiesEnd < 0 ? '' : fullAnswer.slice(capabilitiesEnd));
      const capabilities = capabilitiesAt < 0 ? '' : fullAnswer.slice(capabilitiesAt + 2, capabilitiesEnd < 0 ? undefined : capabilitiesEnd);
      const longAnswer = answer.length > 2200;
      const incomplete = /Selection is incomplete/i.test(answer);
      // The shared answer already contains source paths in graph order. Give
      // each path its own expandable section so a long answer does not hide
      // the entire investigation behind one large disclosure.
      const pathParts = Array.isArray(result.result?.connectedGroups) ? answer.split('\n\nSource path:\n') : [];
      let answerView: string;
      if (pathParts.length > 1) {
        const introduction = pathParts.shift() ?? '';
        const last = pathParts[pathParts.length - 1]!;
        const footerAt = last.lastIndexOf('\n\nSource analysis:');
        const footer = footerAt < 0 ? '' : last.slice(footerAt + 2);
        if (footerAt >= 0) pathParts[pathParts.length - 1] = last.slice(0, footerAt);
        const paths = pathParts.map((part, index) => {
          const newline = part.indexOf('\n');
          const title = newline < 0 ? part : part.slice(0, newline);
          const body = newline < 0 ? '' : part.slice(newline + 1);
          return `<details${index === 0 ? ' open' : ''}><summary>${esc(title)}</summary><div class="answer">${esc(body)}</div></details>`;
        }).join('');
        answerView = `<div class="answer">${esc(introduction)}</div>${paths}${footer ? `<div class="answer">${esc(footer)}</div>` : ''}`;
      } else {
        answerView = longAnswer ? `<p class="muted">The full result is long. Expand it to read all of the source paths and limitations.</p><details><summary>Read full result</summary><div class="answer">${esc(answer)}</div></details>` : `<div class="answer">${esc(answer)}</div>`;
      }
      if (capabilities) answerView += `<details><summary>Source analysis capabilities</summary><div class="answer">${esc(capabilities)}</div></details>`;
      const passSummary = result.sequence ? `<p class="muted">Investigation: ${result.sequence.passes.length} of ${result.sequence.maxPasses} allowed passes · ${esc(String(result.sequence.stopReason).replaceAll('-', ' '))}</p>` : '';
      target.innerHTML = `<div class="card"><h3>${result.intent === 'graph-filter' ? 'Related source evidence' : esc(result.intent ?? 'Result')}</h3>${passSummary}${incomplete ? '<p class="status-warn">The selection is incomplete and may not answer the full question. Refine the scope or inspect the evidence below.</p>' : ''}${answerView}${renderQueryResult(result.result)}${page ? `<div class="actions">${page.offset > 0 ? '<button id="query-previous" type="button">Previous</button>' : ''}${page.nextOffset !== null ? '<button id="query-next" type="button">Next</button>' : ''}</div>` : ''}</div>`;
      if (result.investigation && (section !== 'explore' || !followResult)) {
        const follow = document.createElement('button'); follow.textContent = 'Show this result on the graph';
        follow.addEventListener('click', () => followInvestigation(result.investigation)); target.firstElementChild?.append(follow);
      }
      const visibleAnswer = (target.firstElementChild as HTMLElement).innerText;
      const copyActions = document.createElement('div');
      copyActions.className = 'actions';
      copyActions.innerHTML = `<button type="button" id="copy-query-answer">Copy question and visible answer</button><span id="copy-query-status" role="status">${page && (page.offset > 0 || page.nextOffset != null) ? 'Copies this page only.' : ''}</span>`;
      target.firstElementChild?.append(copyActions);
      target.querySelector<HTMLButtonElement>('#copy-query-answer')?.addEventListener('click', async () => {
        const copyText = `Question: ${text}\n\n${visibleAnswer}${page && (page.offset > 0 || page.nextOffset != null) ? '\n\nThis is one page of a paginated result.' : ''}`;
        const status = target.querySelector<HTMLElement>('#copy-query-status');
        let selection = copyActions.querySelector<HTMLTextAreaElement>('[aria-label="Copyable answer"]');
        if (!selection) {
          selection = document.createElement('textarea');
          selection.setAttribute('aria-label', 'Copyable answer');
          selection.readOnly = true;
          copyActions.append(selection);
        }
        selection.value = copyText;
        try {
          await navigator.clipboard.writeText(copyText);
          if (status) status.textContent = 'Copied in this browser. If paste does not work, select and copy the text below.';
        } catch {
          selection.select();
          if (status) status.textContent = 'Select and copy the text below.';
        }
      });
      wireNodeButtons(target);
      target.querySelector<HTMLButtonElement>('#query-previous')?.addEventListener('click', () => void run(Math.max(0, page.offset - page.limit)));
      target.querySelector<HTMLButtonElement>('#query-next')?.addEventListener('click', () => void run(page.nextOffset));
      if (followResult && result.intent === 'inspect' && result.result?.entity) { selectedInspection = result.result; inspectorTab = 'summary'; renderInspector(); }
    } catch (error) {
      if (sequence !== querySequence) return;
      recordStage('Request failed');
      status.textContent = `Question unavailable: ${error instanceof Error ? error.message : String(error)} `;
      const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry question';
      retry.onclick = () => void run(offset); status.append(retry);
    } finally { if (sequence === querySequence) runButton.disabled = false; }
  };
  (viewerElement('run-query') as HTMLButtonElement).addEventListener('click', () => void run());
}


async function renderSemantics(epoch: number): Promise<void> {
  setHead();
  content.innerHTML = empty('Loading semantic understanding', 'Reading evidence from the selected graph…');
  const data = await getJson('/workbench/data', new URLSearchParams({ action: 'semantics', limit: '100' }));
  if (!sectionIsCurrent(epoch, 'semantics')) return;
  const understanding = data.semanticUnderstanding ?? {};
  const items = understanding.meanings ?? understanding.concepts ?? understanding.candidates ?? [];
  content.innerHTML = `<div class="card"><h3>Semantic understanding</h3><h2>Understanding from the selected graph</h2><p>${esc(data.summary ?? 'No semantic understanding is available for this graph.')}</p><p class="muted">Semantic understanding is derived from source evidence. It is not edited or approved separately.</p><div class="list">${items.map((item: any) => item.declared && item.id ? nodeRow(item) : `<div class="row"><span class="badge">${esc(item.kind ?? 'source evidence')}</span><span class="row-main"><strong>${esc(item.name ?? item.scope ?? item.id)}</strong>${item.description ? `<small>${esc(item.description)}</small>` : ''}${item.locator ? `<small>${esc(item.locator)}</small>` : ''}</span></div>`).join('')}</div><details><summary>Evidence and coverage details</summary><pre class="raw">${esc(JSON.stringify(data, null, 2))}</pre></details></div>`;
  wireNodeButtons(content);
}
function parityStatusClass(status: string): string {
  if (status === 'satisfied') return 'status-good';
  if (status === 'unproven' || status === 'not-applicable') return 'status-warn';
  return 'status-bad';
}

function parityExpectationLabel(result: any): string {
  if (result.type === 'entity') return result.expectation?.id ?? 'entity';
  if (result.type === 'predicate') return result.predicate?.id ?? 'predicate';
  return `${result.expectation?.from ?? '?'} ${result.expectation?.kind ?? '?'} ${result.expectation?.to ?? '?'}`;
}

function renderParityEvaluation(data: any): string {
  const counts = data.counts ?? {};
  const results = data.results ?? [];
  return `<div class="hero-grid"><div class="card"><h3>Contract result</h3><h2 class="${data.passed ? 'status-good' : 'status-warn'}">${data.passed ? 'Expectation satisfied' : 'Attention required'}</h2><p>${esc(data.note ?? '')}</p><p class="muted">Revision ${esc(data.revision ?? 'unknown')}</p></div><div class="card"><h3>Obligations</h3><div class="metric-grid">${metric('satisfied', counts.satisfied ?? 0)}${metric('missing', counts.missing ?? 0)}${metric('forbidden present', counts.forbiddenPresent ?? 0)}${metric('unproven', counts.unproven ?? 0)}</div></div></div><div class="card" style="margin-top:13px"><h3>Evaluation detail</h3><div class="list">${results.map((result: any) => `<div class="row"><span class="badge ${parityStatusClass(result.status)}">${esc(result.status)}</span><span class="row-main"><strong>${esc(parityExpectationLabel(result))}</strong><small>${esc(result.explanation ?? '')}${result.expectation?.rationale ? ` · ${esc(result.expectation.rationale)}` : ''}</small></span></div>`).join('')}</div></div><details style="margin-top:12px"><summary class="muted">Raw evaluation</summary><pre class="raw">${esc(JSON.stringify(data, null, 2))}</pre></details>`;
}

function parityChangeDetails(item: any): string {
  const render = (change: any, prefix: string) => {
    const detail = change.detail ?? {};
    const label = detail.node ? `${detail.node.name} (${detail.node.locator})`
      : `${detail.from?.name ?? '?'} ${detail.kind ?? 'relationship'}${detail.status === 'candidate' ? ' (candidate)' : ''} ${detail.to?.name ?? '?'}`;
    const location = detail.to?.locator ?? detail.node?.locator ?? '';
    const expression = detail.to?.raw ?? detail.node?.raw ?? '';
    return `<li><strong>${esc(prefix)}</strong> ${esc(label)}${location ? ` <small>${esc(location)}</small>` : ''}${expression ? ` <code>${esc(expression)}</code>` : ''}${change.occurrences > 1 ? ` · ${esc(change.occurrences)} occurrences` : ''}</li>`;
  };
  const entries = [...(item.changes?.added ?? []).map((change: any) => render(change, 'Added')),
    ...(item.changes?.removed ?? []).map((change: any) => render(change, 'Removed'))];
  return entries.length ? `<details><summary>View changed graph facts</summary><ul>${entries.join('')}</ul></details>` : '';
}

async function renderParity(epoch: number): Promise<void> {
  setHead();
  content.innerHTML = `<div class="card"><h3>Interaction parity</h3><h2>Compare connected behavior</h2><p>Compare interaction points and their captured graph paths across two revisions.</p><div class="query-box"><label>Base revision <input id="parity-base" value="${viewerConfig.local ? 'preview' : 'main'}"></label><label>Compare revision <input id="parity-head" value="${viewerConfig.local ? 'working-tree' : 'preview'}"></label><label>Filter by interaction or connected source or name <input id="parity-scope" placeholder="All interactions"></label><button id="compare-interactions" type="button">Compare</button></div><div id="interaction-parity-result" class="query-result"></div></div><details style="margin-top:13px"><summary>Optional expectation overlay</summary><div class="card"><h3>Expectation overlay E</h3><h2>Define what must be true</h2><p>Use stable graph IDs to describe required or forbidden entities and relationships. Development Intelligence evaluates this contract against the selected working graph without storing it or changing the selected graph.</p><div class="query-box" style="grid-template-columns:minmax(0,1fr) auto;margin-top:13px"><textarea id="parity-contract" aria-label="Parity contract JSON" style="min-height:260px">${esc(parityContractText)}</textarea><button class="primary" id="evaluate-parity" type="button" style="align-self:start">Evaluate</button></div><p class="muted">Supported requirements: required and forbidden. Missing negative evidence becomes unproven when graph coverage is incomplete.</p></div><div id="parity-result" class="query-result"></div></details>`;
  let parityOffset = 0;
  const compare = async () => {
    const target = viewerElement('interaction-parity-result') as HTMLElement;
    target.innerHTML = empty('Comparing interactions', 'Following captured paths in both selected graphs…');
    try {
      const baseRef = (viewerElement('parity-base') as HTMLInputElement).value;
      const headRef = (viewerElement('parity-head') as HTMLInputElement).value;
      const scope = (viewerElement('parity-scope') as HTMLInputElement).value.trim();
      if (viewerConfig.accountGraphId && (!baseRef || !headRef)) throw new Error('Choose two saved graphs');
      const expected = viewerConfig.accountGraphId ? expectedComparisonIds('parity-base', 'parity-head') : undefined;
      const result = await getJson('/workbench/data', new URLSearchParams({ action: 'interaction-parity', baseRef, headRef, ...(viewerConfig.accountGraphId ? { ref: headRef, ...expected } : {}), ...(scope ? { scope } : {}), offset: String(parityOffset), limit: '10', detail: 'summary' }));
      if (!comparisonViewIsAlive(epoch, 'parity')) return;
      if (expected && (result.base?.graphId !== expected.baseGraphId || result.head?.graphId !== expected.headGraphId)) throw new Error('A selected snapshot changed during comparison. Reopen the graphs and try again.');
      target.innerHTML = `<p>${esc(result.note)}</p><p class="muted">${esc(result.potentiallyAffected)} with potentially affected paths · ${esc(result.page.total)} interaction identities · showing ${esc(result.page.total ? result.page.offset + 1 : 0)}–${esc(Math.min(result.page.offset + result.page.limit, result.page.total))}</p><div class="list">${result.items.map((item: any, index: number) => `<div class="row"><span class="badge">${esc(item.status)}</span><div class="row-main"><strong>${esc(item.after?.name ?? item.before?.name ?? item.after?.[0]?.name ?? item.before?.[0]?.name ?? 'Ambiguous interaction')}</strong><small>${esc(item.after?.locator ?? item.before?.locator ?? item.after?.[0]?.locator ?? item.before?.[0]?.locator ?? item.reason ?? '')}${item.path ? ` · ${esc(item.path.addedFacts)} added and ${esc(item.path.removedFacts)} removed path facts · ${esc(item.path.afterUnresolved)} unresolved` : ''}</small>${item.path && (item.path.addedFacts || item.path.removedFacts) ? `<button type="button" data-parity-facts="${index}">View changed graph facts</button><div data-parity-detail="${index}"></div>` : ''}</div>${(Array.isArray(item.before) ? item.before.length : item.before) ? `<button type="button" data-parity-item="${index}" data-parity-side="0">Base graph</button>` : ''}${(Array.isArray(item.after) ? item.after.length : item.after) ? `<button type="button" data-parity-item="${index}" data-parity-side="1">Compared graph</button>` : ''}</div>`).join('')}</div><div><button type="button" id="parity-previous" ${result.page.offset === 0 ? 'disabled' : ''}>Previous</button><button type="button" id="parity-next" ${result.page.nextOffset == null ? 'disabled' : ''}>Next</button></div>`;
      const details = new Map<string, Promise<any>>();
      const loadDetail = (index: number, detail: 'facts' | 'base' | 'head') => {
        const key = `${index}:${detail}`;
        let pending = details.get(key);
        if (!pending) {
          pending = getJson('/workbench/data', new URLSearchParams({ action: 'interaction-parity', baseRef, headRef, ...(viewerConfig.accountGraphId ? { ref: headRef } : {}), ...(scope ? { scope } : {}), baseGraphId: result.base.graphId, headGraphId: result.head.graphId, offset: String(result.page.offset + index), limit: '1', detail })).then(data => data.items[0]);
          details.set(key, pending); pending.catch(() => details.delete(key));
        }
        return pending;
      };
      target.querySelectorAll<HTMLButtonElement>('[data-parity-item]').forEach(button => button.addEventListener('click', () => {
        button.disabled = true;
        void loadDetail(Number(button.dataset.parityItem), button.dataset.paritySide === '0' ? 'base' : 'head').then(item => followInvestigation(item.investigations[Number(button.dataset.paritySide)]))
          .catch(error => { button.title = error instanceof Error ? error.message : String(error); button.textContent = 'Could not load graph'; }).finally(() => { button.disabled = false; });
      }));
      target.querySelectorAll<HTMLButtonElement>('[data-parity-facts]').forEach(button => button.addEventListener('click', () => {
        button.disabled = true;
        void loadDetail(Number(button.dataset.parityFacts), 'facts').then(item => { const panel = target.querySelector<HTMLElement>(`[data-parity-detail="${button.dataset.parityFacts}"]`); if (panel) { panel.innerHTML = parityChangeDetails(item); panel.querySelector('details')?.setAttribute('open', ''); } button.hidden = true; })
          .catch(error => { button.title = error instanceof Error ? error.message : String(error); button.textContent = 'Could not load facts; retry'; }).finally(() => { button.disabled = false; });
      }));
      target.querySelector<HTMLButtonElement>('#parity-previous')?.addEventListener('click', () => { parityOffset = Math.max(0, parityOffset - 10); void compare(); });
      target.querySelector<HTMLButtonElement>('#parity-next')?.addEventListener('click', () => { parityOffset = result.page.nextOffset; void compare(); });
    } catch (error) { target.innerHTML = `<p class="status-bad">${esc(error instanceof Error ? error.message : String(error))}</p>`; }
  };
  (viewerElement('compare-interactions') as HTMLButtonElement).addEventListener('click', () => { parityOffset = 0; void compare(); });
  if (viewerConfig.accountGraphId) {
    const targets = await getJson('/workbench/data', new URLSearchParams({ action: 'graph-targets' }));
    if (!comparisonViewIsAlive(epoch, 'parity')) return;
    accountComparisonTargets(targets.targets ?? [], 'parity-base', 'parity-head');
  } else void compare();
  const run = async () => {
    const textarea = viewerElement('parity-contract') as HTMLTextAreaElement;
    const target = viewerElement('parity-result') as HTMLElement;
    parityContractText = textarea.value;
    target.innerHTML = empty('Evaluating contract', 'Comparing expected parity with the selected graph context…');
    try {
      const contract = JSON.parse(parityContractText);
      const result = await postJson('/workbench/parity', { contract });
      if (!comparisonViewIsAlive(epoch, 'parity')) return;
      target.innerHTML = renderParityEvaluation(result);
      if (result.investigation) { const follow = document.createElement('button'); follow.textContent = 'Show observed parity on graph'; follow.addEventListener('click', () => followInvestigation(result.investigation)); target.prepend(follow); }
    } catch (error) {
      target.innerHTML = `<div class="card"><h3>Parity evaluation failed</h3><p class="status-bad">${esc(error instanceof Error ? error.message : String(error))}</p></div>`;
    }
  };
  (viewerElement('evaluate-parity') as HTMLButtonElement).addEventListener('click', () => void run());
}

function renderQueryResult(result: any): string {
  if (!result) return '';
  if (result.projection?.kind === 'repository-semantic-summary') {
    const understanding = result.semanticUnderstanding ?? {};
    const items = understanding.meanings ?? understanding.concepts ?? understanding.candidates ?? [];
    const evidence = items.map((item: any) => `<div class="row"><span class="badge">${esc(item.kind ?? 'source evidence')}</span><span class="row-main"><strong>${esc(item.name ?? item.scope ?? item.id)}</strong>${item.description ? `<small>${esc(item.description)}</small>` : ''}${item.locator ? `<small>${esc(item.locator)}</small>` : ''}</span></div>`).join('');
    return `${evidence ? `<h4>Evidence-backed areas</h4><div class="list">${evidence}</div>` : '<p class="muted">No source-backed semantic areas were selected.</p>'}<details><summary class="muted">Evidence and coverage details</summary><pre class="raw">${esc(JSON.stringify(result, null, 2))}</pre></details>`;
  }
  if (Array.isArray(result.sourceFamilies)) {
    const groupedPaths = Array.isArray(result.connectedGroups);
    const language = result.interpretation?.negated
      ? `<p class="muted">Negative wording: ${esc((result.interpretation.negativeTerms ?? []).join(', ') || 'not')}</p>` : '';
    // Grouped paths are already displayed above. Navigation's broad incident
    // edge page is not the same selection and can include unrelated subjects.
    const relationships = (groupedPaths ? [] : result.navigation?.relationships ?? []).map((item: any) => `<div class="row"><span class="badge">${esc(item.edge.kind)}</span><span class="row-main">${esc(item.from?.name ?? item.edge.from)} → ${esc(item.to?.name ?? item.edge.to)}<small>${esc(item.edge.status)}</small></span></div>`).join('');
    const comparison = (result.comparison?.items ?? []).map((item: any) => `<div class="row"><span class="badge">${esc(item.state)}</span><span class="row-main">${esc(item.node.name ?? item.node.id)}<small>${esc(item.node.locator)}</small></span></div>`).join('');
    const families = result.sourceFamilies.map((family: any) => `<details><summary>${esc(family.subjectName)} · ${family.facts.length} source facts${family.focusedFacts?.length ? ` · ${family.focusedFacts.length} match the wording` : ''}</summary><div class="list">${family.facts.map((fact: any) => `<div class="row"><span class="badge">${esc(fact.effectKind ?? fact.kind)}</span><span class="row-main"><code>${esc(fact.expression)}</code><small>${esc(fact.locator)}${fact.requirements?.length ? ` · requires ${esc(fact.requirements.map((requirement: any) => `${requirement.expectedTruth ? '' : 'not '}${requirement.predicate ?? requirement.conditionId}`).join(' and '))}` : ''}</small></span></div>`).join('')}</div></details>`).join('');
    return `${language}${relationships ? `<h4>Known relationships</h4><div class="list">${relationships}</div>` : ''}${comparison ? `<h4>Comparison</h4><div class="list">${comparison}</div>` : ''}${families}${groupedPaths ? '' : `<div class="list">${(result.nodes ?? []).map(nodeRow).join('')}</div>`}<details><summary class="muted">Graph details</summary><pre class="raw">${esc(JSON.stringify(result, null, 2))}</pre></details>`;
  }
  if (Array.isArray(result.claims) && result.answerStatus) return renderAssessment(result);
  if (result.entity) return `<div class="list">${nodeRow(result.entity)}</div>`;
  if (Array.isArray(result.nodes)) return `<div class="list">${result.nodes.slice(0, 30).map(nodeRow).join('')}</div><details><summary class="muted">Raw result</summary><pre class="raw">${esc(JSON.stringify(result, null, 2))}</pre></details>`;
  if (result.data !== undefined) return `<pre class="raw">${esc(JSON.stringify(result.data, null, 2))}</pre>`;
  return `<pre class="raw">${esc(JSON.stringify(result, null, 2))}</pre>`;
}

async function renderSources(epoch: number): Promise<void> {
  setHead();
  content.innerHTML = empty('Loading sources', 'Checking configured source capabilities and observed graph sources…');
  const data = await getJson('/workbench/data', new URLSearchParams({ action: 'sources' }));
  if (!sectionIsCurrent(epoch, 'sources')) return;
  content.innerHTML = `<div class="card"><h3>Source contract</h3><h2>What Development Intelligence can actually see</h2><p>${esc(data.note)}</p></div><div class="grid" style="margin-top:13px">${(data.sources ?? []).map((source: any) => `<div class="source-card card"><span class="badge">${esc(source.type)}</span><h2 style="font-size:16px;margin-top:9px">${esc(source.label)}</h2><p>${esc(source.endpoint ?? '')}</p><p><strong>Capabilities:</strong> ${esc((source.capabilities ?? []).join(' · '))}</p><div class="source-status status-good">${source.configured ? 'configured' : 'unconfigured'} · ${esc(source.access ?? 'read-only')}</div>${source.type === 'read-only-http' ? `<button class="primary" data-query-source="${esc(source.id)}" style="margin-top:10px">Query source</button>` : ''}</div>`).join('')}</div><div class="card" style="margin-top:13px"><h3>Observed graph sources</h3><div class="list">${(data.observedGraphSources ?? []).map((source: any) => `<div class="row"><span class="badge ${source.available ? 'status-good' : 'status-bad'}">${source.available ? 'available' : 'unavailable'}</span><span class="row-main"><strong>${esc(source.kind)}</strong><small>${esc(source.locator)}${source.error ? ` · ${esc(source.error)}` : ''}</small></span></div>`).join('')}</div></div>`;
  for (const button of Array.from(content.querySelectorAll<HTMLButtonElement>('[data-query-source]'))) button.addEventListener('click', () => { preferredQuerySource = button.dataset.querySource!; void activateSection('query'); });
}

async function renderChanges(epoch: number): Promise<void> {
  setHead();
  const defaultHead = viewerConfig.accountGraphId ? '' : viewerConfig.ref || (viewerConfig.local ? 'working-tree' : 'HEAD');
  content.innerHTML = `<div class="card"><h3>Graph comparison</h3><h2>Compare repository states</h2><p>${viewerConfig.accountGraphId ? 'Choose a saved graph from this project to compare with the primary.' : viewerConfig.local ? 'Compare the retained main, preview and working graphs, or choose two targets below.' : 'Leave the base empty to compare the default source revision with the selected revision. Historical comparisons replay both exact revisions through the same current analyzer.'}</p>${viewerConfig.local ? '<button class="primary" id="compare-three" type="button">Compare main, preview and working</button>' : ''}<div class="query-box" style="grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;margin-top:13px"><input id="change-base" aria-label="Base revision selector" placeholder="Base: commit:&lt;sha&gt; or pr:75/head" style="border:1px solid #30435e;background:#0d1624;color:#fff;border-radius:10px;padding:9px 11px"><input id="change-head" aria-label="Head revision selector" value="${esc(defaultHead)}" placeholder="Head: HEAD or pr:243/head" style="border:1px solid #30435e;background:#0d1624;color:#fff;border-radius:10px;padding:9px 11px"><button class="primary" id="compare-revisions" type="button">Compare two</button></div>${viewerConfig.local || viewerConfig.accountGraphId ? '<label>Results per page <input id="change-limit" type="number" min="1" max="500" value="10"></label>' : ''}${viewerConfig.accountGraphId ? '' : '<p class="muted">Selectors: commit:&lt;full-sha&gt;, branch:&lt;name&gt;, tag:&lt;name&gt;, pr:&lt;number&gt;/head, /base, or /result.</p>'}</div><div id="change-result" class="query-result"></div>`;
  let offset = 0;
  let detailPageSize = 10;
  let requestNumber = 0;
  const run = async () => {
    const request = ++requestNumber;
    const baseRef = (viewerElement('change-base') as HTMLInputElement).value.trim();
    const headRef = (viewerElement('change-head') as HTMLInputElement).value.trim();
    const pageSetting = viewerElement('change-limit') as HTMLInputElement | null;
    if (pageSetting) { const n = Number(pageSetting.value); if (!Number.isSafeInteger(n) || n < 1 || n > 500) { pageSetting.setCustomValidity('Choose 1 to 500 results per page'); pageSetting.reportValidity(); return; } pageSetting.setCustomValidity(''); detailPageSize = n; }
    const target = viewerElement('change-result') as HTMLElement;
    target.innerHTML = empty('Loading change intelligence', viewerConfig.accountGraphId || viewerConfig.local ? 'Comparing the selected saved graphs…' : baseRef ? 'Resolving and comparing immutable historical revisions…' : 'Comparing the default and selected source states…');
    try {
      if (viewerConfig.accountGraphId && (!baseRef || !headRef)) throw new Error('Choose two saved graphs');
      const expected = viewerConfig.accountGraphId ? expectedComparisonIds('change-base', 'change-head') : undefined;
      const data = await getJson('/workbench/data', new URLSearchParams({ action: 'changes', ...(baseRef ? { baseRef } : {}), ...(headRef ? { headRef, ...(viewerConfig.accountGraphId ? { ref: headRef } : {}) } : {}), ...(viewerConfig.local || viewerConfig.accountGraphId ? { offset: String(offset), limit: String(detailPageSize) } : {}) }));
      if (!comparisonViewIsAlive(epoch, 'changes') || request !== requestNumber) return;
      if (expected && (data.detail?.base?.graphId !== expected.baseGraphId || data.detail?.head?.graphId !== expected.headGraphId)) throw new Error('A selected snapshot changed during comparison. Reopen the graphs and try again.');
      const counts = data.counts ?? {};
      const baseIdentity = data.detail?.base?.identity;
      const headIdentity = data.detail?.head?.identity;
      const identity = baseIdentity && headIdentity ? `<p class="muted">${esc(baseIdentity.selector)} → ${esc(headIdentity.selector)}<br>${esc(baseIdentity.sha)} → ${esc(headIdentity.sha)}</p>` : '';
      target.innerHTML = `<div class="hero-grid"><div class="card"><h3>${data.mode === 'revision-to-revision' ? 'Graph comparison' : 'Semantic change'}</h3><h2>${esc(data.summary ?? 'Default → selected')}</h2>${identity}<p>${data.mode === 'revision-to-revision' ? data.detail?.analyzerChanged ? 'These graphs use different analyzer versions; rebuild the targets to compare with one analyzer.' : 'Both graphs use the same analyzer.' : 'This compares semantic records from the default and selected source states.'}</p>${data.detail?.comparisonNote ? `<p class="muted">${esc(data.detail.comparisonNote)}</p>` : ''}</div><div class="card"><h3>Delta</h3><div class="metric-grid">${metric('added', counts.added ?? 0)}${metric('removed', counts.removed ?? 0)}${metric('changed', counts.changed ?? 0)}</div></div></div><div class="card" style="margin-top:13px"><h3>Change detail</h3>${data.page ? `<p class="muted">Showing up to ${data.page.limit} items per change category, starting at ${data.page.offset + 1}.</p><button id="change-previous" ${offset === 0 ? 'disabled' : ''}>Previous</button> <button id="change-next" ${data.page.nextOffset === null ? 'disabled' : ''}>Next</button>` : ''}${renderChangeBucket(data.detail)}</div>`;
      if (data.investigations?.length) {
        const actions = document.createElement('div'); actions.className = 'actions';
        for (const [index, selection] of data.investigations.entries()) { const button = document.createElement('button'); button.textContent = `Show ${index ? 'head' : 'base'} changes on graph`; button.addEventListener('click', () => followInvestigation(selection)); actions.append(button); }
        target.prepend(actions);
      }
      wireNodeButtons(target);
      target.querySelector('#change-previous')?.addEventListener('click', () => { offset = Math.max(0, offset - detailPageSize); void run(); });
      target.querySelector('#change-next')?.addEventListener('click', () => { offset = data.page.nextOffset; void run(); });
    } catch (error) {
      if (request !== requestNumber) return;
      target.innerHTML = `<div class="card"><h3>Comparison failed</h3><p class="status-bad">${esc(error instanceof Error ? error.message : String(error))}</p></div>`;
    }
  };
  const runAll = async () => {
    const request = ++requestNumber;
    const target = viewerElement('change-result') as HTMLElement;
    target.innerHTML = empty('Comparing graph targets', 'Comparing each pair using the same graph operation…');
    try {
      const comparisons: any[] = [];
      const pairs = [['main', 'preview'], ['main', 'working-tree'], ['preview', 'working-tree']];
      for (const [baseRef, ref] of pairs) {
        const result = await getJson('/workbench/data', new URLSearchParams({ action: 'changes', baseRef: baseRef!, headRef: ref!, offset: '0', limit: '1' }));
        if (!comparisonViewIsAlive(epoch, 'changes') || request !== requestNumber) return;
        comparisons.push({ baseRef, ref, page: result.page, detail: result.detail });
        target.innerHTML = `<div class="card"><p>Source changes, moved records, analysis changes, ambiguous occurrences and provenance changes are separate. Select a pair to inspect all of its paged evidence.${comparisons.length < pairs.length ? ' Comparing remaining pairs…' : ''}</p></div>${comparisons.map((item: any) => { const t = item.page?.totals ?? {}; const count = (name: string) => Number(t['nodes.' + name] ?? 0) + Number(t['edges.' + name] ?? 0); const identity = (graph: any) => graph?.revision ?? `working ${String(graph?.sourceFingerprint ?? '').slice(0, 12)}`; return `<div class="card" style="margin-top:13px"><h3>${esc(item.baseRef)} → ${esc(item.ref)}</h3><p class="muted">${esc(identity(item.detail?.base))} → ${esc(identity(item.detail?.head))}${item.detail?.analyzerChanged ? ' · Different analyzers; rebuild targets' : ''}</p><div class="metric-grid">${metric('added', count('added'))}${metric('removed', count('removed'))}${metric('changed', count('changed'))}${metric('moved', count('moved'))}${metric('analysis added', count('analysisAdded'))}${metric('analysis removed', count('analysisRemoved'))}${metric('analysis changed', count('analysisChanged'))}${metric('ambiguous additions', count('ambiguousAdded'))}${metric('ambiguous removals', count('ambiguousRemoved'))}${metric('provenance', count('provenanceChanged'))}</div><button class="primary" data-change-base="${esc(item.baseRef)}" data-change-head="${esc(item.ref)}">Inspect this pair</button></div>`; }).join('')}`;
        for (const button of Array.from(target.querySelectorAll<HTMLButtonElement>('[data-change-base]'))) button.addEventListener('click', () => {
          (viewerElement('change-base') as HTMLInputElement).value = button.dataset.changeBase ?? '';
          (viewerElement('change-head') as HTMLInputElement).value = button.dataset.changeHead ?? '';
          offset = 0; void run();
        });
      }
    } catch (error) { if (request === requestNumber) target.innerHTML = `<div class="card"><h3>Comparison failed</h3><p class="status-bad">${esc(error instanceof Error ? error.message : String(error))}</p></div>`; }
  };
  (viewerElement('compare-revisions') as HTMLButtonElement).addEventListener('click', () => { offset = 0; void run(); });
  viewerElement('compare-three')?.addEventListener('click', () => { offset = 0; void runAll(); });
  if (viewerConfig.accountGraphId) {
    const targets = await getJson('/workbench/data', new URLSearchParams({ action: 'graph-targets' }));
    if (!comparisonViewIsAlive(epoch, 'changes')) return;
    accountComparisonTargets(targets.targets ?? [], 'change-base', 'change-head');
    const target = viewerElement('change-result'); if (target) target.textContent = 'Choose a saved graph from this project to compare with the primary.';
  } else if (viewerConfig.local) await runAll(); else await run();
}

function renderChangeBucket(detail: any): string {
  const semantic = detail?.semantic ?? (detail?.nodes && detail?.edges ? detail : null);
  if (!semantic) return `<pre class="raw">${esc(JSON.stringify(detail, null, 2))}</pre>`;
  const changes = ['added', 'removed', 'changed', 'moved', 'analysisAdded', 'analysisRemoved', 'analysisChanged', 'ambiguousAdded', 'ambiguousRemoved', 'provenanceChanged'];
  const nodes = changes.flatMap(change => (semantic.nodes?.[change] ?? []).map((item: any) => ({ ...(item.after ?? item.before ?? item), _change: change, _comparison: item.before && item.after ? item : null })));
  const edges = changes.flatMap(change => (semantic.edges?.[change] ?? []).map((item: any) => ({ ...(item.after ?? item.before ?? item), _change: change, _comparison: item.before && item.after ? item : null })));
  if (!nodes.length && !edges.length) return empty('No changes on this page', 'Use the page controls to inspect other changes.');
  const baseGraph = detail?.base?.graphId, headGraph = detail?.head?.graphId;
  const beforeAfter = (pair: any) => pair ? `<details><summary>Before and after</summary>${pair.before?.id && !('from' in pair.before) && baseGraph ? `<button data-node="${esc(pair.before.id)}" data-graph-id="${esc(baseGraph)}">Inspect before</button>` : ''}${pair.after?.id && !('from' in pair.after) && headGraph ? `<button data-node="${esc(pair.after.id)}" data-graph-id="${esc(headGraph)}">Inspect after</button>` : ''}<pre class="raw">${esc(JSON.stringify(pair, null, 2))}</pre></details>` : '';
  return `<div class="list">${nodes.map((node: any) => `<div><button class="row row-button" data-node="${esc(node.id)}" data-graph-id="${esc(['removed', 'analysisRemoved', 'ambiguousRemoved'].includes(node._change) ? baseGraph : headGraph)}"><span class="badge ${node._change === 'added' ? 'status-good' : node._change === 'removed' ? 'status-bad' : 'status-warn'}">${esc(node._change)}</span><span class="row-main"><strong>${esc(node.name ?? node.id)}</strong><small>${esc(node.kind ?? '')}</small></span></button>${beforeAfter(node._comparison)}</div>`).join('')}${edges.map((edge: any) => `<div><div class="row"><span class="badge">${esc(edge._change)}</span><span class="row-main"><strong>${esc(edge.kind ?? 'relationship')}</strong><small>${esc(edge.from ?? '?')} → ${esc(edge.to ?? '?')}</small></span></div>${beforeAfter(edge._comparison)}</div>`).join('')}</div>`;
}

async function renderLocal(epoch: number): Promise<void> {
  setHead();
  const state = await getJson('/workbench/local', new URLSearchParams());
  if (!sectionIsCurrent(epoch, 'local')) return;
  const settings = state.settings;
  const field = (label: string, id: string, value: unknown) => `<label style="display:block;margin:10px 0"><span class="muted">${esc(label)}</span><input id="${id}" value="${esc(value)}" style="display:block;width:100%;border:1px solid #30435e;background:#0d1624;color:#fff;border-radius:9px;padding:9px"></label>`;
  content.innerHTML = `<div class="card"><h3>Installation</h3><h2>Local files and storage</h2><p>Port changes apply on the next launch. Changing the data location selects that location; it does not move existing graphs.</p>${field('Repository checkout', 'local-repo', settings.repoPath)}${field('Graph data directory', 'local-data', settings.dataDir)}${field('Scratch directory', 'local-scratch', settings.scratchDir)}${field('Backup directory', 'local-backup', settings.backupDir ?? '')}${field('Retained generations', 'local-retain', settings.retain)}${field('Graphs cached in memory (0 disables cache)', 'local-cache', settings.cacheSize ?? 3)}${field('Workbench port', 'local-port', settings.port)}<button class="primary" id="local-save">Save settings</button></div><div class="card" style="margin-top:13px"><h3>Graphs</h3><p>Choose a graph name and build it from current files or a committed revision.</p>${field('Graph name', 'local-target', 'working')}<button class="primary" data-local-action="build">Build current files</button>${field('Committed revision', 'local-ref', 'preview')}<button data-local-action="build-revision">Build revision</button> <button data-local-action="unpin">Unpin target</button><div id="local-history" class="muted"></div></div><div class="card" style="margin-top:13px"><h3>Recovery</h3><p>Backup and restore preserve retained graphs, not repository files or accepted semantic records. Restore uses an empty graph location.</p><button data-local-action="backup">Back up graphs</button> <button data-local-action="restore">Restore graphs</button> <button data-local-action="reindex">Rebuild index for named graph</button></div><div class="card" style="margin-top:13px"><h3>Operation</h3><div id="local-job" class="muted"></div></div>`;
  const installation = content.querySelector('.card');
  if (installation) {
    const heapSettings = document.createElement('div');
    heapSettings.innerHTML = `${field('Graph worker heap in MiB (blank uses Node default)', 'local-worker-heap', settings.graphWorkerHeapMB ?? '')}${field('SCIP producer heap in MiB (blank uses Node default)', 'local-scip-heap', settings.scipHeapMB ?? '')}`;
    installation.insertBefore(heapSettings, viewerElement('local-save'));
  }
  const value = (id: string) => (viewerElement(id) as HTMLInputElement).value;
  const show = (data: any) => {
    const history = viewerElement('local-history');
    if (history) {
      const selectedGraphId = history.querySelector('select')?.value ?? viewerConfig.graphId;
      history.replaceChildren();
      const targets = data.history?.targets ?? {};
      const entries = Array.isArray(data.history?.entries) ? data.history.entries : [];
      const available = Object.entries(targets).flatMap(([name, generation]) => {
        const entry = entries.find((item: any) => item.generation === generation);
        return entry?.graphId ? [{ name, graphId: String(entry.graphId) }] : [];
      });
      if (!available.length) history.textContent = 'No named graphs at this location yet.';
      else {
        const label = document.createElement('label');
        label.textContent = 'Open a named graph ';
        const select = document.createElement('select');
        for (const item of available) {
          const option = document.createElement('option'); option.value = item.graphId; option.textContent = item.name;
          if (item.graphId === selectedGraphId) option.selected = true;
          select.append(option);
        }
        const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open graph';
        open.addEventListener('click', () => {
          const params = new URLSearchParams({ project: viewerConfig.project, graphId: select.value });
          window.location.assign(`/workbench?${params.toString()}`);
        });
        label.append(select); history.append(label, open);
      }
      const storage = data.storage;
      if (storage?.generations?.length) {
        const formatBytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
        const details = document.createElement('div');
        details.textContent = `Stored graph generations: ${formatBytes(storage.totalBytes)}. Named and active graphs are protected; other history is pruned after a successful build.`;
        history.append(details);
        for (const entry of storage.generations) {
          const row = document.createElement('div');
          row.textContent = `${entry.names?.join(', ') || 'History'}${entry.active ? ' · active' : ''}: graph ${formatBytes(entry.graphBytes)}, index ${entry.indexPresent ? formatBytes(entry.indexBytes) : 'missing'}`;
          history.append(row);
        }
      }
    }
    const target = viewerElement('local-job');
    if (target) target.textContent = data.job ? `${data.job.action}: ${data.job.state}${data.job.progress ? ` — ${data.job.progress.stage}${data.job.progress.total !== undefined ? ` (${data.job.progress.completed}/${data.job.progress.total} files)` : ''}` : ''}${data.job.output ? `\n${data.job.output}` : ''}` : 'No operation running.';
  };
  show(state);
  const capacityButton = document.createElement('button');
  capacityButton.textContent = 'Measure source and host capacity';
  const capacityOutput = document.createElement('pre');
  capacityOutput.className = 'raw';
  capacityButton.addEventListener('click', async () => {
    capacityOutput.textContent = 'Measuring current files and the configured scratch location…';
    try { capacityOutput.textContent = JSON.stringify(await getJson('/workbench/local', new URLSearchParams({ action: 'capacity' })), null, 2); }
    catch (error) { capacityOutput.textContent = String(error); }
  });
  content.querySelector('.card')?.append(capacityButton, capacityOutput);
  const poll = async () => {
    if (!sectionIsCurrent(epoch, 'local')) return;
    try { const current = await getJson('/workbench/local', new URLSearchParams()); show(current); if (current.job?.state === 'running') window.setTimeout(() => void poll(), 2000); }
    catch (error) { const target = viewerElement('local-job'); if (target) target.textContent = String(error); }
  };
  (viewerElement('local-save') as HTMLButtonElement).addEventListener('click', async () => {
    try { await postJson('/workbench/local', { action: 'settings', repoPath: value('local-repo'), dataDir: value('local-data'), scratchDir: value('local-scratch'), backupDir: value('local-backup'), retain: Number(value('local-retain')), cacheSize: Number(value('local-cache')), port: Number(value('local-port')), graphWorkerHeapMB: value('local-worker-heap') || null, scipHeapMB: value('local-scip-heap') || null }); await poll(); }
    catch (error) { const target = viewerElement('local-job'); if (target) target.textContent = String(error); }
  });
  for (const button of Array.from(content.querySelectorAll<HTMLButtonElement>('[data-local-action]'))) button.addEventListener('click', async () => {
    try { await postJson('/workbench/local', { action: button.dataset.localAction, ref: value('local-ref'), target: value('local-target'), backupDir: value('local-backup') }); await poll(); }
    catch (error) { const target = viewerElement('local-job'); if (target) target.textContent = String(error); }
  });
  if (state.job?.state === 'running') window.setTimeout(() => void poll(), 2000);
}

async function activateSection(next: Section, queryPrefill = ''): Promise<void> {
  if (section === 'explore' && next !== 'explore' && exploreMode === 'graph' && renderer && visibleGraphProjection) {
    const positions: GraphPositions = {};
    renderer.getGraph().forEachNode((id, attributes) => { positions[id] = { x: attributes.x, y: attributes.y }; });
    suspendedGraph = { projection: visibleGraphProjection, positions, camera: renderer.getCamera().getState(), bounds: renderer.getCustomBBox() ?? renderer.getBBox(), intent: graphIntentSequence, investigation: investigationVisible ? activeInvestigation : false };
  }
  if (viewerConfig.graphDocument && (section === 'changes' || section === 'parity') && content.hasChildNodes()) {
    const head = document.createDocumentFragment(), body = document.createDocumentFragment();
    head.append(...Array.from(sectionHead.childNodes)); body.append(...Array.from(content.childNodes));
    retainedViews.set(section, { head, body, epoch: retainedViews.get(section)?.epoch ?? sectionEpoch });
  }
  const epoch = ++sectionEpoch;
  ++exploreSequence; explorePending = null;
  section = next;
  for (const button of navButtons) button.classList.toggle('active', button.dataset.section === section);
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-graph-view]'))) button.setAttribute('aria-pressed', String(button.dataset.graphView === section));
  stopGraphLayout(); graphResizeObserver?.disconnect(); graphResizeObserver = null;
  renderer?.kill(); renderer = null;
  if (!viewerElement('question-dock')) queryPanel.remove();
  content.replaceChildren();
  const retained = viewerConfig.graphDocument ? retainedViews.get(next) : undefined;
  if (retained) { sectionHead.replaceChildren(retained.head); content.append(retained.body); return; }
  try {
    if (section === 'overview') await renderOverview(epoch);
    else if (section === 'explore') await loadExplore(epoch);
    else if (section === 'semantics') await renderSemantics(epoch);
    else if (section === 'parity') await renderParity(epoch);
    else if (section === 'query') await renderQuery(epoch, queryPrefill);
    else if (section === 'sources') await renderSources(epoch);
    else if (section === 'local') await renderLocal(epoch);
    else await renderChanges(epoch);
  } catch (error) {
    if (!sectionIsCurrent(epoch, next)) return;
    setHead();
    content.innerHTML = `<div class="card"><h3>Workbench error</h3><p class="status-bad">${esc(error instanceof Error ? error.message : String(error))}</p></div>`;
  }
}

// Account Workbench keeps source navigation and graph investigation in the same surface.
if (viewerElement('question-dock')) {
  const inspector = document.querySelector<HTMLElement>('.inspector')!;
  const dock = viewerElement('question-dock')!, shell = document.querySelector<HTMLElement>('.shell')!;
  let layoutReady = false, lastLayout = '', layoutTimer: number | undefined;
  let dockApi!: DockviewApi;
  let ensureGraph = () => {};
  const documentKinds = new Map<string, boolean>();
  const documentSnapshots = new Map<string, string | null>();
  const changedSnapshots = new Set<string>();
  let contextStatus: HTMLElement | null = null;
  let primaryGraphId: string | null = null;
  let disposePrimaryGraph: (() => void) | undefined;
  const graphIdForPanel = (panelId: string) => panelId === 'pane:graph' ? primaryGraphId : panelId.startsWith('document:') ? panelId.slice(9) : null;
  const graphPanelId = (graphId: string) => primaryGraphId === graphId && dockApi.getPanel('pane:graph') ? 'pane:graph' : 'document:' + graphId;
  const sharedPanes = new Map<string, HTMLElement>();
  const sharedPaneStyles = new Map<string, string>();
  const sharedHosts = new Map<string, { styles: HTMLStyleElement; surface: HTMLElement }>();
  const sharedOwners = new Map<string, string>();
  let sharedPanelsInitialized = false;
  let lastGraphPanelId = '';
  let legacySizingPending = false;
  const compactMedia = window.matchMedia('(max-width: 720px)');
  let compact = compactMedia.matches;
  let wideGroups: { ids: string[]; active: string | undefined; x: number; y: number; width: number; height: number }[] = [];
  let lastWideGroups: typeof wideGroups = [];
  let resizeVersion = 0;
  let changingCompact = false;
  const afterWideResize = (apply: () => void) => {
    let frames = 0; const version = resizeVersion;
    const wait = () => {
      if (compact || version !== resizeVersion) return;
      if (host.clientWidth > 720 && Math.abs(dockApi.width - host.clientWidth) < 2) { apply(); return; }
      if (++frames < 120) requestAnimationFrame(wait);
    };
    requestAnimationFrame(wait);
  };
  type Placement = { peers: string[]; anchors: { id: string; position: 'left' | 'right' | 'top' | 'bottom' }[]; width: number; height: number };
  let placements: Record<string, Placement> = {};
  const layouts: { compact?: ReturnType<DockviewApi['toJSON']>; wide?: ReturnType<DockviewApi['toJSON']>; shell?: ReturnType<DockviewApi['toJSON']> } = {};
  const layoutKey = () => viewerConfig.shellOnly ? 'shell' : compact ? 'compact' : 'wide';
  let layoutGraphIdentity = '';
  // Persist placement identities only. In particular, do not serialize a
  // panel's component parameters or its live investigation state.
  const rememberPlacements = () => {
    if (!viewerConfig.shellOnly || !layoutReady || compact || compactMedia.matches !== compact) return;
    const groups = dockApi.groups.map(group => {
      const rect = group.model.tabsListElement.getBoundingClientRect();
      return { group, ids: group.panels.map(panel => panel.id), x: rect.x + group.width / 2, y: rect.y + group.height / 2 };
    });
    const open = new Set(dockApi.panels.map(panel => panel.id));
    lastWideGroups = groups.map(current => ({ ids: current.ids, active: current.group.activePanel?.id, x: current.x - current.group.width / 2, y: current.y - current.group.height / 2, width: current.group.width, height: current.group.height }));
    for (const current of groups) {
      const anchors = groups.filter(other => other !== current).sort((a, b) => Math.hypot(current.x - a.x, current.y - a.y) - Math.hypot(current.x - b.x, current.y - b.y)).flatMap(other => {
        const dx = current.x - other.x, dy = current.y - other.y;
        const position: Placement['anchors'][number]['position'] = Math.abs(dx) >= Math.abs(dy) ? dx < 0 ? 'left' : 'right' : dy < 0 ? 'top' : 'bottom';
        return other.ids.map(id => ({ id, position }));
      });
      for (const id of current.ids) {
        const absent = (placements[id]?.peers ?? []).filter(peer => !open.has(peer));
        placements[id] = { peers: [...new Set([...current.ids.filter(peer => peer !== id), ...absent])], anchors, width: current.group.width, height: current.group.height };
      }
    }
  };
  const restorePlacement = (id: string) => {
    if (!viewerConfig.shellOnly || compact) return;
    const placement = placements[id], panel = dockApi.getPanel(id);
    if (!placement || !panel) return;
    const currentId = (savedId: string) => savedId.startsWith('pane:') ? 'pane:' + savedId.slice(savedId.lastIndexOf(':') + 1) : savedId;
    const peer = placement.peers.map(peerId => dockApi.getPanel(currentId(peerId))).find(item => item && item.id !== id);
    if (peer) {
      if (panel.group !== peer.group) panel.api.moveTo({ group: peer.group, position: 'center' });
      return;
    }
    const anchor = placement.anchors.map(item => ({ panel: dockApi.getPanel(currentId(item.id)), position: item.position })).find(item => item.panel && item.panel.id !== id);
    if (!anchor?.panel) return;
    panel.api.moveTo({ group: anchor.panel.group, position: anchor.position });
    const group = panel.group;
    afterWideResize(() => {
      if (dockApi.getPanel(id) !== panel || panel.group !== group) return;
      if ((anchor.position === 'left' || anchor.position === 'right') && Number.isFinite(placement.width) && placement.width >= 100) group.api.setSize({ width: placement.width });
      if ((anchor.position === 'top' || anchor.position === 'bottom') && Number.isFinite(placement.height) && placement.height >= 100) group.api.setSize({ height: placement.height });
    });
  };
  const persistentLayout = (layout: ReturnType<DockviewApi['toJSON']>) => {
    if (!viewerConfig.shellOnly) return layout;
    const copy = structuredClone(layout) as any;
    // A shell can restore only its durable, graph-independent panels. Older
    // viewers saved graph/inspector/questions as standalone panels; those
    // placeholders do not own the current graph document or shared panes.
    const removed = new Set(Object.keys(copy.panels ?? {}).filter(id => !['home', 'graphs', 'activity', 'pane:graph', 'pane:files', 'pane:inspector', 'pane:questions'].includes(id)));
    for (const id of removed) delete copy.panels[id];
    const prune = (node: any): any => {
      if (!node) return null;
      if (node.type === 'leaf') {
        node.data.views = (node.data.views ?? []).filter((id: string) => !removed.has(id));
        if (!node.data.views.length) return null;
        if (!node.data.views.includes(node.data.activeView)) node.data.activeView = node.data.views[0];
      } else if (node.type === 'branch') {
        node.data = (node.data ?? []).map(prune).filter(Boolean);
        if (!node.data.length) return null;
      }
      return node;
    };
    copy.grid.root = prune(copy.grid.root);
    if (!copy.grid.root) return undefined;
    delete copy.activeGroup;
    return copy as ReturnType<DockviewApi['toJSON']>;
  };
  const saveLayout = () => {
    if (!layoutReady || !dockApi) return;
    const layoutValue = persistentLayout(dockApi.toJSON());
    if (layoutValue) layouts[layoutKey()] = layoutValue;
    else delete layouts[layoutKey()];
    if (!viewerConfig.shellOnly) layoutGraphIdentity = viewerConfig.accountGraphId || viewerConfig.graphId || '';
    const layout = { layouts, graphIdentity: layoutGraphIdentity, ...(viewerConfig.shellOnly ? { placements, ...(legacySizingPending ? { legacySizingPending: true } : {}) } : {}) };
    const next = JSON.stringify(layout); if (next === lastLayout) return; lastLayout = next;
    parent.postMessage({ type: 'di-layout', layout }, location.origin);
  };
  const filesPane = document.createElement('div'); filesPane.className = 'inspector-body di-file-tree'; filesPane.hidden = true;
  filesPane.hidden = false;
  const fileLanguage = (file: string) => {
    if (/\.(tsx?|jsx?)$/i.test(file)) return javascript({ typescript: /\.tsx?$/i.test(file), jsx: /\.[jt]sx$/i.test(file) });
    if (/\.py$/i.test(file)) return python();
    if (/\.html?$/i.test(file)) return html();
    if (/\.css$/i.test(file)) return css();
    return [];
  };
  const graphPane = document.querySelector<HTMLElement>('.workspace')!;
  const navigation = shell.querySelector<HTMLElement>('.nav')!;
  const sourcePane = document.createElement('section'); sourcePane.className = 'di-source-pane';
  const sourceEmpty = document.createElement('p'); sourceEmpty.className = 'muted'; sourceEmpty.textContent = 'Choose a file from File Tree.'; sourceEmpty.style.margin = '12px';
  sourcePane.append(sourceEmpty);
  const host = document.createElement('div'); host.className = 'dockview-theme-dark di-dockview';
  const style = document.createElement('style'); style.textContent = dockviewCss + `
    .shell{display:flex;flex-direction:column;min-width:0;min-height:0}.di-dockview{flex:1;min-height:0;width:100%}
    .di-dockview .workspace,.di-dockview .inspector,.di-source-pane{height:100%;width:100%;min-width:0;min-height:0;overflow:auto}
    .di-source-pane{display:flex;flex-direction:column;background:#090f18}
    .di-file-tree .nav-button{display:block;width:100%;padding:5px 8px;margin:1px 0;overflow-wrap:anywhere}.di-file-tree details{padding-left:12px}.di-file-tree summary{padding:5px 0;cursor:pointer}
    .di-dockview #question-dock{height:100%;max-height:none;resize:none;overflow:auto;padding:8px;background:#0b1420;container:question-panel / inline-size}
    .di-dockview #question-dock .query-box{grid-template-columns:minmax(0,1fr) minmax(90px,140px) auto;margin:0}
    .di-dockview #question-dock .query-box:has(#query-source[hidden]){grid-template-columns:minmax(0,1fr) auto}
    @container question-panel (max-width:440px){.di-dockview #question-dock .query-box,.di-dockview #question-dock .query-box:has(#query-source[hidden]){grid-template-columns:minmax(0,1fr) auto}.di-dockview #question-dock .query-box textarea{grid-column:1/-1}.di-dockview #question-dock .query-box label{min-width:0}.di-dockview #question-dock .query-box select{max-width:100%}}
    .di-dockview #question-dock button{background:#14243a;color:#dbe7f6;border:1px solid #334963;border-radius:5px;padding:5px 8px;cursor:pointer}
    .di-dockview .inspector{resize:none}
    .di-dockview #graphs-panel,.di-dockview #activity-panel,.di-dockview #workbench-home,.di-dockview #graph-setup{width:100%;height:100%;min-width:0;min-height:0;overflow:auto;box-sizing:border-box;padding:16px;background:#101824;color:#dbe7f6}
    .di-dockview #graphs-panel h2,.di-dockview #activity-panel h2{font-size:15px;margin:0 0 12px}.di-dockview #graphs-panel button,.di-dockview #activity-panel button,.di-dockview #workbench-home button,.di-dockview #graph-setup button,.di-graph-actions button{background:#14243a;color:#dbe7f6;border:1px solid #334963;border-radius:5px;padding:6px 9px;cursor:pointer}
    .di-dockview #graphs-panel [data-graph-settings],.di-dockview #graphs-panel [data-build-graph]{display:none}
    .di-graph-actions{display:flex;gap:6px;flex-wrap:wrap;padding:8px 10px;border-bottom:1px solid #26364d}.di-graph-actions button[aria-pressed="true"]{border-color:#75d6f5;background:#1b3850}.di-graph-manage{position:relative}.di-graph-manage summary{cursor:pointer;padding:5px 8px;border:1px solid #334963;border-radius:5px;background:#14243a}.di-graph-manage-menu{position:absolute;z-index:20;top:100%;left:0;display:grid;gap:5px;min-width:160px;padding:7px;background:#101b29;border:1px solid #334963;border-radius:5px;box-shadow:0 8px 24px #0008}
    .di-dockview .graph-more{display:inline-block;position:relative;vertical-align:middle}.di-dockview .graph-more summary{cursor:pointer;padding:6px 9px;color:#dbe7f6;border:1px solid #334963;border-radius:5px;background:#14243a}.di-dockview .graph-more button{display:block;margin-top:4px}.di-dockview .graph-item,.di-dockview .activity-entry{padding:10px 0;border-bottom:1px solid #33445a}.di-dockview .graph-meta,.di-dockview .build-state{display:grid;gap:3px;margin-top:6px;font-size:12px;color:#a8bbd0;overflow-wrap:anywhere}.di-dockview .home-summary,.di-dockview .home-actions{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}

    .di-dockview .workspace #content:has(.graph-shell){display:flex;flex-direction:column;overflow:hidden}
    .di-dockview .investigation-layout:has(.graph-shell){flex:1;min-height:0;align-items:stretch}
    .di-dockview #explore-result:has(.graph-shell){display:flex;flex-direction:column;min-height:0}
    .di-dockview .graph-shell{flex:1;height:auto;min-height:180px}
    .di-workbench-toolbar{display:flex;align-items:center;border-bottom:1px solid #26364d;background:#0c131e}.di-layout-toolbar{position:relative;padding:6px 10px}
    .di-layout-toolbar>summary{display:inline-block;cursor:pointer;color:#dbe7f6;font-size:12px;padding:6px 9px;border:1px solid #334963;border-radius:5px;background:#14243a}
    .di-layout-menu{position:absolute;z-index:21;top:100%;left:10px;display:grid;gap:6px;min-width:180px;padding:10px;background:#101b29;border:1px solid #334963;border-radius:6px;box-shadow:0 8px 24px #0008}
    .di-layout-toolbar button,.di-source-pane .inspector-tabs button{font-size:12px;color:#dbe7f6;background:#14243a;border:1px solid #334963;border-radius:5px;padding:6px 9px;cursor:pointer}
    .di-layout-toolbar details{position:relative;color:#dbe7f6;font-size:12px}.di-layout-toolbar summary{cursor:pointer;padding:6px 9px;border:1px solid #334963;border-radius:5px;background:#14243a}
    .di-move-controls{position:absolute;z-index:20;left:0;min-width:220px;display:grid;gap:8px;padding:12px;background:#101b29;border:1px solid #334963;border-radius:6px;box-shadow:0 8px 24px #0008}
    .di-move-controls label{display:grid;gap:4px}.di-move-controls select{background:#0d1624;color:#edf4ff;border:1px solid #334963;border-radius:5px;padding:6px}
    .di-source-pane button[aria-current="true"]{border-color:#75d6f5;background:#1b3850}
  `; document.head.append(style);
  if (viewerConfig.accountGraphId) {
    const actions = document.createElement('div'); actions.className = 'di-graph-actions'; actions.setAttribute('aria-label', 'Graph actions');
    for (const [label, target] of [['Graph', 'explore'], ['Changes', 'changes'], ['Parity', 'parity'], ['Sources', 'sources']] as const) {
      const control = document.createElement('button'); control.type = 'button'; control.textContent = label;
      control.dataset.graphView = target; control.setAttribute('aria-pressed', String(section === target));
      control.onclick = () => void activateSection(target); actions.append(control);
    }
    const manage = document.createElement('details'); manage.className = 'di-graph-manage';
    const manageLabel = document.createElement('summary'); manageLabel.textContent = 'Snapshot & settings';
    const manageMenu = document.createElement('div'); manageMenu.className = 'di-graph-manage-menu';
    manage.append(manageLabel, manageMenu); actions.append(manage);
    for (const [label, attribute] of [['Settings', 'data-graph-settings'], ['Build snapshot', 'data-build-graph']] as const) {
      const control = document.createElement('button'); control.type = 'button'; control.textContent = label;
      control.onclick = () => { manage.open = false; try { const list = parent.document.getElementById('graphs') ?? viewerElement('graphs'); const matching = Array.from(list?.querySelectorAll<HTMLButtonElement>(`[${attribute}]`) ?? []).find(item => item.getAttribute(attribute) === viewerConfig.accountGraphId); matching?.click(); } catch { /* The account shell owns graph settings and build actions. */ } };
      manageMenu.append(control);
    }
    graphPane.prepend(actions);
  }
  const parkedPanels = document.createElement('div'); parkedPanels.hidden = true;
  const panes: Record<string, HTMLElement> = { graph: graphPane, questions: dock, inspector, files: filesPane, source: sourcePane };
  if (viewerConfig.graphDocument) window.__DI_SHARED_PANES__ = { questions: dock, inspector, files: filesPane };
  if (viewerConfig.graphDocument) {
    // A graph document owns its investigation, not a second Workbench dock.
    // Its shared panes are mounted by the parent Workbench as real tabs.
    shell.classList.add('di-dockview');
    shell.replaceChildren(graphPane, parkedPanels);
    parkedPanels.append(dock, inspector, filesPane);
    document.addEventListener('di-show-questions', () => parent.postMessage({ type: 'di-show-shared-pane', kind: 'questions' }, location.origin));
    window.addEventListener('message', event => {
      if (event.origin === location.origin && event.source === parent && event.data?.type === 'di-load-shared-files') document.dispatchEvent(new Event('di-load-files'));
    });
  } else {
  shell.replaceChildren(navigation, host, parkedPanels);
  if (parent !== window) {
    try {
      for (const [id, elementId] of [['graphs', 'graphs-panel'], ['activity', 'activity-panel'], ['home', 'workbench-home'], ['setup', 'graph-setup']] as const) {
        const element = parent.document.getElementById(elementId); if (element) { panes[id] = element; parkedPanels.append(element); }
      }
    } catch { /* Standalone or cross-origin viewers use their own panes. */ }
  }

  const emptyGraph = document.createElement('section');
  emptyGraph.style.cssText = 'height:100%;width:100%;min-height:0;background:#090f18;color:#a8b8ca;font:13px/1.5 system-ui,sans-serif';
  const showEmptyGraph = () => { emptyGraph.textContent = 'Open a graph from Graph Library.'; emptyGraph.style.padding = '20px'; };
  showEmptyGraph();
  const ensureEmptyGraph = (activate = false) => {
    const current = graphIdForPanel(lastGraphPanelId) && dockApi.getPanel(lastGraphPanelId);
    if (activate && current) { current.api.setActive(); return current; }
    let panel = dockApi.getPanel('pane:graph');
    if (!panel) { const anchor = dockApi.getPanel('home') ?? dockApi.panels[0]; panel = dockApi.addPanel({ id: 'pane:graph', component: 'empty-graph', title: 'Graph', renderer: 'always', ...(anchor ? { position: { referencePanel: anchor.id, direction: 'within' } } : {}) }); restorePlacement('pane:graph'); }
    if (activate) panel.api.setActive();
    return panel;
  };
  const makeGraphView = (graphId: string, name: string, panelId: string, snapshotId?: string) => {
    const element = document.createElement('section'); element.style.cssText = 'height:100%;width:100%;min-height:0;background:#090f18';
    const status = document.createElement('div'); status.className = 'di-graph-loading'; status.setAttribute('role', 'status');
    status.style.cssText = 'padding:20px;color:#a8b8ca;font:13px/1.5 system-ui,sans-serif';
    const frame = document.createElement('iframe'); frame.className = 'di-graph-document'; frame.hidden = true;
    frame.style.cssText = 'border:0;width:100%;height:100%;display:block;background:#090f18'; frame.dataset.documentPanel = panelId; frame.title = 'Graph ' + name;
    element.append(status, frame);
    const url = '/account/graph?embedded=1&document=1&id=' + encodeURIComponent(graphId);
    const open = () => {
      status.hidden = false; status.textContent = 'Opening ' + name + '…'; frame.hidden = true;
      if (!snapshotId) { frame.src = url; return; }
      const generation = newWorkbenchSessionId(), sequence = ++workbenchSessionSequence;
      void fetch('/account/workspace', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'select-graph-session', slot: workbenchSessionSlot, generation, sequence, graphId, snapshotGraphId: snapshotId }) }).then(async response => {
        if (!response.ok) throw new Error('Could not select this saved graph');
        if (sequence !== workbenchSessionSequence) return;
        frame.src = url + '&sessionSlot=' + encodeURIComponent(workbenchSessionSlot) + '&sessionGeneration=' + encodeURIComponent(generation);
      }).catch(() => { if (sequence === workbenchSessionSequence) { status.textContent = 'Could not open this graph. '; const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry'; retry.onclick = open; status.append(retry); } });
    };
    frame.addEventListener('load', () => {
      try {
        if (frame.contentWindow?.location.pathname !== '/account/graph') return;
        if (frame.contentWindow.__DEVINT_VIEWER__?.accountGraphId === graphId) { frame.contentWindow.addEventListener('focus', () => dockApi.getPanel(panelId)?.api.setActive()); return; }
      } catch { /* The graph document could not be read. */ }
      status.textContent = 'Could not open this graph. '; const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry'; retry.onclick = open; status.append(retry);
    });
    return { element, open, dispose: () => { frame.src = 'about:blank'; } };
  };
  const makeSetupView = (graphId: string, name: string, summary: unknown, destination: unknown) => {
    const element = document.createElement('section'); element.className = 'di-graph-setup';
    element.style.cssText = 'padding:24px;overflow:auto;height:100%;background:#101824;color:#dbe7f6';
    const title = document.createElement('h1'); title.textContent = name;
    const detail = document.createElement('p'); detail.textContent = String(summary || 'Graph setup saved. No snapshot has been built yet.');
    const place = document.createElement('p'); place.textContent = String(destination || ''); element.append(title, detail, place);
    for (const [label, action] of [['Build snapshot', 'build'], ['Edit settings', 'edit']] as const) {
      const control = document.createElement('button'); control.type = 'button'; control.textContent = label;
      control.style.cssText = 'padding:8px;margin-right:8px;color:#dbe7f6;background:#14243a;border:1px solid #334963;border-radius:5px';
      control.onclick = () => parent.postMessage({ type: 'di-graph-action', action, graphId }, location.origin); element.append(control);
    }
    return element;
  };
  dockApi = createDockview(host, { createComponent: ({ name }) => {
    if (name === 'empty-graph') return { element: emptyGraph, init: () => {}, dispose: () => { parkedPanels.append(emptyGraph); } };
    if (name === 'shared-graph-pane') {
      const wrapper = document.createElement('div'); wrapper.style.cssText = 'height:100%;width:100%;min-width:0;min-height:0;overflow:auto';
      const shadow = wrapper.attachShadow({ mode: 'open' });
      const styles = document.createElement('style');
      const surface = document.createElement('div'); surface.className = 'di-dockview'; surface.style.cssText = 'height:100%;width:100%;min-width:0;min-height:0';
      shadow.append(styles, surface);
      return { element: wrapper, init: ({ params }) => {
        const kind = typeof params.kind === 'string' ? params.kind : '';
        sharedHosts.set(kind, { styles, surface });
        const key = 'pane:' + (sharedOwners.get(kind) ?? '') + ':' + kind;
        styles.textContent = sharedPaneStyles.get(key) ?? '';
        const pane = sharedPanes.get(key); if (pane) surface.append(pane); else showEmptyPane(kind, surface);
      }, dispose: () => { for (const child of Array.from(surface.children)) parkedPanels.append(child); for (const [kind, current] of sharedHosts) if (current.surface === surface) sharedHosts.delete(kind); } };
    }
    if (name === 'graph-document' || name === 'graph-setup-document') {
      const element = document.createElement('section'); element.style.cssText = 'height:100%;width:100%;min-height:0';
      let dispose: (() => void) | undefined;
      return { element, init: ({ params }) => {
        const graphId = typeof params.graphId === 'string' ? params.graphId : '', graphName = String(params.name || 'Graph');
        if (name === 'graph-document') { const view = makeGraphView(graphId, graphName, 'document:' + graphId); element.append(view.element); dispose = view.dispose; view.open(); }
        else element.append(makeSetupView(graphId, graphName, params.summary, params.destination));
      }, dispose: () => dispose?.() };
    }
    if (name === 'source-file') {
      const element = document.createElement('section'); element.className = 'di-source-pane';
      const status = document.createElement('div'); status.setAttribute('role', 'status'); status.style.padding = '8px';
      const editorHost = document.createElement('div'); editorHost.style.cssText = 'flex:1;min-height:0;overflow:auto';
      element.append(status, editorHost);
      let editor: EditorView | undefined, disposed = false;
      return {
        element,
        init: ({ params }) => {
          const file = typeof params.file === 'string' ? params.file : '';
          const graphId = typeof params.graphId === 'string' ? params.graphId : viewerConfig.graphId;
          const revision = typeof params.revision === 'string' ? params.revision : undefined;
          const accountGraphId = typeof params.accountGraphId === 'string' ? params.accountGraphId : undefined;
          const snapshotGraphId = typeof params.snapshotGraphId === 'string' ? params.snapshotGraphId : undefined;
          if (!file) { status.textContent = 'Source file is unavailable.'; return; }
          if (viewerConfig.shellOnly && (!accountGraphId || !snapshotGraphId || !graphId)) { status.textContent = 'The source snapshot context is unavailable. Reopen the file from its graph.'; return; }
          const load = async () => {
            status.textContent = 'Loading ' + file + '…';
            try {
              const progress = (message: string) => { if (!disposed) status.textContent = `${file}: ${message}`; };
              const query = new URLSearchParams({ file, ...(graphId ? { graphId } : {}) });
              const result = viewerConfig.shellOnly
                ? await accountInvestigation({ path: '/workbench/source', method: 'GET', query: query.toString() }, progress, undefined, { accountGraphId: accountGraphId!, snapshotGraphId: snapshotGraphId! })
                : await getJson('/workbench/source', query, progress);
              if (disposed) return;
              if (result.file !== file || (graphId && result.graphId !== graphId) || (revision && result.revision !== revision)) throw new Error('Source identity does not match the selected file and graph. Reopen the graph and try again.');
              status.textContent = `${result.file} · ${result.revision ? 'revision ' + result.revision : 'working source snapshot'} · Read only`;
              editor?.destroy(); editorHost.replaceChildren();
              editor = new EditorView({ parent: editorHost, state: EditorState.create({ doc: result.content, extensions: [basicSetup, oneDark, fileLanguage(file), EditorState.readOnly.of(true), EditorView.editable.of(false)] }) });
            } catch (error) {
              if (disposed) return;
              status.textContent = error instanceof Error ? error.message : String(error);
              const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry'; retry.onclick = () => void load(); status.append(' ', retry);
            }
          };
          void load();
        },
        dispose: () => { disposed = true; editor?.destroy(); },
      };
    }
    const element = panes[name]; if (!element) throw new Error('Unknown workspace panel');
    return { element, init: () => {} };
  } });
  const addPanel = (id: string, placement?: 'left' | 'right' | 'above' | 'below' | 'within', size?: number) => {
    const existing = dockApi.getPanel(id); if (existing) { existing.api.setActive(); return; }
    const titles: Record<string, string> = { graph: viewerConfig.graphName || 'Graph', questions: 'Questions', inspector: 'Inspector', files: 'File Tree', source: 'Source', graphs: 'Graph Library', activity: 'Activity', home: 'Home', setup: panes.setup?.dataset.title || 'Graph' };
    const graphWidth = dockApi.getPanel('graph')?.group.api.width ?? host.clientWidth;
    // Dockview may take space from neighboring groups as well as the reference
    // group. Keep Source in the graph group unless the whole row has room for
    // Graph, Source and Inspector together.
    const sourceAsTab = id === 'source' && (host.clientWidth < 1600 || graphWidth < 1000);
    const anchor = (id === 'files' ? dockApi.getPanel('graphs') : undefined) ?? dockApi.getPanel('pane:graph') ?? dockApi.getPanel('graph') ?? dockApi.getPanel('home');
    const direction = placement ?? (id === 'graphs' ? 'left' : id === 'activity' ? 'below' : id === 'home' || id === 'setup' ? 'within' : (compact && (id === 'inspector' || id === 'source')) || sourceAsTab ? 'within' : (id === 'questions' ? 'below' : 'right'));
    const savedSize = Number.isFinite(size) && size! >= 100 ? size! : undefined;
    const sourceWidth = Math.min(460, Math.max(300, Math.floor(graphWidth * .48)));
    const panel = dockApi.addPanel({ id, component: id, title: titles[id] ?? id, renderer: 'always', ...(direction === 'within' ? {} : id === 'questions' ? { initialHeight: savedSize ?? 220 } : id === 'graphs' ? { initialWidth: savedSize ?? 240 } : id === 'inspector' ? { initialWidth: savedSize ?? 280 } : id === 'source' ? { initialWidth: sourceWidth } : {}), ...(!anchor || id === anchor.id ? {} : { position: { referencePanel: anchor.id, direction } }) });
    if (viewerConfig.shellOnly) restorePlacement(id);
    if (id === 'files') requestAnimationFrame(() => document.dispatchEvent(new Event('di-load-files')));
    if (direction !== 'within' && id !== 'graph') requestAnimationFrame(() => {
      if (dockApi.getPanel(id) !== panel) return;
      if (id === 'questions') panel.group.api.setSize({ height: savedSize ?? 220 });
      else panel.group.api.setSize({ width: savedSize ?? (id === 'graphs' ? 240 : id === 'source' ? sourceWidth : 280) });
    });
  };
  type SharedKind = 'files' | 'inspector' | 'questions';
  const sharedLabel = (kind: SharedKind) => kind === 'files' ? 'File Tree' : kind === 'inspector' ? 'Inspector' : 'Questions';
  function showEmptyPane(kind: string, surface: HTMLElement) {
    const message = document.createElement('p');
    message.textContent = kind === 'files' ? 'Open a graph to browse its files.' : kind === 'inspector' ? 'Open a graph and select an item to inspect it.' : 'Open a graph to ask questions.';
    message.style.cssText = 'margin:16px;color:#a8b8ca;font:13px/1.5 system-ui,sans-serif';
    const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open Graph Library';
    open.style.cssText = 'margin:0 16px;padding:6px 9px;color:#dbe7f6;background:#14243a;border:1px solid #334963;border-radius:5px;cursor:pointer';
    open.onclick = () => addPanel('graphs');
    surface.replaceChildren(message, open);
  }
  const clearSharedPanes = () => {
    for (const kind of ['files', 'inspector', 'questions'] as const) {
      sharedOwners.delete(kind);
      const current = sharedHosts.get(kind);
      if (current) {
        for (const child of Array.from(current.surface.children)) if ([...sharedPanes.values()].includes(child as HTMLElement)) parkedPanels.append(child);
        current.styles.textContent = ''; showEmptyPane(kind, current.surface);
      }
      dockApi.getPanel('pane:' + kind)?.api.setTitle(sharedLabel(kind));
    }
  };
  const ensureSharedPane = (kind: SharedKind, activate = false) => {
    const id = 'pane:' + kind, existing = dockApi.getPanel(id);
    if (existing) { if (activate) existing.api.setActive(); return; }
    const library = dockApi.getPanel('graphs'), inspectorPanel = dockApi.getPanel('pane:inspector');
    const anchor = (kind === 'files' && library ? library : kind === 'questions' && inspectorPanel ? inspectorPanel : dockApi.getPanel('pane:graph') ?? dockApi.getPanel('home')) ?? dockApi.panels[0];
    const direction = compact || (kind === 'files' && library) || (kind === 'questions' && inspectorPanel) ? 'within' : kind === 'questions' ? 'below' : kind === 'inspector' ? 'right' : 'left';
    dockApi.addPanel({ id, component: 'shared-graph-pane', title: sharedLabel(kind), renderer: 'always', params: { kind }, ...(direction === 'right' ? { initialWidth: 280 } : direction === 'below' ? { initialHeight: 220 } : {}), ...(anchor ? { position: { referencePanel: anchor.id, direction } } : {}) });
    restorePlacement(id);
    if (activate) dockApi.getPanel(id)?.api.setActive();
  };
  const showSharedPane = (graphId: string, kind: 'files' | 'inspector' | 'questions', activate = true) => {
    const key = 'pane:' + graphId + ':' + kind, id = 'pane:' + kind, pane = sharedPanes.get(key), graph = dockApi.getPanel(graphPanelId(graphId));
    if (!pane || !graph) return;
    const graphName = graph.title || 'Graph';
    const label = sharedLabel(kind);
    sharedOwners.set(kind, graphId);
    const current = sharedHosts.get(kind);
    if (current && !current.surface.contains(pane)) {
      for (const child of Array.from(current.surface.children)) parkedPanels.append(child);
      current.styles.textContent = sharedPaneStyles.get(key) ?? ''; current.surface.append(pane);
    }
    const existing = dockApi.getPanel(id);
    if (existing) existing.api.setTitle(label + ' · ' + graphName);
    if (kind === 'files') {
      const frame = Array.from(host.querySelectorAll<HTMLIFrameElement>('iframe.di-graph-document')).find(item => item.dataset.documentPanel === graphPanelId(graphId));
      frame?.contentWindow?.postMessage({ type: 'di-load-shared-files' }, location.origin);
    }
    if (existing) { if (activate) existing.api.setActive(); return; }
    if (!placements[id] && placements[key]) placements[id] = placements[key]!;
    ensureSharedPane(kind, activate);
    dockApi.getPanel(id)?.api.setTitle(label + ' · ' + graphName);
  };
  const repairLegacyGraphSize = (graphId: string) => {
    if (!legacySizingPending || changingCompact || !sharedPanes.has('pane:' + graphId + ':files')) return;
    afterWideResize(() => {
      const graph = dockApi.getPanel(graphPanelId(graphId));
      if (!legacySizingPending || !graph || lastGraphPanelId !== graph.id) return;
      // Only repair an unusably narrow graph after migrating obsolete
      // placeholders. Normal user-arranged sizes remain untouched.
      const threshold = Math.min(400, host.clientWidth * .35);
      if (graph.group.width < threshold) {
        const library = dockApi.getPanel('graphs'), inspectorPanel = dockApi.getPanel('pane:inspector');
        const inspectorWidth = inspectorPanel?.group.width ?? 0;
        if (library && library.group !== graph.group && library.group.width > host.clientWidth * .35) library.group.api.setSize({ width: Math.min(320, Math.max(240, Math.round(host.clientWidth * .22))) });
        if (graph.group.width < threshold) graph.group.api.setSize({ width: Math.max(400, Math.round(host.clientWidth * .45)) });
        if (inspectorPanel && inspectorPanel.group !== graph.group && inspectorPanel.group !== library?.group) {
          if (inspectorWidth >= 220 && Math.abs(inspectorPanel.group.width - inspectorWidth) > 2) inspectorPanel.group.api.setSize({ width: inspectorWidth });
          else if (inspectorPanel.group.width < 220) inspectorPanel.group.api.setSize({ width: 260 });
        }
      }
      legacySizingPending = false; rememberPlacements(); saveLayout();
    });
  };
  const resetLayout = () => {
    if (viewerConfig.shellOnly && layoutReady) { placements = {}; legacySizingPending = false; }
    // At intermediate widths, three fixed columns leave too little room for
    // the graph and its controls. Keep investigation alongside the graph on
    // wide screens and below it when the workbench has less horizontal room.
    const stackInspection = !compact && host.clientWidth > 720 && host.clientWidth < 1100;
    const documents = viewerConfig.shellOnly ? dockApi.panels.filter(panel => Boolean(graphIdForPanel(panel.id))) : [];
    if (documents.length) {
      // Reposition live documents rather than destroying their iframes and
      // abandoning their questions and graph state.
      const selectedId = dockApi.activePanel?.id;
      const anchor = dockApi.getPanel(lastGraphPanelId) ?? documents[0]!;
      for (const panel of dockApi.panels.filter(item => item.id !== anchor.id && (item.id.startsWith('document:') || item.id.startsWith('file:')))) if (panel.group !== anchor.group) panel.api.moveTo({ group: anchor.group, position: 'center' });
      const home = dockApi.getPanel('home');
      if (home && home.group !== anchor.group) home.api.moveTo({ group: anchor.group, position: 'center' });
      const library = dockApi.getPanel('graphs');
      if (library) library.api.moveTo({ group: anchor.group, position: compact ? 'center' : 'left' });
      const graphId = graphIdForPanel(lastGraphPanelId) || graphIdForPanel(anchor.id);
      for (const kind of ['files', 'inspector', 'questions'] as const) if (dockApi.getPanel('pane:' + kind) && graphId) showSharedPane(graphId, kind, false);
      const files = dockApi.getPanel('pane:files'), inspectorPanel = dockApi.getPanel('pane:inspector'), questions = dockApi.getPanel('pane:questions');
      if (files && library && files.group !== library.group) files.api.moveTo({ group: library.group, position: 'center' });
      else if (files && !library) files.api.moveTo({ group: anchor.group, position: compact ? 'center' : 'left' });
      const investigation = inspectorPanel ?? questions;
      if (investigation) investigation.api.moveTo({ group: anchor.group, position: compact ? 'center' : stackInspection ? 'bottom' : 'right' });
      if (questions && inspectorPanel && questions.group !== inspectorPanel.group) questions.api.moveTo({ group: inspectorPanel.group, position: 'center' });
      if (!compact) { (library ?? files)?.group.api.setSize({ width: 240 }); investigation?.group.api.setSize(stackInspection ? { height: 240 } : { width: 280 }); }
      (selectedId ? dockApi.getPanel(selectedId) : undefined)?.api.setActive();
      if (!selectedId || !dockApi.getPanel(selectedId)) anchor.api.setActive();
      return;
    }
    dockApi.clear();
    if (viewerConfig.shellOnly) {
      ensureEmptyGraph(); if (panes.graphs) addPanel('graphs', compact ? 'within' : 'left');
      for (const kind of ['files', 'inspector', 'questions'] as const) ensureSharedPane(kind);
      const graph = dockApi.getPanel('pane:graph'), inspectorPanel = dockApi.getPanel('pane:inspector');
      if (stackInspection && graph && inspectorPanel) {
        inspectorPanel.api.moveTo({ group: graph.group, position: 'bottom' });
        const questions = dockApi.getPanel('pane:questions');
        if (questions && questions.group !== inspectorPanel.group) questions.api.moveTo({ group: inspectorPanel.group, position: 'center' });
        inspectorPanel.group.api.setSize({ height: 240 });
      }
      graph?.api.setActive();
    }
    else { addPanel('graph'); addPanel('questions'); addPanel('inspector'); if (panes.graphs) { addPanel('graphs'); addPanel('files', 'within'); dockApi.getPanel('graphs')?.api.setActive(); } dockApi.getPanel('graph')?.api.setActive(); }
  };
  document.addEventListener('di-show-questions', () => addPanel('questions'));
  document.addEventListener('di-show-inspector', () => addPanel('inspector'));
  resetLayout();
  const layoutControls = document.createElement('details'); layoutControls.className = 'di-layout-toolbar';
  const layoutSummary = document.createElement('summary'); layoutSummary.textContent = 'Layout';
  const layoutMenu = document.createElement('div'); layoutMenu.className = 'di-layout-menu';
  layoutControls.append(layoutSummary, layoutMenu);
  for (const [label, action] of [...(panes.graphs ? [['Graph Library', () => addPanel('graphs')], ['Home', () => addPanel('home')], ['Activity', () => addPanel('activity')]] as const : []), ...(viewerConfig.shellOnly ? [['Graph', () => ensureEmptyGraph(true)]] as const : [['Graph', () => addPanel('graph')], ['Questions', () => addPanel('questions')], ['Inspector', () => addPanel('inspector')], ['File Tree', () => addPanel('files', 'within')]] as const), ['Arrange for investigation', resetLayout] as const]) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = label; button.onclick = () => { action(); layoutControls.open = false; }; layoutMenu.append(button);
  }
  if (viewerConfig.shellOnly) for (const [label, id] of [['File Tree', 'files'], ['Inspector', 'inspector'], ['Questions', 'questions']] as const) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
    button.onclick = () => { const graphId = graphIdForPanel(lastGraphPanelId); if (graphId) showSharedPane(graphId, id); else ensureSharedPane(id, true); layoutControls.open = false; }; layoutMenu.append(button);
  }
  const moveMenu = document.createElement('details');
  moveMenu.innerHTML = '<summary>Arrange tabs</summary><div class="di-move-controls"><label>Tab<select aria-label="Tab to move"></select></label><label>Relative to<select aria-label="Destination tab"></select></label><label>Position<select aria-label="Position"><option value="left">Left</option><option value="right">Right</option><option value="top">Above</option><option value="bottom">Below</option><option value="center">In the same panel</option></select></label><button type="button" data-action="move">Move</button><button type="button" data-action="close">Close selected tab</button><span role="status"></span></div>';
  const moving = moveMenu.querySelector<HTMLSelectElement>('[aria-label="Tab to move"]')!;
  const destination = moveMenu.querySelector<HTMLSelectElement>('[aria-label="Destination tab"]')!;
  const updateMoveChoices = () => {
    const current = moving.value, target = destination.value;
    moving.replaceChildren(); destination.replaceChildren();
    for (const panel of dockApi.panels) {
      const label = panel.title || panel.id;
      moving.add(new Option(label, panel.id)); destination.add(new Option(label, panel.id));
    }
    if (dockApi.getPanel(current)) moving.value = current;
    if (dockApi.getPanel(target)) destination.value = target;
    else if (dockApi.getPanel('graph')) destination.value = 'graph';
  };
  moveMenu.addEventListener('toggle', () => { if (moveMenu.open) updateMoveChoices(); });
  moveMenu.querySelector<HTMLButtonElement>('[data-action="move"]')!.onclick = () => {
    const position = moveMenu.querySelector<HTMLSelectElement>('[aria-label="Position"]')!.value as 'left' | 'right' | 'top' | 'bottom' | 'center';
    const panel = dockApi.getPanel(moving.value), target = dockApi.getPanel(destination.value);
    const status = moveMenu.querySelector('[role="status"]')!;
    if (!panel || !target || panel.id === target.id) { status.textContent = 'Choose two different tabs.'; return; }
    panel.api.moveTo({ group: target.group, position }); panel.api.setActive(); rememberPlacements(); status.textContent = 'Tab moved.';
  };
  moveMenu.querySelector<HTMLButtonElement>('[data-action="close"]')!.onclick = () => {
    const id = moving.value, panel = dockApi.getPanel(id);
    const closed = Boolean(panel && (panel.api.close(), true));
    if (closed) { moveMenu.open = false; layoutSummary.focus(); }
    else moveMenu.querySelector('[role="status"]')!.textContent = 'Choose an open tab.';
  };
  layoutMenu.append(moveMenu);
  if (viewerConfig.shellOnly) {
    const toolbar = document.createElement('div'); toolbar.className = 'di-workbench-toolbar';
    contextStatus = document.createElement('span'); contextStatus.setAttribute('role', 'status'); contextStatus.style.cssText = 'color:#a8bbd0;font-size:12px'; contextStatus.textContent = 'No graph selected';
    toolbar.append(layoutControls, contextStatus); shell.prepend(toolbar);
  } else shell.prepend(layoutControls);
  // A tab can be closed immediately after a move, before the debounced save.
  // Capture its last placement while the tab still exists.
  dockApi.onWillMutateLayout(event => { if (event.kind === 'remove') rememberPlacements(); });
  dockApi.onDidMutateLayout(event => { if (event.kind === 'move' && event.origin === 'user') rememberPlacements(); });
  dockApi.onDidLayoutChange(() => {
    if (layoutReady && compactMedia.matches === compact) layouts[layoutKey()] = dockApi.toJSON();
    window.clearTimeout(layoutTimer); layoutTimer = window.setTimeout(() => { rememberPlacements(); saveLayout(); }, 700);
  });
  window.addEventListener('message', event => {
    if (event.origin !== location.origin) return;
    if (viewerConfig.shellOnly && event.data?.type === 'di-register-shared-panes') {
      const frame = Array.from(host.querySelectorAll<HTMLIFrameElement>('iframe.di-graph-document')).find(item => item.contentWindow === event.source);
      const config = frame?.contentWindow?.__DEVINT_VIEWER__, owned = frame?.contentWindow?.__DI_SHARED_PANES__;
      const graphId = config?.accountGraphId;
      if (!frame || !graphId || frame.dataset.documentPanel !== graphPanelId(graphId) || !owned) return;
      const expectedSnapshot = documentSnapshots.get(graphPanelId(graphId));
      if (expectedSnapshot && config.graphId !== expectedSnapshot) {
        const status = frame.parentElement?.querySelector<HTMLElement>('.di-graph-loading');
        if (status) status.textContent = 'The saved snapshot changed while opening. Refresh the project and reopen this graph.';
        return;
      }
      const status = frame.parentElement?.querySelector<HTMLElement>('.di-graph-loading');
      if (status) status.hidden = true;
      frame.hidden = false;
      const css = Array.from(frame.contentDocument?.head.querySelectorAll('style') ?? []).map(style => style.textContent ?? '').join('\n');
      for (const kind of ['files', 'inspector', 'questions'] as const) if (owned[kind]) { const key = 'pane:' + graphId + ':' + kind; sharedPanes.set(key, owned[kind]!); sharedPaneStyles.set(key, css); }
      if (lastGraphPanelId === graphPanelId(graphId)) {
        const active = dockApi.activePanel?.id;
        for (const kind of ['files', 'inspector', 'questions'] as const) if (!sharedPanelsInitialized || dockApi.getPanel('pane:' + kind)) showSharedPane(graphId, kind, false);
        sharedPanelsInitialized = true;
        if (active === graphPanelId(graphId)) dockApi.getPanel(active)?.api.setActive();
        repairLegacyGraphSize(graphId);
      }
      return;
    }
    if (viewerConfig.shellOnly && event.data?.type === 'di-show-shared-pane') {
      const frame = Array.from(host.querySelectorAll<HTMLIFrameElement>('iframe.di-graph-document')).find(item => item.contentWindow === event.source);
      const graphId = frame?.contentWindow?.__DEVINT_VIEWER__?.accountGraphId, kind = event.data.kind;
      if (frame && graphId && lastGraphPanelId === graphPanelId(graphId) && frame.dataset.documentPanel === graphPanelId(graphId) && (kind === 'files' || kind === 'inspector' || kind === 'questions')) showSharedPane(graphId, kind);
      return;
    }
    if (viewerConfig.shellOnly && event.data?.type === 'di-open-shared-file') {
      const frame = Array.from(host.querySelectorAll<HTMLIFrameElement>('iframe.di-graph-document')).find(item => item.contentWindow === event.source);
      const config = frame?.contentWindow?.__DEVINT_VIEWER__;
      const { file, graphId, revision } = event.data;
      if (!frame || !config?.accountGraphId || !config.graphId || typeof file !== 'string' || !file || typeof graphId !== 'string' || !graphId) return;
      if (frame.dataset.documentPanel !== graphPanelId(config.accountGraphId) || lastGraphPanelId !== graphPanelId(config.accountGraphId)) return;
      const id = 'file:' + encodeURIComponent(config.accountGraphId) + ':' + encodeURIComponent(graphId) + ':' + encodeURIComponent(file);
      const existing = dockApi.getPanel(id);
      if (existing) { existing.api.setActive(); return; }
      const anchor = dockApi.getPanel(graphPanelId(config.accountGraphId));
      const panel = dockApi.addPanel({ id, component: 'source-file', title: `${file.split('/').pop() || file} · ${dockApi.getPanel(graphPanelId(config.accountGraphId))?.title || 'Graph'} · ${graphId.slice(0, 8)}`, renderer: 'always', params: { file, graphId, revision: typeof revision === 'string' ? revision : undefined, accountGraphId: config.accountGraphId, snapshotGraphId: config.graphId }, ...(anchor ? { position: { referencePanel: anchor.id, direction: 'within' } } : {}) });
      restorePlacement(id);
      panel.api.setActive(); return;
    }
    if (event.source !== parent) return;
    if (viewerConfig.shellOnly && event.data?.type === 'di-clear-project') {
      clearWorkbenchGraphSession();
      lastGraphPanelId = ''; if (contextStatus) contextStatus.textContent = 'No graph selected'; clearSharedPanes();
      if (primaryGraphId) {
        for (const kind of ['files', 'inspector', 'questions'] as const) {
          const key = 'pane:' + primaryGraphId + ':' + kind;
          sharedPanes.get(key)?.remove(); sharedPanes.delete(key); sharedPaneStyles.delete(key);
        }
        disposePrimaryGraph?.(); disposePrimaryGraph = undefined; primaryGraphId = null;
        documentKinds.delete('pane:graph'); documentSnapshots.delete('pane:graph'); changedSnapshots.delete('pane:graph');
        showEmptyGraph(); dockApi.getPanel('pane:graph')?.api.setTitle('Graph');
      }
      for (const panel of [...dockApi.panels]) if (panel.id.startsWith('document:') || panel.id.startsWith('file:')) panel.api.close();
      addPanel('graphs'); return;
    }
    if (viewerConfig.shellOnly && event.data?.type === 'di-close-graph-document' && typeof event.data.graphId === 'string') {
      dockApi.getPanel(graphPanelId(event.data.graphId))?.api.close(); return;
    }
    if (viewerConfig.shellOnly && event.data?.type === 'di-open-graph-document') {
      const { graphId, name, built, snapshotGraphId, summary, destination } = event.data;
      if (typeof graphId !== 'string' || typeof name !== 'string') return;
      const id = 'pane:graph', current = dockApi.getPanel(id);
      if (current && primaryGraphId === graphId && documentKinds.get(id) === Boolean(built)) {
        if (documentSnapshots.get(id) !== (snapshotGraphId || null)) changedSnapshots.add(id); else changedSnapshots.delete(id);
        current.api.setTitle(name); current.api.setActive(); synchronizeGraph(id); return;
      }
      if (primaryGraphId) {
        clearWorkbenchGraphSession();
        const previousGraphId = primaryGraphId;
        if (lastGraphPanelId === id) clearSharedPanes();
        for (const kind of ['files', 'inspector', 'questions'] as const) {
          const key = 'pane:' + previousGraphId + ':' + kind;
          sharedPanes.get(key)?.remove(); sharedPanes.delete(key); sharedPaneStyles.delete(key);
        }
        disposePrimaryGraph?.(); disposePrimaryGraph = undefined; primaryGraphId = null;
        documentKinds.delete(id); documentSnapshots.delete(id); changedSnapshots.delete(id);
        showEmptyGraph(); current?.api.setTitle('Graph');
      }
      const primary = dockApi.getPanel('pane:graph') ?? ensureEmptyGraph();
      if (primary && !primaryGraphId) {
        primaryGraphId = graphId; documentKinds.set(primary.id, Boolean(built)); documentSnapshots.set(primary.id, typeof snapshotGraphId === 'string' ? snapshotGraphId : null);
        disposePrimaryGraph?.(); emptyGraph.style.padding = '0';
        if (built) { const view = makeGraphView(graphId, name, primary.id, typeof snapshotGraphId === 'string' ? snapshotGraphId : undefined); emptyGraph.replaceChildren(view.element); disposePrimaryGraph = view.dispose; view.open(); }
        else { emptyGraph.replaceChildren(makeSetupView(graphId, name, summary, destination)); disposePrimaryGraph = undefined; }
        primary.api.setTitle(name); primary.api.setActive(); synchronizeGraph(primary.id); return;
      }
      return;
    }
    if (event.data?.type === 'di-open-panel') { if (panes[event.data.id] && (!viewerConfig.shellOnly || ['home', 'graphs', 'activity', 'setup'].includes(event.data.id))) { addPanel(event.data.id); if (event.data.id === 'setup') dockApi.getPanel('setup')?.api.setTitle(panes.setup?.dataset.title || 'Graph'); } return; }
    if (event.data?.type !== 'di-layout') return;
    const savedLayouts = event.data.layout?.layouts;
    if (viewerConfig.shellOnly) {
      const oldPanels = savedLayouts?.shell?.panels;
      legacySizingPending = event.data.layout?.legacySizingPending === true || Boolean(oldPanels && ['graph', 'inspector', 'questions', 'files', 'source'].some(id => Object.hasOwn(oldPanels, id)));
    }
    if (viewerConfig.shellOnly && event.data.layout?.placements && typeof event.data.layout.placements === 'object') {
      placements = {};
      for (const [id, value] of Object.entries(event.data.layout.placements)) {
        const item = value as Placement;
        if (!item || !Array.isArray(item.peers) || !Array.isArray(item.anchors)) continue;
        placements[id] = { peers: item.peers.filter(peer => typeof peer === 'string'), anchors: item.anchors.filter(anchor => anchor && typeof anchor.id === 'string' && ['left', 'right', 'top', 'bottom'].includes(anchor.position)), width: item.width, height: item.height };
      }
    }
    layoutGraphIdentity = typeof event.data.layout?.graphIdentity === 'string' ? event.data.layout.graphIdentity : '';
    const differentGraph = !viewerConfig.shellOnly && layoutGraphIdentity !== (viewerConfig.accountGraphId || viewerConfig.graphId || '');
    if (savedLayouts && typeof savedLayouts === 'object') { layouts.compact = savedLayouts.compact; layouts.wide = savedLayouts.wide; layouts.shell = savedLayouts.shell; }
    if (viewerConfig.shellOnly && layouts.shell) {
      try { const clean = persistentLayout(layouts.shell); if (clean) layouts.shell = clean; else delete layouts.shell; }
      catch { delete layouts.shell; }
    }
    const saved = layouts[layoutKey()];
    if (saved && !JSON.stringify(saved).includes('graph-document') && !JSON.stringify(saved).includes('graph-setup-document')) { try { dockApi.fromJSON(saved); } catch { resetLayout(); } }
    else if (!savedLayouts && event.data.layout && typeof event.data.layout === 'object' && ('inspectorSide' in event.data.layout || 'questionPosition' in event.data.layout)) {
      const legacy = event.data.layout;
      if (viewerConfig.shellOnly) {
        const width = Number.isFinite(legacy.inspectorWidth) ? legacy.inspectorWidth : 280;
        const height = Number.isFinite(legacy.questionHeight) ? legacy.questionHeight : 220;
        placements['pane:inspector'] = { peers: [], anchors: [{ id: 'home', position: legacy.inspectorSide === 'left' ? 'left' : 'right' }], width, height };
        placements['pane:questions'] = { peers: [], anchors: [{ id: 'home', position: legacy.questionPosition === 'top' ? 'top' : 'bottom' }], width: 280, height };
      } else {
        dockApi.clear(); addPanel('graph');
        addPanel('questions', legacy.questionPosition === 'top' ? 'above' : 'below', legacy.questionHeight);
        if (legacy.inspectorOpen !== false) addPanel('inspector', legacy.inspectorSide === 'left' ? 'left' : 'right', legacy.inspectorWidth);
        dockApi.getPanel('graph')?.api.setActive();
      }
    }
    if (differentGraph) for (const panel of [...dockApi.panels]) if (panel.id.startsWith('file:')) panel.api.close();
    // Older layouts had one empty Source container with a second, private tab bar.
    // Files now restore as independent Dockview tabs; retire that empty container.
    dockApi.getPanel('source')?.api.close();
    // A setup tab is tied to the graph selected in this session. Its content
    // cannot be reconstructed from layout data alone; reopen it from Library.
    if (viewerConfig.shellOnly) dockApi.getPanel('setup')?.api.close();
    if (!viewerConfig.shellOnly && !dockApi.getPanel('graph')) addPanel('graph');
    if (viewerConfig.graphName) dockApi.getPanel('graph')?.api.setTitle(viewerConfig.graphName);
    if (panes.graphs && !dockApi.getPanel('graphs')) addPanel('graphs');
    if (viewerConfig.shellOnly && !dockApi.getPanel('pane:graph') && !Object.keys(saved?.panels ?? {}).some(id => id.startsWith('pane:'))) ensureEmptyGraph();
    if (viewerConfig.shellOnly && !primaryGraphId) {
      dockApi.getPanel('pane:graph')?.api.setTitle('Graph');
      clearSharedPanes();
    }
    if (viewerConfig.shellOnly && compact) {
      const anchor = dockApi.getPanel('pane:graph') ?? dockApi.getPanel('home') ?? dockApi.panels[0];
      if (anchor) for (const panel of [...dockApi.panels]) if (panel.group !== anchor.group) panel.api.moveTo({ group: anchor.group, position: 'center' });
    }
    requestAnimationFrame(() => { if (viewerConfig.shellOnly && !Object.keys(saved?.panels ?? {}).some(id => id.startsWith('pane:'))) for (const kind of ['files', 'inspector', 'questions'] as const) ensureSharedPane(kind); layoutReady = true; layouts[layoutKey()] = dockApi.toJSON(); if (viewerConfig.shellOnly) document.documentElement.classList.remove('di-shell-pending'); if (viewerConfig.shellOnly && legacySizingPending) saveLayout(); });
  });
  compactMedia.addEventListener('change', event => {
    ++resizeVersion;
    changingCompact = true;
    if (!layouts[layoutKey()]) layouts[layoutKey()] = dockApi.toJSON();
    if (viewerConfig.shellOnly && dockApi.panels.some(panel => Boolean(graphIdForPanel(panel.id)))) {
      const anchor = dockApi.panels.find(panel => Boolean(graphIdForPanel(panel.id)));
      const selected = dockApi.activePanel?.id;
      if (anchor && event.matches) {
        const currentGroups = dockApi.groups.map(group => {
          const rect = group.model.tabsListElement.getBoundingClientRect();
          const remembered = group.panels.map(panel => placements[panel.id]).find(Boolean);
          return { ids: group.panels.map(panel => panel.id), active: group.activePanel?.id, x: rect.x, y: rect.y, width: remembered?.width ?? group.width, height: remembered?.height ?? group.height };
        });
        wideGroups = lastWideGroups.length ? lastWideGroups.map(group => ({ ...group, ids: group.ids.filter(id => Boolean(dockApi.getPanel(id))) })).filter(group => group.ids.length) : currentGroups;
        for (const panel of [...dockApi.panels]) if (panel.group !== anchor.group) panel.api.moveTo({ group: anchor.group, position: 'center' });
      } else if (anchor && wideGroups.length) {
        const base = wideGroups.find(group => group.ids.includes(anchor.id));
        if (base) for (const saved of wideGroups.filter(group => group !== base)) {
          const first = saved.ids.map(id => dockApi.getPanel(id)).find(Boolean);
          if (!first) continue;
          const dx = saved.x + saved.width / 2 - (base.x + base.width / 2);
          const dy = saved.y + saved.height / 2 - (base.y + base.height / 2);
          first.api.moveTo({ group: anchor.group, position: Math.abs(dx) >= Math.abs(dy) ? dx < 0 ? 'left' : 'right' : dy < 0 ? 'top' : 'bottom' });
          for (const id of saved.ids) { const panel = dockApi.getPanel(id); if (panel && panel.group !== first.group) panel.api.moveTo({ group: first.group, position: 'center' }); }
        }
        const restoringGroups = wideGroups.slice();
        for (const saved of restoringGroups) if (saved.active) dockApi.getPanel(saved.active)?.api.setActive();
        // The media query can fire before Dockview has received the new size.
        // Restore group dimensions after that resize, without recreating tabs.
        afterWideResize(() => {
          if (compact || !base) return;
          for (const saved of restoringGroups.filter(group => group !== base)) {
            const panel = saved.ids.map(id => dockApi.getPanel(id)).find(Boolean); if (!panel) continue;
            const dx = saved.x + saved.width / 2 - (base.x + base.width / 2), dy = saved.y + saved.height / 2 - (base.y + base.height / 2);
            if (Math.abs(dx) >= Math.abs(dy)) panel.group.api.setSize({ width: saved.width }); else panel.group.api.setSize({ height: saved.height });
          }
        });
        wideGroups = [];
      } else if (anchor && !event.matches) {
        // A session can start narrow, without an in-memory wide layout to
        // expand. Reconstruct the saved wide placements only for open tabs.
        compact = false;
        layoutReady = false;
        resetLayout();
        layoutReady = true;
        for (const panel of [...dockApi.panels]) if (panel.id.startsWith('document:') || panel.id.startsWith('pane:') || panel.id.startsWith('file:')) restorePlacement(panel.id);
        afterWideResize(() => {
          if (compact) return;
          const library = dockApi.getPanel('graphs'), inspectorPanel = dockApi.getPanel('pane:inspector');
          if (library) library.group.api.setSize({ width: placements.graphs?.width ?? 240 });
          if (inspectorPanel && inspectorPanel.group !== library?.group) inspectorPanel.group.api.setSize({ width: placements['pane:inspector']?.width ?? 280 });
        });
      }
      compact = event.matches;
      if (selected) dockApi.getPanel(selected)?.api.setActive();
      changingCompact = false;
      if (!compact && graphIdForPanel(lastGraphPanelId)) repairLegacyGraphSize(graphIdForPanel(lastGraphPanelId)!);
      saveLayout(); return;
    }
    compact = event.matches; layoutReady = false;
    const saved = layouts[layoutKey()];
    if (saved) { try { dockApi.fromJSON(saved); } catch { resetLayout(); } } else resetLayout();
    if (!viewerConfig.shellOnly && !dockApi.getPanel('graph')) addPanel('graph');
    if (viewerConfig.graphName) dockApi.getPanel('graph')?.api.setTitle(viewerConfig.graphName);
    if (panes.graphs && !dockApi.getPanel('graphs')) addPanel('graphs');
    changingCompact = false;
    requestAnimationFrame(() => { layoutReady = true; saveLayout(); });
  });
  dockApi.onDidRemovePanel(panel => { queueMicrotask(() => {
    const removedGraphId = graphIdForPanel(panel.id);
    if (removedGraphId && panel.id === 'pane:graph' && !dockApi.getPanel(panel.id) && documentSnapshots.get(panel.id)) clearWorkbenchGraphSession();
    if (removedGraphId && !dockApi.getPanel(panel.id)) { documentKinds.delete(panel.id); documentSnapshots.delete(panel.id); changedSnapshots.delete(panel.id); }
    if (removedGraphId && !dockApi.getPanel(panel.id)) {
      if (panel.id === 'pane:graph') { disposePrimaryGraph?.(); disposePrimaryGraph = undefined; primaryGraphId = null; showEmptyGraph(); }
      const prefix = 'pane:' + removedGraphId + ':';
      for (const [key, pane] of sharedPanes) if (key.startsWith(prefix)) { pane.remove(); sharedPanes.delete(key); sharedPaneStyles.delete(key); }
      const current = dockApi.getPanel(lastGraphPanelId);
      const replacement = current && graphIdForPanel(current.id) && sharedPanes.has('pane:' + graphIdForPanel(current.id) + ':files') ? current : dockApi.panels.find(item => graphIdForPanel(item.id) && sharedPanes.has('pane:' + graphIdForPanel(item.id) + ':files'));
      if (replacement) {
        lastGraphPanelId = replacement.id; if (contextStatus) contextStatus.textContent = 'Graph: ' + (replacement.title || 'Graph');
        const replacementId = graphIdForPanel(replacement.id);
        if (replacementId) for (const kind of ['files', 'inspector', 'questions'] as const) if (dockApi.getPanel('pane:' + kind)) showSharedPane(replacementId, kind, false);
      } else {
        const loading = dockApi.panels.find(item => Boolean(graphIdForPanel(item.id)));
        lastGraphPanelId = loading?.id ?? '';
        if (!loading) { sharedPanelsInitialized = false; if (contextStatus) contextStatus.textContent = 'No graph selected'; clearSharedPanes(); }
      }
    }
    if (dockApi.getPanel(panel.id) || !panes[panel.id]) return;
    parkedPanels.append(panes[panel.id]!);
  }); });
  let synchronizingGraph = false;
  const synchronizeGraph = (owner: string) => {
    if (synchronizingGraph) return;
    const graphId = graphIdForPanel(owner), panel = dockApi.getPanel(owner);
    if (!graphId || !panel) return;
    lastGraphPanelId = owner; if (contextStatus) contextStatus.textContent = 'Graph: ' + (panel.title || 'Graph') + (changedSnapshots.has(owner) ? ' · earlier snapshot; close and reopen to view the latest' : '');
    synchronizingGraph = true;
    try {
      if (sharedPanes.has('pane:' + graphId + ':files')) {
        for (const kind of ['files', 'inspector', 'questions'] as const) if (!sharedPanelsInitialized || dockApi.getPanel('pane:' + kind)) showSharedPane(graphId, kind, false);
        sharedPanelsInitialized = true;
      } else clearSharedPanes();
    } finally { synchronizingGraph = false; }
    repairLegacyGraphSize(graphId);
  };
  dockApi.onDidActivePanelChange(event => { if (event.panel) synchronizeGraph(event.panel.id); });
  const showGraph = () => { addPanel('graph'); window.dispatchEvent(new Event('resize')); };
  ensureGraph = showGraph;
  for (const button of navButtons) button.addEventListener('click', showGraph);
  }
  const openFile = async (file: string, graphId = viewerConfig.graphId, revision?: string) => {
    if (!revision && graphId === viewerConfig.graphId) revision = viewerConfig.revision ?? undefined;
    if (viewerConfig.graphDocument && graphId) {
      parent.postMessage({ type: 'di-open-shared-file', file, graphId, revision }, location.origin);
      return;
    }
    const id = 'file:' + encodeURIComponent(graphId ?? '') + ':' + encodeURIComponent(file), existing = dockApi.getPanel(id);
    if (existing) { existing.api.setActive(); return; }
    ensureGraph();
    const panel = dockApi.addPanel({ id, component: 'source-file', params: { file, graphId, revision }, title: `${file.split('/').pop() ?? file} · ${String(graphId ?? 'source').slice(0, 8)}`, renderer: 'always', position: { referencePanel: 'graph', direction: 'within' } });
    panel.api.setActive();
  };
  document.addEventListener('di-open-source-file', event => {
    const detail = (event as CustomEvent<{ file?: unknown; graphId?: unknown; revision?: unknown }>).detail;
    if (typeof detail?.file === 'string' && detail.file && typeof detail.graphId === 'string') void openFile(detail.file, detail.graphId, typeof detail.revision === 'string' ? detail.revision : undefined);
  });
  let loaded = false, filesLoading = false;
  const loadFiles = async () => {
    if (loaded || filesLoading) return;
    filesLoading = true;
    filesPane.setAttribute('role', 'status');
    filesPane.textContent = 'Loading files…';
    try {
      const result = await getJson('/workbench/source', new URLSearchParams(), message => { filesPane.textContent = `Loading files: ${message}`; }); filesPane.removeAttribute('role'); filesPane.replaceChildren();
      const dirs = new Map<string, HTMLElement>(); dirs.set('', filesPane);
      for (const file of result.files as string[]) {
        const parts = file.split('/'); let parent = '', container: HTMLElement = filesPane;
        for (const part of parts.slice(0, -1)) {
          const key = parent ? parent + '/' + part : part;
          if (!dirs.has(key)) { const details = document.createElement('details'), summary = document.createElement('summary'); summary.textContent = part; details.append(summary); container.append(details); dirs.set(key, details); }
          container = dirs.get(key)!; parent = key;
        }
        const link = document.createElement('button'); link.type = 'button'; link.textContent = parts.at(-1) ?? file; link.title = file; link.className = 'nav-button'; link.onclick = () => void openFile(file); container.append(link);
      }
      loaded = true;
    } catch (error) {
      filesPane.textContent = `Could not load files: ${error instanceof Error ? error.message : String(error)} `;
      const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry'; retry.onclick = () => void loadFiles(); filesPane.append(retry);
    } finally { filesLoading = false; }
  };
  document.addEventListener('di-load-files', () => void loadFiles());
  if (!viewerConfig.graphDocument && dockApi.getPanel('files')) void loadFiles();
  if (viewerConfig.graphDocument) parent.postMessage({ type: 'di-register-shared-panes' }, location.origin);
}

for (const button of navButtons) button.addEventListener('click', () => void activateSection(button.dataset.section as Section));
projectSelect.addEventListener('change', () => { window.location.assign(`/workbench?project=${encodeURIComponent(projectSelect.value)}`); });
revisionForm.addEventListener('submit', event => { event.preventDefault(); const ref = revisionInput.value.trim(); if (!ref) return; window.location.assign(`/workbench?project=${encodeURIComponent(viewerConfig.project)}&ref=${encodeURIComponent(ref)}`); });
globalForm.addEventListener('submit', event => { event.preventDefault(); const value = globalInput.value.trim(); if (!value) return; void activateSection('query', value); });
document.addEventListener('keydown', event => { if (event.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA' && !(event.target instanceof Element && event.target.closest('.cm-editor'))) { event.preventDefault(); globalInput.focus(); } });

if (viewerConfig.machineBuild) {
  const status = viewerElement('machine-build-status');
  let awaitingGraph = false;
  const pollBuild = async (): Promise<void> => {
    if (!status) return;
    try {
      const build = await getJson('/workbench/graph-build', new URLSearchParams(viewerConfig.buildRevision ? { revision: viewerConfig.buildRevision } : {}));
      if (build.state === 'complete') {
        status.textContent = `Graph ready · ${String(build.revision).slice(0, 12)}`;
        if (awaitingGraph) { awaitingGraph = false; void activateSection(section); }
        return;
      }
      if (build.state === 'failed') {
        status.textContent = `Graph build failed: ${build.error ?? 'unknown error'} `;
        const retry = document.createElement('button'); retry.textContent = 'Retry';
        retry.addEventListener('click', async () => {
          try { const restarted = await postJson('/workbench/graph-build', {}); viewerConfig.buildRevision = restarted.revision; awaitingGraph = true; void pollBuild(); }
          catch (error) { status.textContent = String(error); }
        });
        status.append(retry); return;
      }
      if (build.state === 'not-built') {
        const restarted = await postJson('/workbench/graph-build', {});
        viewerConfig.buildRevision = restarted.revision;
        awaitingGraph = true; window.setTimeout(() => void pollBuild(), 2000); return;
      }
      awaitingGraph = true;
      const progress = build.progress;
      status.textContent = `Graph ${build.state} · ${String(progress?.stage ?? 'waiting').replaceAll('-', ' ')}${progress?.total !== undefined ? ` ${progress.completed}/${progress.total}` : ''}`;
      window.setTimeout(() => void pollBuild(), 2000);
    } catch (error) { status.textContent = `Graph status unavailable: ${String(error)}`; }
  };
  void pollBuild();
}
if (!viewerConfig.shellOnly) void activateSection(section);
