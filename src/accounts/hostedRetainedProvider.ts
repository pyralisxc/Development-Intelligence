import { randomBytes } from 'node:crypto';
import { hostedSessionConfiguration, hostedSessionCredentials } from './hosted.js';
import { hostedJobProvider, type HostedJobProvider } from './hostedQueue.js';
import { HostedGraphSessionTransport, type HostedSessionDescriptor } from './hostedGraphSessionTransport.js';
import { WorkspaceStore, type BuildJob, type GraphSessionWorker } from './workspace.js';

type Notice = { slot: string; generation: string; allocationId: string; token: string; active?: Array<{ jobId: string; claimId: string }> };
type Dependencies = {
  store: (user: string) => WorkspaceStore;
  transport: () => HostedGraphSessionTransport;
  configuration: typeof hostedSessionConfiguration;
  base: HostedJobProvider;
  wait: (ms: number) => Promise<void>;
};

/** Opt-in only: the regular account provider remains the deployed default. */
export function retainedHostedJobProvider(overrides: Partial<Dependencies> = {}): HostedJobProvider {
  const deps: Dependencies = { store: user => new WorkspaceStore(user), transport: () => new HostedGraphSessionTransport(hostedSessionCredentials()), configuration: hostedSessionConfiguration, base: hostedJobProvider, wait: ms => new Promise(resolve => setTimeout(resolve, ms)), ...overrides };
  const descriptor = (user: string, job: BuildJob, handle: NonNullable<BuildJob['hosted']>): HostedSessionDescriptor => ({ name: handle.sandbox, command: handle.command, identity: { accountId: user, projectId: job.project.id, graphId: job.graph.id, snapshotId: job.graphId! } });
  return {
    supportsRetainedSessions: true,
    ready: () => deps.base.ready(),
    initial: job => deps.base.initial(job),
    async start(user, job, token, origin) {
      if (!job.graphSession || (job.kind !== 'investigation' && job.kind !== 'question')) return await deps.base.start(user, job, token, origin);
      const store = deps.store(user), session = job.graphSession, transport = deps.transport();
      let worker: GraphSessionWorker | undefined;
      let liveSandbox: Awaited<ReturnType<HostedGraphSessionTransport['getLiveSandbox']>> = null;
      const owner = randomBytes(16).toString('hex');
      for (let attempt = 0; attempt < 150; attempt++) {
        worker = await store.reserveGraphSessionWorker(job, owner);
        if (worker.state === 'ready' && worker.descriptor) {
          liveSandbox = await transport.getLiveSandbox(worker.descriptor);
          if (liveSandbox) break;
          try { await transport.stop(worker.descriptor, worker.allocationId); }
          catch (error) {
            const status = (error as { response?: { status?: number }; status?: number })?.response?.status ?? (error as { status?: number })?.status;
            if (status !== 404 && status !== 410 && (!(error instanceof Error) || error.message !== 'No active session to stop.')) throw error;
          }
          await store.removeGraphSessionWorker(session.slot, session.generation, worker.allocationId);
          continue;
        }
        if (worker.state === 'starting' && worker.holder === job.claimId && worker.owner === owner) {
          let created: HostedSessionDescriptor;
          try {
            const config = await deps.configuration(user, job);
            const identity = { accountId: user, projectId: job.project.id, graphId: job.graph.id, snapshotId: job.graphId! };
            const callback = { origin, slot: session.slot, generation: session.generation, allocationId: worker.allocationId, token: worker.token };
            created = await transport.create(identity, worker.allocationId, config.options, callback);
          } catch (error) {
            await store.removeGraphSessionWorker(session.slot, session.generation, worker.allocationId).catch(() => {});
            throw error;
          }
          const candidate = { ...worker, descriptor: created };
          if (!await store.publishGraphSessionWorker(job, candidate)) {
            await transport.stop(created, worker.allocationId).catch(() => {});
            throw new Error('Graph session or job claim changed while its worker started');
          }
          worker = { ...candidate, state: 'ready' }; break;
        }
        await deps.wait(200);
      }
      if (!worker || worker.state !== 'ready' || !worker.descriptor) throw new Error('The graph session worker did not start in time');
      if (!job.claimId || !await store.hostedClaimActive(job.id, job.claimId)) throw new Error('Graph session or job claim is no longer active');
      const statusFile = await transport.submit(worker.descriptor, job, origin, liveSandbox ?? undefined);
      return { sandbox: worker.descriptor.name, command: worker.descriptor.command, statusFile };
    },
    async read(handle, user, job) {
      if (!job.graphSession) return await deps.base.read(handle, user, job);
      try { return await deps.transport().read(descriptor(user, job, handle), job) as Awaited<ReturnType<HostedJobProvider['read']>>; }
      catch (error) {
        const status = (error as { response?: { status?: number }; status?: number })?.response?.status ?? (error as { status?: number })?.status;
        if (status === 404 || status === 410) return { state: 'failed', error: 'The hosted graph session ended. Reopen the graph and run the request again.' };
        throw error;
      }
    },
    async dispose(handle, user, job, reason) {
      if (!job.graphSession) return await deps.base.dispose(handle, user, job, reason);
      if (reason === 'cancel' || reason === 'expired') await deps.transport().cancel(descriptor(user, job, handle), job).catch(() => {});
      if (reason === 'complete') await deps.transport().discardResult(descriptor(user, job, handle), job).catch(() => {});
    },
    async sessionClose(user, session) {
      const worker = await deps.store(user).graphSessionWorker(session.slot, session.generation);
      if (worker?.state === 'ready' && worker.descriptor) await deps.transport().requestClose(worker.descriptor, worker.allocationId);
    },
    async sessionHeartbeat(user: string, notice: Notice) {
      const store = deps.store(user), worker = await store.renewGraphSessionWorker(notice.slot, notice.generation, notice.allocationId, notice.token);
      if (!worker?.descriptor) throw new Error('Hosted graph session is no longer active');
      await deps.transport().renew(worker.descriptor);
      await store.renewGraphSessionClaims(notice.slot, notice.generation, Array.isArray(notice.active) ? notice.active : []);
    },
    async sessionIdle(user: string, notice: Notice) {
      const store = deps.store(user), worker = await store.retireGraphSessionWorker(notice.slot, notice.generation, notice.allocationId, notice.token);
      if (!worker?.descriptor) throw new Error('Hosted graph session is no longer active');
      try { await deps.transport().stop(worker.descriptor, worker.allocationId); }
      catch (error) {
        const status = (error as { response?: { status?: number }; status?: number })?.response?.status ?? (error as { status?: number })?.status;
        if (status !== 404 && status !== 410 && (!(error instanceof Error) || error.message !== 'No active session to stop.')) throw error;
      }
      await store.removeGraphSessionWorker(notice.slot, notice.generation, worker.allocationId);
    },
  };
}
