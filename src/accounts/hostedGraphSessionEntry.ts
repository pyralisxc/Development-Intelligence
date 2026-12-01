import { promises as fs } from 'node:fs';
import { watch } from 'node:fs';
import { createHostedGraphSession, type HostedGraphSessionIdentity } from './hostedGraphSession.js';
import type { BuildJob } from './workspace.js';
import type { SessionCallback } from './hostedGraphSessionTransport.js';

/** Private, filesystem-mediated worker inside one Sandbox session. */
async function main(): Promise<void> {
  const [identityFile, dir, dataDir, scratchDir, idleOverride] = process.argv.slice(2);
  if (!identityFile || !dir || !dataDir || !scratchDir) throw new Error('Hosted session arguments are incomplete');
  const saved = JSON.parse(await fs.readFile(identityFile, 'utf8')) as HostedGraphSessionIdentity | { identity: HostedGraphSessionIdentity; callback?: SessionCallback };
  const identity = 'identity' in saved ? saved.identity : saved;
  const callback = 'identity' in saved ? saved.callback : undefined;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  let ended = false;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const session = await createHostedGraphSession(identity, { dataDir, scratchDir, onIdle: () => { ended = true; finish(); }, ...(idleOverride ? { idleMs: Number(idleOverride) } : {}) });
  const seen = new Set<string>(), cancelled = new Set<string>();
  const active = new Map<string, string>();
  const tasks = new Set<Promise<void>>();
  const notify = async (kind: 'heartbeat' | 'idle'): Promise<boolean> => {
    if (!callback) return false;
    try {
      const response = await fetch(new URL('/account/hosted-session-' + kind, callback.origin), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: identity.accountId, ...callback, active: [...active.entries()].map(([jobId, key]) => ({ jobId, claimId: key.slice(33) })) }) });
      return response.ok;
    } catch { return false; }
  };
  const status = async (key: string, value: unknown) => {
    const path = `${dir}/${key}.status.json`, temp = `${path}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(temp, path);
  };
  const heartbeat = callback ? setInterval(() => { if (session.isBusy()) void notify('heartbeat'); }, 20_000) : undefined;
  let scanning = false, scanAgain = false;
  const scan = async () => {
    scanAgain = true;
    if (scanning || ended) return;
    scanning = true;
    try {
      while (scanAgain && !ended) {
        scanAgain = false;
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
          const task = session.submit(identity.accountId, input.job).then(
            result => status(key, { state: 'complete', result }),
            error => status(key, { state: 'failed', error: error instanceof Error ? error.message : String(error) }),
          ).then(async () => {
            await fetch(new URL('/account/hosted-finish', input.callback.origin), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: identity.accountId, jobId: input.job.id, claimId: input.job.claimId }) }).catch(() => {});
          }).catch(() => {}).finally(() => { if (active.get(input.job.id) === key) active.delete(input.job.id); });
          tasks.add(task); void task.finally(() => tasks.delete(task));
        }
      }
    } finally { scanning = false; }
  };
  // Register before the initial scan so requests written during startup are
  // handled too. The Sandbox command directory is local, not a Drive mount.
  const fail = (error: unknown) => { console.error(error); process.exitCode = 1; session.close(identity.accountId); };
  const watcher = watch(dir, (_event, name) => {
    if (name && name !== 'close.json' && !/^[a-f0-9]{32}-[a-f0-9]{32}\.(?:request|cancel)\.json$/u.test(name)) return;
    void scan().catch(fail);
  });
  watcher.on('error', fail);
  await scan().catch(fail);
  await finished;
  clearInterval(heartbeat);
  watcher.close();
  await Promise.allSettled([...tasks]);
  if (callback) for (let attempt = 0; attempt < 3; attempt++) { if (await notify('idle')) break; await new Promise(resolve => setTimeout(resolve, 1000)); }
}

void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
