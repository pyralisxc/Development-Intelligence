import type { BuildJob } from './workspace.js';

/** A graph worker owns one account and one immutable primary snapshot. */
export type HostedGraphSessionIdentity = {
  accountId: string;
  projectId: string;
  graphId: string;
  snapshotId: string;
};

type Entry = {
  job: BuildJob;
  cancelled: boolean;
  abort: AbortController;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
};

/**
 * Serialize work in the worker process: executeAccountGraphJob configures its
 * graph through process.env. Abandoning a request never makes the session idle
 * while its underlying work is still running.
 */
export class HostedGraphSession {
  private readonly queued: Entry[] = [];
  private readonly entries = new Map<string, Entry>();
  private running: Entry | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private idleNotified = false;
  readonly identity: Readonly<HostedGraphSessionIdentity>;

  constructor(
    identity: HostedGraphSessionIdentity,
    private readonly execute: (job: BuildJob, signal: AbortSignal) => Promise<unknown>,
    private readonly onIdle: () => void,
    private readonly idleMs = 10 * 60_000,
  ) {
    if (!identity.accountId || !identity.projectId || !identity.graphId || !identity.snapshotId) throw new Error('A hosted graph session requires an account, project, graph and snapshot');
    if (!Number.isSafeInteger(idleMs) || idleMs < 1) throw new Error('Invalid hosted graph session idle timeout');
    this.identity = Object.freeze({ ...identity });
    this.scheduleIdle();
  }

  isBusy(): boolean { return Boolean(this.running || this.queued.length); }

  submit(accountId: string, job: BuildJob): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('The hosted graph session has ended; reopen the graph'));
    if (accountId !== this.identity.accountId || job.project.id !== this.identity.projectId || job.graph.id !== this.identity.graphId || job.graphId !== this.identity.snapshotId || (job.kind !== 'question' && job.kind !== 'investigation')) {
      return Promise.reject(new Error('Request does not belong to this hosted graph session'));
    }
    if (job.kind === 'investigation') {
      const request = job.request;
      const allowed = new Set(['/workbench/data', '/workbench/source', '/workbench/query', '/workbench/parity', '/graph/data']);
      if (!request || !allowed.has(request.path)) return Promise.reject(new Error('Unsupported graph session request'));
      const query = new URLSearchParams(request.query ?? '');
      const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};
      if (query.getAll('graphId').some(id => id !== this.identity.snapshotId) || (body.graphId !== undefined && body.graphId !== this.identity.snapshotId)) {
        return Promise.reject(new Error('Request snapshot does not match this hosted graph session'));
      }
      const comparison = request.path === '/workbench/data' && ['changes', 'interaction-parity'].includes(query.get('action') ?? '');
      if (!comparison && (query.has('ref') || body.ref !== undefined)) return Promise.reject(new Error('Request must use this hosted graph session snapshot'));
    }
    if (this.entries.has(job.id)) return Promise.reject(new Error('Request is already running in this graph session'));
    clearTimeout(this.timer); this.timer = undefined;
    const result = new Promise<unknown>((resolve, reject) => {
      const entry = { job, cancelled: false, abort: new AbortController(), resolve, reject };
      this.entries.set(job.id, entry);
      this.queued.push(entry);
    });
    void this.pump();
    return result;
  }

  cancel(accountId: string, jobId: string): boolean {
    if (accountId !== this.identity.accountId) return false;
    const entry = this.entries.get(jobId);
    if (!entry || entry.cancelled) return false;
    entry.cancelled = true;
    entry.abort.abort();
    entry.reject(new Error('Investigation cancelled'));
    if (entry !== this.running) {
      const index = this.queued.indexOf(entry);
      if (index >= 0) this.queued.splice(index, 1);
      this.entries.delete(jobId);
      if (!this.running && !this.queued.length) this.scheduleIdle();
    }
    return true;
  }

  /** Stop accepting work; wait for in-flight work to settle before disposal. */
  close(accountId: string): boolean {
    if (accountId !== this.identity.accountId) return false;
    this.closed = true;
    clearTimeout(this.timer); this.timer = undefined;
    for (const entry of [...this.entries.values()]) this.cancel(accountId, entry.job.id);
    if (!this.running) this.notifyIdle();
    return true;
  }

  private async pump(): Promise<void> {
    if (this.running || this.closed) return;
    const entry = this.queued.shift();
    if (!entry) { this.scheduleIdle(); return; }
    this.running = entry;
    try {
      const result = await this.execute(entry.job, entry.abort.signal);
      if (!entry.cancelled) entry.resolve(result);
    } catch (error) {
      if (!entry.cancelled) entry.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.entries.delete(entry.job.id);
      this.running = null;
      if (this.closed) this.notifyIdle();
      else void this.pump();
    }
  }

  private scheduleIdle(): void {
    clearTimeout(this.timer);
    if (this.closed || this.running || this.queued.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.running || this.queued.length || this.closed) return;
      this.closed = true;
      this.notifyIdle();
    }, this.idleMs);
    this.timer.unref();
  }

  private notifyIdle(): void {
    if (this.idleNotified) return;
    this.idleNotified = true;
    this.onIdle();
  }
}

/** Use the same saved-graph execution owner as the linked and hosted workers. */
export async function createHostedGraphSession(
  identity: HostedGraphSessionIdentity,
  options: { dataDir: string; scratchDir: string; onIdle: () => void; idleMs?: number; report?: (jobId: string, progress: unknown) => Promise<unknown> },
): Promise<HostedGraphSession> {
  const { executeAccountGraphJob } = await import('./localComputer.js');
  return new HostedGraphSession(identity, async job => {
    const graph = { ...job.graph, buildComputer: 'hosted', storage: { computer: 'hosted', location: options.dataDir }, query: { computer: 'hosted', location: options.dataDir } };
    return await executeAccountGraphJob({ ...job, graph }, options.scratchDir, 3, async () => null,
      options.report ? async progress => await options.report!(job.id, progress) : undefined);
  }, options.onIdle, options.idleMs);
}
