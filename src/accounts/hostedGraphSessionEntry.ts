import { promises as fs } from 'node:fs';
import { createHostedGraphSession, type HostedGraphSessionIdentity } from './hostedGraphSession.js';
import type { BuildJob } from './workspace.js';

/** Private, filesystem-mediated worker inside one Sandbox session. */
async function main(): Promise<void> {
  const [identityFile, dir, dataDir, scratchDir] = process.argv.slice(2);
  if (!identityFile || !dir || !dataDir || !scratchDir) throw new Error('Hosted session arguments are incomplete');
  const identity = JSON.parse(await fs.readFile(identityFile, 'utf8')) as HostedGraphSessionIdentity;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  let ended = false;
  const session = await createHostedGraphSession(identity, { dataDir, scratchDir, onIdle: () => { ended = true; } });
  const seen = new Set<string>(), cancelled = new Set<string>();
  const active = new Map<string, string>();
  const status = async (key: string, value: unknown) => {
    const path = `${dir}/${key}.status.json`, temp = `${path}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(temp, path);
  };
  while (!ended) {
    for (const name of await fs.readdir(dir)) {
      if (name === 'close.json') { await fs.rm(`${dir}/${name}`, { force: true }); session.close(identity.accountId); continue; }
      const match = /^([a-f0-9]{32})-([a-f0-9]{32})\.(request|cancel)\.json$/u.exec(name);
      if (!match) continue;
      const key = `${match[1]}-${match[2]}`;
      if (match[3] === 'cancel') { cancelled.add(key); if (active.get(match[1]!) === key) session.cancel(identity.accountId, match[1]!); await fs.rm(`${dir}/${name}`, { force: true }); continue; }
      if (seen.has(key)) continue;
      let input: { job: BuildJob; callback: { origin: string; userId: string } };
      try { input = JSON.parse(await fs.readFile(`${dir}/${name}`, 'utf8')); } catch { continue; }
      seen.add(key);
      await fs.rm(`${dir}/${name}`, { force: true });
      if (input.job.id !== match[1] || input.job.claimId !== match[2] || input.callback.userId !== identity.accountId) { await status(key, { state: 'failed', error: 'Hosted session request identity mismatch' }); continue; }
      if (cancelled.has(key)) { await status(key, { state: 'failed', error: 'Investigation cancelled' }); continue; }
      active.set(input.job.id, key);
      await status(key, { state: 'running', progress: { stage: 'starting' } });
      void session.submit(identity.accountId, input.job).then(
        result => status(key, { state: 'complete', result }),
        error => status(key, { state: 'failed', error: error instanceof Error ? error.message : String(error) }),
      ).then(async () => {
        await fetch(new URL('/account/hosted-finish', input.callback.origin), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: identity.accountId, jobId: input.job.id, claimId: input.job.claimId }) }).catch(() => {});
      }).catch(() => {}).finally(() => { if (active.get(input.job.id) === key) active.delete(input.job.id); });
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
