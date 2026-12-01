import { Sandbox } from '@vercel/sandbox';
import { currentVercelOidcToken, vercelOidcProjectIdentity } from '../vercelRequestContext.js';
import { accountGithubToken } from './github.js';
import { initialHostedHandle, readHostedGraphJob, startHostedGraphJob, stopHostedGraphJob } from './hosted.js';
import { WorkspaceStore, type BuildJob, type BrowseJob } from './workspace.js';

async function requireHostedProvider(): Promise<void> {
  const token = currentVercelOidcToken() ?? process.env.VERCEL_OIDC_TOKEN?.trim();
  const identity = token && vercelOidcProjectIdentity(token);
  if (!token || !identity) throw new Error('Hosted dispatcher credentials are unavailable');
  await Sandbox.list({ token, ...identity, limit: 1 });
}

/** Provider ownership distinguishes ending one request from ending its worker. */
export interface HostedJobProvider {
  supportsRetainedSessions?: boolean;
  ready(): Promise<void>;
  initial(job: BuildJob): NonNullable<BuildJob['hosted']>;
  start(userId: string, job: BuildJob, githubToken: string | null, origin: string): Promise<NonNullable<BuildJob['hosted']>>;
  read(handle: NonNullable<BuildJob['hosted']>, userId: string, job: BuildJob): ReturnType<typeof readHostedGraphJob>;
  dispose(handle: NonNullable<BuildJob['hosted']>, userId: string, job: BuildJob, reason: 'complete' | 'cancel' | 'expired' | 'start-failed'): Promise<void>;
  sessionClose?(userId: string, session: { slot: string; generation: string }): Promise<void>;
  sessionHeartbeat?(userId: string, notice: { slot: string; generation: string; allocationId: string; token: string; active?: Array<{ jobId: string; claimId: string }> }): Promise<void>;
  sessionIdle?(userId: string, notice: { slot: string; generation: string; allocationId: string; token: string }): Promise<void>;
}

/** Existing one-job Sandboxes remain the default until session acceptance. */
export const hostedJobProvider: HostedJobProvider = {
  ready: requireHostedProvider,
  initial: job => initialHostedHandle(job.id),
  start: startHostedGraphJob,
  read: handle => readHostedGraphJob(handle),
  dispose: async handle => await stopHostedGraphJob(handle),
};

/** Advance an explicitly requested hosted job from the execution owner or its callback. */
export async function advanceHostedJob(store: WorkspaceStore, userId: string, input: BuildJob | BrowseJob | null, origin?: string, providerReady = false, provider: HostedJobProvider = hostedJobProvider): Promise<BuildJob | BrowseJob | null> {
  if (!input || input.kind === 'browse' || input.assignedComputer !== 'hosted') return input;
  let job = input;
  if (job.state === 'queued') {
    if (!origin) return job;
    if (!providerReady) { try { await provider.ready(); } catch { return job; } }
    const claimed = await store.claimHosted(job.id);
    if (!claimed) return await store.build(job.id);
    job = claimed;
    let handle: BuildJob['hosted'] = provider.initial(job);
    try {
      await store.hostedStarted(job.id, job.claimId!, handle);
      let token: string | null = null;
      if (job.kind === 'build' && job.graph.source.kind === 'git' && new URL(job.graph.source.location).hostname === 'github.com') token = await accountGithubToken(userId);
      handle = await provider.start(userId, job, token, origin);
      await store.hostedStarted(job.id, job.claimId!, handle);
      return await store.build(job.id);
    } catch (error) {
      if (handle) await provider.dispose(handle, userId, job, 'start-failed').catch(() => {});
      await store.updateHosted(job.id, job.claimId!, { state: 'failed', error: error instanceof Error ? error.message : String(error) });
      await store.releaseHostedBuild(job.id);
      return await store.build(job.id);
    }
  }
  if (job.state === 'running' && job.claimId && job.graphSession && !await store.hostedClaimActive(job.id, job.claimId)) {
    const discarded = await store.discardInvestigation(job.id, job.claimId);
    if (discarded?.hosted) await provider.dispose(discarded.hosted, userId, discarded, 'cancel').catch(() => {});
    return await store.build(job.id);
  }
  if (job.state === 'running' && job.claimId && job.leaseUntil && Date.now() >= job.leaseUntil) {
    if (job.graphSession && provider.supportsRetainedSessions) {
      if (await store.expireHostedSessionClaim(job.id, job.claimId) && job.hosted) await provider.dispose(job.hosted, userId, job, 'expired').catch(() => {});
      return await store.build(job.id);
    }
    if (job.kind === 'build' && job.stage === 'cleanup') {
      await store.requeueHostedCleanup(job.id, job.claimId);
      if (job.hosted) await provider.dispose(job.hosted, userId, job, 'expired').catch(() => {});
      await store.releaseHostedBuild(job.id);
      return await store.build(job.id);
    }
    try { await store.updateHosted(job.id, job.claimId, { state: 'failed', error: 'Hosted worker exceeded its configured session duration' }); }
    catch (error) {
      const current = await store.build(job.id).catch(() => null);
      if (current?.claimId === job.claimId && (current.state === 'complete' || current.state === 'failed')) return current;
      throw error;
    }
    if (job.hosted) await provider.dispose(job.hosted, userId, job, 'expired').catch(() => {});
    await store.releaseHostedBuild(job.id);
    return await store.build(job.id);
  }
  if (job.state === 'running' && job.graphSession && job.claimId && !job.hosted?.command && origin && provider.supportsRetainedSessions) {
    try {
      const handle = await provider.start(userId, job, null, origin);
      await store.hostedStarted(job.id, job.claimId, handle);
    } catch { /* A later dispatcher pass can retry an interrupted allocation. */ }
    return await store.build(job.id);
  }
  if (job.state === 'running' && job.hosted?.command && job.claimId) {
    let status: Awaited<ReturnType<typeof readHostedGraphJob>>;
    try {
      status = await provider.read(job.hosted, userId, job);
      await store.updateHosted(job.id, job.claimId, status);
    }
    catch (error) {
      const current = await store.build(job.id).catch(() => null);
      if (current?.claimId === job.claimId && (current.state === 'complete' || current.state === 'failed')) return current;
      throw error;
    }
    if (status.state !== 'running') {
      await provider.dispose(job.hosted, userId, job, 'complete').catch(() => {});
      await store.releaseHostedBuild(job.id);
    }
    return await store.build(job.id);
  }
  return job;
}

/** Bounded periodic recovery for jobs whose caller or worker disappeared. */
export async function dispatchHostedAccounts(origin: string, provider: HostedJobProvider = hostedJobProvider): Promise<{ accounts: number; failures: number }> {
  const registry = new WorkspaceStore('hosted-dispatcher');
  const users = await registry.reserveHostedAccounts();
  // An idle dispatch needs no Sandbox API call. Reservations expire after a minute,
  // so an unavailable provider leaves the jobs eligible for a later dispatch.
  if (!users.length) return { accounts: 0, failures: 0 };
  await provider.ready();
  let failures = 0;
  for (const userId of users) {
    const store = new WorkspaceStore(userId);
    try {
      const jobs = await store.hostedJobs();
      for (const job of jobs) {
        try { await advanceHostedJob(store, userId, job, origin, true, provider); }
        catch { failures++; }
      }
      await store.forgetIdleHostedAccount();
    } catch { failures++; }
  }
  return { accounts: users.length, failures };
}
