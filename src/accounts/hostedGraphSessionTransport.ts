import { createHash } from 'node:crypto';
import { Sandbox } from '@vercel/sandbox';
import type { HostedGraphSessionIdentity } from './hostedGraphSession.js';
import type { BuildJob } from './workspace.js';

/** Sandbox transport only. The caller must fence every operation with durable session ownership. */
export type SessionCallback = { origin: string; slot: string; generation: string; allocationId: string; token: string };
export type HostedSessionDescriptor = { name: string; command: string; identity: HostedGraphSessionIdentity };
type SandboxClient = Pick<typeof Sandbox, 'create' | 'get'>;
type SandboxCredentials = { token: string; teamId: string; projectId: string };
type SandboxCreateOptions = Parameters<typeof Sandbox.create>[0];

function requestKey(identity: HostedGraphSessionIdentity, job: BuildJob): string {
  if ((job.kind !== 'investigation' && job.kind !== 'question') || job.project.id !== identity.projectId || job.graph.id !== identity.graphId || job.graphId !== identity.snapshotId || !/^[a-f0-9]{32}$/u.test(job.id) || !job.claimId || !/^[a-f0-9]{32}$/u.test(job.claimId)) throw new Error('Request does not belong to this hosted graph session');
  return `${job.id}-${job.claimId}`;
}
const dir = '/tmp/di-graph-session';
function sandboxName(accountId: string, allocationId: string): string {
  if (!accountId || !/^[a-f0-9]{32}$/u.test(allocationId)) throw new Error('Invalid graph session allocation');
  return `di-session-${createHash('sha256').update(JSON.stringify([accountId, allocationId])).digest('hex').slice(0, 32)}`;
}

/** A separate invocation can reconnect to the exact Sandbox named by its owner. */
export class HostedGraphSessionTransport {
  constructor(private readonly credentials: SandboxCredentials, private readonly sdk: SandboxClient = Sandbox) {}

  async create(identity: HostedGraphSessionIdentity, allocationId: string, options: SandboxCreateOptions, callback?: SessionCallback): Promise<HostedSessionDescriptor> {
    if (!identity.accountId || !identity.projectId || !identity.graphId || !identity.snapshotId || !/^[a-f0-9]{32}$/u.test(allocationId)) throw new Error('Invalid graph session allocation');
    const name = sandboxName(identity.accountId, allocationId);
    const sandbox = await this.sdk.create({ ...options, ...this.credentials, name, persistent: false });
    try {
      await sandbox.mkDir(dir);
      await sandbox.writeFiles([{ path: '/tmp/di-session-identity.json', content: JSON.stringify({ identity, callback }), mode: 0o600 }]);
      const command = await sandbox.runCommand({ cmd: 'bash', detached: true, args: ['-lc', 'npm ci --no-audit --no-fund && npm run build:server:runtime && node dist/src/accounts/hostedGraphSessionEntry.js /tmp/di-session-identity.json /tmp/di-graph-session /data/graphs /tmp/di-scratch'], env: { DEVINT_GRAPH_READ_ONLY_SNAPSHOT: '1' } });
      return { name, command: command.cmdId, identity: { ...identity } };
    } catch (error) { await sandbox.stop().catch(() => {}); throw error; }
  }

  async submit(session: HostedSessionDescriptor, job: BuildJob, callbackOrigin: string, liveSandbox?: Sandbox): Promise<string> {
    const key = requestKey(session.identity, job);
    const callback = new URL(callbackOrigin);
    if (!['http:', 'https:'].includes(callback.protocol) || callback.username || callback.password || callback.origin !== callbackOrigin) throw new Error('Invalid hosted callback origin');
    if (liveSandbox && liveSandbox.name !== session.name) throw new Error('Live Sandbox does not match the graph session');
    const sandbox = liveSandbox ?? await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
    await sandbox.writeFiles([{ path: `${dir}/${key}.request.json`, content: JSON.stringify({ job, callback: { origin: callbackOrigin, userId: session.identity.accountId } }), mode: 0o600 }]);
    return `${dir}/${key}.status.json`;
  }

  async cancel(session: HostedSessionDescriptor, job: BuildJob): Promise<void> {
    const key = requestKey(session.identity, job);
    const sandbox = await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
    await sandbox.writeFiles([{ path: `${dir}/${key}.cancel.json`, content: '{}', mode: 0o600 }]);
  }

  /** Ask this exact allocation to drain; it never stops a different allocation. */
  async requestClose(session: HostedSessionDescriptor, allocationId: string): Promise<void> {
    if (session.name !== sandboxName(session.identity.accountId, allocationId)) throw new Error('Graph session allocation no longer matches');
    const sandbox = await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
    await sandbox.writeFiles([{ path: `${dir}/close.json`, content: '{}', mode: 0o600 }]);
  }

  async discardResult(session: HostedSessionDescriptor, job: BuildJob): Promise<void> {
    const key = requestKey(session.identity, job);
    const sandbox = await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
    const result = await sandbox.runCommand({ cmd: 'rm', args: ['-f', '--', `${dir}/${key}.status.json`] });
    if (result.exitCode !== 0) throw new Error('Could not discard the temporary hosted result');
  }

  async getLiveSandbox(session: HostedSessionDescriptor): Promise<Sandbox | null> {
    try {
      const sandbox = await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
      return (await sandbox.getCommand(session.command)).exitCode === null ? sandbox : null;
    } catch (error) {
      const status = (error as { response?: { status?: number }; status?: number })?.response?.status ?? (error as { status?: number })?.status;
      if (status === 404 || status === 410) return null;
      throw error;
    }
  }
  async renew(session: HostedSessionDescriptor): Promise<void> {
    const sandbox = await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
    if (!sandbox.expiresAt) throw new Error('The Sandbox expiry is unavailable; active work cannot be renewed');
    if (sandbox.expiresAt.getTime() - Date.now() < 180_000) await sandbox.extendTimeout(600_000);
  }
  async stop(session: HostedSessionDescriptor, allocationId: string): Promise<void> {
    if (session.name !== sandboxName(session.identity.accountId, allocationId)) throw new Error('Graph session allocation no longer matches');
    const sandbox = await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
    await sandbox.stop();
  }

  async read(session: HostedSessionDescriptor, job: BuildJob): Promise<unknown> {
    const key = requestKey(session.identity, job);
    const sandbox = await this.sdk.get({ name: session.name, ...this.credentials, resume: false });
    const content = await sandbox.readFileToBuffer({ path: `${dir}/${key}.status.json` });
    if (content) return JSON.parse(content.toString('utf8'));
    const command = await sandbox.getCommand(session.command);
    if (command.exitCode !== null) return { state: 'failed', error: `Hosted session exited before reporting a result (exit ${command.exitCode})` };
    return { state: 'running', progress: { stage: 'preparing-hosted-worker' } };
  }
}
