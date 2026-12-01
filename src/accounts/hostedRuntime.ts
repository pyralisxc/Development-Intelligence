import { createHash } from 'node:crypto';
import { Sandbox, Snapshot } from '@vercel/sandbox';

type Credentials = { token: string; teamId: string; projectId: string };

/** Prepare only the deployed DI engine, before any account data or credentials enter a worker. */
export async function preparedHostedRuntime(credentials: Credentials): Promise<{ type: 'snapshot'; snapshotId: string }> {
  const revision = process.env.VERCEL_GIT_COMMIT_SHA?.trim();
  const owner = process.env.VERCEL_GIT_REPO_OWNER?.trim(), repository = process.env.VERCEL_GIT_REPO_SLUG?.trim();
  const engine = process.env.DEVINT_HOSTED_ENGINE_REPOSITORY?.trim() || (owner && repository && /^[A-Za-z0-9_.-]+$/u.test(owner) && /^[A-Za-z0-9_.-]+$/u.test(repository) ? `https://github.com/${owner}/${repository}.git` : '');
  if (!revision || !/^[a-f0-9]{40}$/u.test(revision) || !engine) throw new Error('The deployed DI engine revision is unavailable');
  const url = new URL(engine);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('The hosted DI engine repository must use HTTPS');

  // A six-day generation always fits within the seven-day snapshot lifetime.
  // Older generations expire at the provider without an account-level cache or cleanup job.
  const lifetime = 7 * 24 * 60 * 60 * 1000;
  const generation = Math.floor(Date.now() / (6 * 24 * 60 * 60 * 1000));
  const identity = JSON.stringify([url.href, revision, process.env.VERCEL_ENV ?? '', generation]);
  const name = `di-runtime-${createHash('sha256').update(identity).digest('hex').slice(0, 32)}`;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    let createdSnapshot: string | undefined;
    try {
      const sandbox = await Sandbox.getOrCreate({ ...credentials, name, source: { type: 'git', url: url.href, revision }, runtime: 'node22', persistent: false, timeout: 180_000, resources: { vcpus: 2 },
        onCreate: async instance => {
          try {
            const preparation = await instance.runCommand({ cmd: 'bash', args: ['-lc', 'npm ci --no-audit --no-fund && npm run build:server:runtime'] });
            if (preparation.exitCode !== 0) throw new Error(`Preparing the hosted DI runtime failed (exit ${preparation.exitCode}): ${(await preparation.stderr()).slice(-2000)}`);
            createdSnapshot = (await instance.snapshot({ expiration: lifetime })).snapshotId;
          } catch (error) {
            await instance.stop().catch(() => {});
            await instance.delete().catch(() => {});
            throw error;
          }
        },
      });
      const snapshotId = createdSnapshot ?? sandbox.currentSnapshotId;
      if (snapshotId) {
        try {
          const snapshot = await Snapshot.get({ ...credentials, snapshotId });
          if (snapshot.status === 'created' && (!snapshot.expiresAt || snapshot.expiresAt.getTime() > Date.now())) return { type: 'snapshot', snapshotId };
        } catch (error) {
          const status = (error as { response?: { status?: number }; status?: number })?.response?.status ?? (error as { status?: number })?.status;
          if (status !== 404 && status !== 410) throw error;
        }
        // A provider-side deletion or expiry must not strand this revision.
        await sandbox.delete();
        continue;
      }
      // Another request may still be preparing this named runtime.
      if (sandbox.status === 'stopped') await sandbox.delete();
    } catch (error) {
      const status = (error as { response?: { status?: number }; status?: number })?.response?.status ?? (error as { status?: number })?.status;
      if (status !== 404 && status !== 409 && status !== 410) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('The hosted DI runtime did not finish preparing in time');
}
