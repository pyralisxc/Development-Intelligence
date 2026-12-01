import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { runChecked } from '../util/process.js';
import { runLocalGraphWorker } from '../intelligence/canonicalReconcileWorker.js';
import type { BuildJob, BrowseJob } from './workspace.js';
import { gitAuth } from '../source/gitAuth.js';
import { withDirectoryLock } from '../util/fs.js';

type Discovery = { authorization_endpoint: string; token_endpoint: string };
type DeviceCredentials = { origin: string; clientId: string; tokenEndpoint: string; refreshToken: string; computerId: string; secret: string };
type ReleaseCredentials = { origin: string; clientId: string; tokenEndpoint: string; refreshToken: string };

function trustedUrl(raw: string, allowLocal = false): URL {
  const url = new URL(raw);
  if (url.username || url.password || (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Use an HTTPS Workbench or a local loopback address');
  return url;
}
function file(home: string): string { return path.join(home, 'linked-account.json'); }
function protect(text: string, decrypt = false): string {
  if (process.platform !== 'win32') return text;
  const script = decrypt
    ? '$v=[Convert]::FromBase64String([Console]::In.ReadToEnd());[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))'
    : '$v=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd());[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Security;${script}`], { input: text, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || !result.stdout) throw new Error('Could not access this Windows user’s protected credential store');
  return result.stdout;
}
async function save(home: string, data: DeviceCredentials): Promise<void> {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const target = file(home), temporary = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temporary, protect(JSON.stringify(data)), { mode: 0o600 });
  await fs.rename(temporary, target);
  if (process.platform !== 'win32') await fs.chmod(target, 0o600);
}
async function read(home: string): Promise<DeviceCredentials> { return JSON.parse(protect(await fs.readFile(file(home), 'utf8'), true)) as DeviceCredentials; }
async function postForm(url: string, form: Record<string, string>): Promise<any> {
  const response = await fetch(trustedUrl(url), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form), redirect: 'error', signal: AbortSignal.timeout(30_000) });
  const result = await response.json() as any;
  if (!response.ok && !result.error) throw new Error(`Authorization request failed (${response.status})`);
  return result;
}
async function refreshCredentials(home: string): Promise<{ credentials: DeviceCredentials; tokens: any }> {
  const lock = path.join(home, '.credential-refresh.lock');
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      return await withDirectoryLock(lock, async () => {
        const credentials = await read(home);
        const tokens = await postForm(credentials.tokenEndpoint, { client_id: credentials.clientId, grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
        if (tokens.error || !tokens.access_token) throw new Error('Computer authorization expired; link this computer again');
        if (tokens.refresh_token) { credentials.refreshToken = tokens.refresh_token; await save(home, credentials); }
        return { credentials, tokens };
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Operation already in progress')) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw new Error('Another account operation is still refreshing credentials. Try again.');
}
async function workspace(origin: string, token: string, data: unknown): Promise<any> {
  const response = await fetch(new URL('/account/workspace', trustedUrl(origin, true)), { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(data), redirect: 'error' });
  const text = await response.text();
  let result: any;
  try { result = JSON.parse(text); } catch { throw Object.assign(new Error(`Workbench returned ${response.status}: ${text.slice(0, 200)}`), { status: response.status }); }
  if (!response.ok) throw Object.assign(new Error(result.error || `Workbench returned ${response.status}`), { status: response.status });
  return result;
}

/** Use a verified provider and loopback PKCE flow for a local account operation. */
async function authorizeInBrowser(workbench: string, openVerification: ((url: string) => void) | undefined,
  complete: (origin: string, config: { issuer: string; clientId: string }, discovery: Discovery, tokens: any) => Promise<string>): Promise<void> {
  const origin = trustedUrl(workbench, true).origin;
  const configResponse = await fetch(new URL('/account/client-config', origin), { redirect: 'error' });
  if (!configResponse.ok) throw new Error('This Workbench does not yet offer computer linking');
  const config = await configResponse.json() as { issuer: string; clientId: string };
  const issuer = trustedUrl(config.issuer);
  const discoveryResponse = await fetch(new URL('/.well-known/openid-configuration', issuer), { redirect: 'error' });
  if (!discoveryResponse.ok) throw new Error('Clerk authorization discovery failed');
  const discovery = await discoveryResponse.json() as Discovery;
  for (const endpoint of [discovery.authorization_endpoint, discovery.token_endpoint]) {
    if (trustedUrl(endpoint).origin !== issuer.origin) throw new Error('Unexpected Clerk authorization endpoint');
  }
  if (!openVerification) throw new Error('Start sign-in from DI on this computer');
  const redirectUri = 'http://127.0.0.1:49177/di-auth/callback';
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let resolveCode!: (code: string) => void, rejectCode!: (error: Error) => void;
  let callbackResponse: ServerResponse | undefined;
  const codePromise = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  const callback = createServer((req, res) => {
    const incoming = new URL(req.url || '/', redirectUri);
    if (req.method !== 'GET' || incoming.pathname !== '/di-auth/callback' || incoming.searchParams.get('state') !== state) {
      res.writeHead(400, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end('This sign-in request is not valid.'); return;
    }
    const code = incoming.searchParams.get('code');
    const rawError = incoming.searchParams.get('error');
    const oauthError = rawError && /^[a-z_]{1,60}$/u.test(rawError) ? rawError : null;
    if (!code || rawError) {
      res.writeHead(400, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end('Sign-in did not complete. Return to DI and try again.'); rejectCode(new Error(oauthError ? `Sign-in did not complete (${oauthError})` : 'Sign-in did not complete')); return;
    }
    if (callbackResponse) { res.writeHead(409); res.end('This sign-in is already being completed.'); return; }
    callbackResponse = res;
    resolveCode(code);
  });
  await new Promise<void>((resolve, reject) => { callback.once('error', reject); callback.listen(49177, '127.0.0.1', () => { callback.off('error', reject); resolve(); }); });
  const timer = setTimeout(() => rejectCode(new Error('Sign-in timed out; start again')), 10 * 60_000);
  try {
    const authorization = trustedUrl(discovery.authorization_endpoint);
    authorization.search = new URLSearchParams({ client_id: config.clientId, response_type: 'code', redirect_uri: redirectUri, scope: 'openid profile offline_access', state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    console.log('Continue sign-in in your browser.');
    openVerification(authorization.href);
    const code = await codePromise;
    const tokens = await postForm(discovery.token_endpoint, { client_id: config.clientId, grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
    if (tokens.error || !tokens.access_token || !tokens.refresh_token) throw new Error(`Authorization did not complete: ${tokens.error || 'missing credentials'}`);
    const message = await complete(origin, config, discovery, tokens);
    callbackResponse?.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    callbackResponse?.end(`<!doctype html><title>Development Intelligence</title><script>history.replaceState(null, "", "/di-auth/callback")</script><p>${message}</p>`);
  } catch (error) {
    if (callbackResponse && !callbackResponse.headersSent) { callbackResponse.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); callbackResponse.end('Sign-in did not complete. Return to DI and try again.'); }
    throw error;
  } finally { clearTimeout(timer); callback.close(); }
}

/** Link with browser sign-in and a loopback PKCE callback; no code is typed by the user. */
export async function linkComputer(home: string, workbench: string, openVerification?: (url: string) => void): Promise<void> {
  await authorizeInBrowser(workbench, openVerification, async (origin, config, discovery, tokens) => {
    const linked = await workspace(origin, tokens.access_token, { action: 'link-computer', computer: { name: os.hostname(), platform: `${os.platform()} ${os.arch()}` } });
    await save(home, { origin, clientId: config.clientId, tokenEndpoint: discovery.token_endpoint, refreshToken: tokens.refresh_token, computerId: linked.computer.id, secret: linked.secret });
    console.log(`Linked ${linked.computer.name} to ${origin}.`);
    return 'Computer linked. Return to the Workbench and select Refresh computers. Connect it when you are ready to use it.';
  });
}

function releaseCredentialFile(home: string): string { return path.join(home, 'preview-release-account.json'); }
export async function previewReleaseAccountOrigin(home: string): Promise<string> {
  const credentials = JSON.parse(protect(await fs.readFile(releaseCredentialFile(home), 'utf8'), true)) as ReleaseCredentials;
  return trustedUrl(credentials.origin, true).origin;
}
async function saveReleaseCredentials(home: string, credentials: ReleaseCredentials): Promise<void> {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const target = releaseCredentialFile(home), temporary = `${target}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, protect(JSON.stringify(credentials)), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, target);
    if (process.platform !== 'win32') await fs.chmod(target, 0o600);
  } finally { await fs.rm(temporary, { force: true }); }
}

/** Preview release sign-in is independent of computer linking and connection. */
export async function signInPreviewReleases(home: string, workbench: string, openVerification?: (url: string) => void): Promise<void> {
  await authorizeInBrowser(workbench, openVerification, async (origin, config, discovery, tokens) => {
    const response = await fetch(new URL('/account/releases/access', origin), { headers: { authorization: `Bearer ${tokens.access_token}` }, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!response.ok || (await response.json() as { allowed?: boolean }).allowed !== true) throw new Error('This Preview account is not linked to an owner-granted Main developer account');
    await withDirectoryLock(path.join(home, '.release-credential.lock'), () => saveReleaseCredentials(home, { origin, clientId: config.clientId, tokenEndpoint: discovery.token_endpoint, refreshToken: tokens.refresh_token }));
    return 'Preview release sign-in complete. Return to the DI launcher.';
  });
}

export async function signOutPreviewReleases(home: string): Promise<void> {
  await withDirectoryLock(path.join(home, '.release-credential.lock'), async () => { await fs.rm(releaseCredentialFile(home), { force: true }); });
}

export async function previewReleaseAccess(home: string): Promise<{ origin: string; accessToken: string }> {
  return withDirectoryLock(path.join(home, '.release-credential.lock'), async () => {
    const credentials = JSON.parse(protect(await fs.readFile(releaseCredentialFile(home), 'utf8'), true)) as ReleaseCredentials;
    const origin = trustedUrl(credentials.origin, true).origin;
    const tokens = await postForm(credentials.tokenEndpoint, { client_id: credentials.clientId, grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
    if (tokens.error || !tokens.access_token) throw new Error('Preview release sign-in expired; sign in again');
    if (tokens.refresh_token) { credentials.refreshToken = tokens.refresh_token; await saveReleaseCredentials(home, credentials); }
    return { origin, accessToken: tokens.access_token };
  });
}

export async function checkPreviewReleaseAccess(home: string): Promise<string> {
  const { origin, accessToken } = await previewReleaseAccess(home);
  const response = await fetch(new URL('/account/releases/access', origin), { headers: { authorization: `Bearer ${accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!response.ok || (await response.json() as { allowed?: boolean }).allowed !== true) throw new Error('Preview developer access is unavailable or has been removed');
  return origin;
}

/** The linked desktop opens the same account Workbench used by the browser. */
export async function accountWorkbenchOrigin(home: string): Promise<string> {
  return trustedUrl((await read(home)).origin, true).origin;
}

export async function accountComputerIdentity(home: string): Promise<{ origin: string; computerId: string }> {
  const credentials = await read(home);
  return { origin: trustedUrl(credentials.origin, true).origin, computerId: credentials.computerId };
}

/** Reuse a valid association; discard it only when the account confirms it was revoked. */
export async function prepareComputerLink(home: string, workbench: string): Promise<'new' | 'linked'> {
  let credentials: DeviceCredentials;
  try { credentials = await read(home); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'new'; throw error; }
  if (trustedUrl(credentials.origin, true).origin !== trustedUrl(workbench, true).origin) throw new Error('This installation is linked to another Workbench. Unlink it there, then run di-local unlink-local before linking a different account.');
  const lock = await fs.readFile(path.join(home, 'computer.lock'), 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  const pid = Number(lock);
  if (lock !== null && (!Number.isSafeInteger(pid) || pid < 1)) throw new Error('The computer connection is starting or its lock is incomplete. Stop the connection and try again.');
  if (pid > 0) {
    try { process.kill(pid, 0); return 'linked'; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  const refreshed = await refreshCredentials(home), tokens = refreshed.tokens;
  if (refreshed.credentials.origin !== credentials.origin || refreshed.credentials.computerId !== credentials.computerId || refreshed.credentials.secret !== credentials.secret) throw new Error('This computer link changed; try again.');
  try {
    await workspace(credentials.origin, tokens.access_token, { action: 'computer-heartbeat', computerId: credentials.computerId, secret: credentials.secret });
    return 'linked';
  } catch (error) {
    if ((error as { status?: number }).status !== 403 || !(error instanceof Error) || error.message !== 'Computer is not linked to this account') throw error;
    await forgetLocalComputer(home);
    return 'new';
  }
}

/** Remove only this installation's link after its worker has stopped. */
export async function forgetLocalComputer(home: string): Promise<void> {
  const lockPath = path.join(home, 'computer.lock');
  const lock = await fs.readFile(lockPath, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  const pid = Number(lock);
  if (lock !== null && (!Number.isSafeInteger(pid) || pid < 1)) throw new Error('The computer connection is starting or its lock is incomplete. Stop the connection and try again.');
  if (pid > 0) {
    try { process.kill(pid, 0); throw new Error('Pause the computer connection before removing its local link.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  await fs.rm(file(home), { force: true });
}

export async function computerHeartbeat(home: string): Promise<void> {
  const { credentials, tokens } = await refreshCredentials(home);
  const computer = await workspace(credentials.origin, tokens.access_token, { action: 'computer-heartbeat', computerId: credentials.computerId, secret: credentials.secret });
  console.log(`${computer.name} is linked to ${credentials.origin}; connection ${computer.connection === 'active' ? 'was started (availability not checked)' : 'is paused'}.`);
}

export async function pauseLocalComputer(home: string): Promise<void> {
  // Stop this worker even when Main or Preview cannot be reached. The marker
  // survives a crash; only an explicit subsequent connect clears it.
  await read(home);
  await fs.writeFile(path.join(home, 'pause-requested'), 'pause\n', { mode: 0o600 });
  try {
    const { credentials, tokens } = await refreshCredentials(home);
    await workspace(credentials.origin, tokens.access_token, { action: 'computer-pause', computerId: credentials.computerId, secret: credentials.secret });
    console.log('Pause requested. Current work may finish before the connection stops.');
  } catch {
    console.log('Local pause requested. The Workbench could not be notified; its displayed state may be out of date until you reconnect.');
  }
}

/** Complete a confirmed remote unlink once the local worker has stopped. */
export async function completePendingUnlink(home: string): Promise<boolean> {
  const pending = path.join(home, 'unlink-pending');
  let expected: string;
  try { expected = (await fs.readFile(pending, 'utf8')).trim(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
  if (!/^[a-f0-9]{64}$/u.test(expected)) throw new Error('Local unlink cleanup needs attention; its pending record is invalid.');
  try {
    return await withDirectoryLock(path.join(home, '.credential-refresh.lock'), async () => {
      let credentials: DeviceCredentials | null;
      try { credentials = await read(home); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') credentials = null; else throw error; }
      if (credentials && credentialIdentity(credentials) === expected) await forgetLocalComputer(home);
      // A newer link must never be removed by an older unlink's cleanup.
      await fs.rm(pending, { force: true });
      return true;
    });
  } catch (error) {
    if (error instanceof Error && (error.message === 'Pause the computer connection before removing its local link.' || error.message.startsWith('Operation already in progress'))) return false;
    throw error;
  }
}

function credentialIdentity(credentials: DeviceCredentials): string {
  return createHash('sha256').update(JSON.stringify([credentials.origin, credentials.computerId, credentials.secret])).digest('hex');
}

/** Revoke the account association before removing its local credential. */
export async function unlinkComputer(home: string): Promise<void> {
  const { credentials, tokens } = await refreshCredentials(home);
  await workspace(credentials.origin, tokens.access_token, { action: 'computer-unlink', computerId: credentials.computerId, secret: credentials.secret });
  await fs.writeFile(path.join(home, 'unlink-pending'), credentialIdentity(credentials) + '\n', { mode: 0o600 });
  if (await completePendingUnlink(home)) console.log('Computer unlinked. Local graph files remain.');
  else console.log('Account access revoked. Local link removal will finish after the connection stops and DI home is reopened. Graph files remain.');
}

/** Execute the same account graph job on a linked computer or hosted runtime. */
export async function executeAccountGraphJob(
  job: BuildJob,
  scratchDir: string,
  retain: number,
  githubToken: () => Promise<string | null>,
  report: ((progress: unknown) => Promise<unknown>) | undefined,
  assertClaim?: () => Promise<void>,
): Promise<unknown> {
  let temporary: string | null = null;
  let sharedScratch: string | null = null;
  let renewal: ReturnType<typeof setInterval> | undefined;
  try {
    if (job.kind === 'remove') {
      if (!job.removalSnapshot) return { removed: true };
      const { removeAccountGraph } = await import('../intelligence/localGraphStore.js');
      if (!assertClaim) throw new Error('Graph removal requires an active claim');
      await removeAccountGraph(job.graph.storage.location, job.project.id, job.graph.id, job.removalSnapshot, assertClaim);
      return { removed: true };
    }
    if (job.kind === 'build' && job.graph.transfer?.kind === 'direct-hosted') {
      const staging = path.join(scratchDir, 'di-hosted-transfer', job.id), checkpoint = path.join(staging, 'build-result.json');
      const saved = await fs.readFile(checkpoint, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
      if (saved) {
        const built = JSON.parse(saved) as { graphId?: unknown };
        const { localSourceGraphHistory } = await import('../intelligence/localGraphStore.js');
        const catalog = await localSourceGraphHistory(staging, job.project.id);
        if (typeof built.graphId !== 'string' || !catalog?.entries.some(entry => entry.graphId === built.graphId)) throw new Error('The staged graph build is incomplete');
        await report?.({ stage: 'resuming-staged-graph' }); return built;
      }
    }
    let root = job.graph.source.location;
    let ref = job.graph.source.revision;
    if (job.graph.source.kind === 'git' && job.kind !== 'question' && job.kind !== 'investigation') {
      const source = trustedUrl(root);
      await fs.mkdir(scratchDir, { recursive: true });
      temporary = await fs.mkdtemp(path.join(scratchDir, 'di-linked-'));
      root = path.join(temporary, 'repository');
      const token = source.hostname === 'github.com' ? await githubToken() : null;
      const auth = await gitAuth({ repository: source.href, defaultRef: 'HEAD' }, token ? { token, username: 'x-access-token', kind: 'token-env' } : undefined);
      try { await runChecked('git', ['clone', '--', source.href, root], { env: { GIT_TERMINAL_PROMPT: '0', ...auth.env } }); }
      finally { await auth.cleanup(); }
      ref ||= 'HEAD';
    }
    let activeProgress: unknown = { stage: job.kind === 'question' || job.kind === 'investigation' ? 'querying-snapshot' : 'building' };
    if (report) renewal = setInterval(() => { void report(activeProgress).catch(() => {}); }, 60_000);
    let lastProgress = 0;
    let result: unknown;
    if (job.kind === 'question' || job.kind === 'investigation') {
      if (!job.graphId) throw new Error('Investigation has no retained graph');
      const graphDirectory = path.resolve(job.graph.query?.location ?? job.graph.storage.location);
      process.env.DEVINT_LOCAL_GRAPH_DIR = graphDirectory;
      const { localSourceGraphHistory } = await import('../intelligence/localGraphStore.js');
      const catalog = await localSourceGraphHistory(graphDirectory, job.project.id);
      if (!catalog?.entries.some(entry => entry.graphId === job.graphId)) throw new Error('The selected graph snapshot is no longer available at the query service location. Reopen the graph and run the request again.');
      activeProgress = { stage: 'querying-snapshot', graphId: job.graphId, location: graphDirectory };
      await report?.(activeProgress);
      const repository = job.graph.source.kind === 'git' ? trustedUrl(root).href : pathToFileURL(path.resolve(root)).href;
      process.env.DEVINT_PROJECTS_JSON = JSON.stringify({ [job.project.id]: { repository, defaultRef: 'HEAD', revisionPolicy: 'repository-history' } });
      if (job.kind === 'question') {
        if (!job.question) throw new Error('Missing question');
        const { queryWorkbenchRequest } = await import('../intelligence/workbench.js');
        result = await queryWorkbenchRequest({ project: job.project.id, graphId: job.graphId, text: job.question });
      } else {
        if (!job.request) throw new Error('Missing investigation');
        const { createDevelopmentIntelligenceServer } = await import('../http.js');
        process.env.DEVINT_AUTH_MODE = 'none'; process.env.DEVINT_ALLOW_UNAUTHENTICATED = '1';
        const server = createDevelopmentIntelligenceServer();
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
        try {
          const address = server.address();
          if (!address || typeof address === 'string') throw new Error('Local investigation service is unavailable');
          const url = new URL(job.request.path, `http://127.0.0.1:${address.port}`);
          const query = new URLSearchParams(job.request.query ?? '');
          const action = query.get('action');
          if (action === 'changes' || action === 'interaction-parity') {
            const names = [query.get('baseRef'), query.get('headRef')];
            if (names.some(name => !name || !catalog.targets || !Object.hasOwn(catalog.targets, name))) throw new Error('Choose two saved graph targets available to this query service');
            query.delete('graphId'); query.set('ref', names[1]!);
          }
          query.set('project', job.project.id);
          if (!query.has('ref') && !query.has('graphId')) query.set('graphId', job.graphId);
          url.search = query.toString();
          const body = job.request.body && typeof job.request.body === 'object' && !Array.isArray(job.request.body) ? job.request.body as Record<string, unknown> : {};
          const response = await fetch(url, job.request.method === 'POST' ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, project: job.project.id, ...(!body.ref && !body.graphId ? { graphId: job.graphId } : {}) }) } : undefined);
          result = await response.json();
          if (!response.ok) throw new Error((result as { error?: string })?.error ?? `Investigation failed (${response.status})`);
        } finally { server.close(); }
      }
    } else {
      if (job.claimScopedTransfer) {
        if (!job.claimId || !/^[a-f0-9]{32}$/u.test(job.id) || !/^[a-f0-9]{32}$/u.test(job.claimId) || job.graph.transfer?.kind !== 'shared-folder') throw new Error('Invalid claim-scoped graph transfer');
        sharedScratch = await fs.mkdtemp(path.join(os.tmpdir(), 'di-shared-build-'));
      }
      const dataDir = job.graph.buildComputer === job.graph.storage.computer ? job.graph.storage.location : job.graph.transfer?.kind === 'shared-folder' ? (sharedScratch ?? path.join(job.graph.transfer.buildLocation, '.di-transfers', job.id)) : job.graph.transfer?.kind === 'direct-hosted' ? path.join(scratchDir, 'di-hosted-transfer', job.id) : null;
      if (!dataDir) throw new Error('A transfer method is required for this graph');
      if (job.snapshotStaging && job.graphLease && job.previousSnapshot && job.graph.buildComputer === job.graph.storage.computer && job.previousSnapshot.storage.computer === job.graph.storage.computer && job.previousSnapshot.storage.location === job.graph.storage.location) {
        const { reconcileAccountGraphStages } = await import('../intelligence/localGraphStore.js');
        if (!assertClaim) throw new Error('Account graph cleanup requires a verified claim');
        await reconcileAccountGraphStages(dataDir, job.project.id, job.graph.id, job.previousSnapshot.graphId, assertClaim);
      }
      result = await runLocalGraphWorker({ kind: 'local', project: job.project.id, root, dataDir,
        scratchDir, retain, target: job.snapshotStaging && job.claimId ? `.di-account-stage-${job.graph.id}-${job.claimId}` : job.graph.name, ...(job.snapshotStaging ? { stageOnly: true } : {}), ...(ref ? { ref } : {}) }, progress => {
        activeProgress = progress;
        if (report && Date.now() - lastProgress >= 5000) { lastProgress = Date.now(); void report(progress).catch(() => {}); }
      });
      if (job.claimScopedTransfer && sharedScratch && job.claimId && job.graph.transfer?.kind === 'shared-folder') {
        const { backupLocalSourceGraphs } = await import('../intelligence/localGraphStore.js');
        const transferRoot = path.join(job.graph.transfer.buildLocation, '.di-transfers', `${job.id}-${job.claimId}`);
        await backupLocalSourceGraphs(sharedScratch, transferRoot);
        result = { ...(result as Record<string, unknown>), sharedTransferClaim: job.claimId };
      }
      if (job.graph.transfer?.kind === 'direct-hosted') {
        const temporary = path.join(dataDir, `build-result.${process.pid}.tmp`);
        await fs.writeFile(temporary, JSON.stringify(result), { mode: 0o600 });
        await fs.rename(temporary, path.join(dataDir, 'build-result.json'));
      }
    }
    return result;
  } finally {
    if (renewal) clearInterval(renewal);
    if (temporary) await fs.rm(temporary, { recursive: true, force: true });
    if (sharedScratch) await fs.rm(sharedScratch, { recursive: true, force: true });
  }
}

/** Publish a usable linked-store generation, then retire its predecessor under the same claim. */
export async function finishLinkedSnapshot(job: BuildJob, result: unknown, update: (data: Record<string, unknown>) => Promise<unknown>): Promise<boolean> {
  if (!job.snapshotStaging || !job.graphLease || !job.claimId || job.graph.storage.computer !== job.assignedComputer || job.graph.storage.computer === 'hosted') return false;
  if (job.previousSnapshot && (job.previousSnapshot.storage.computer !== job.graph.storage.computer || job.previousSnapshot.storage.location !== job.graph.storage.location)) return false;
  const built = result as { graphId?: unknown } | null;
  if (!built || typeof built.graphId !== 'string' || !built.graphId) throw new Error('The graph build did not return a generation');
  if (job.stage !== 'cleanup') {
    const { withLocalSourceGraphEnvelope } = await import('../intelligence/localGraphStore.js');
    await withLocalSourceGraphEnvelope(job.graph.storage.location, job.project.id, () => undefined, built.graphId);
  }
  try {
    if (job.stage !== 'cleanup') await update({ state: 'publishing', result });
    const { reconcileAccountGraphStages } = await import('../intelligence/localGraphStore.js');
    const cleanup = await reconcileAccountGraphStages(job.graph.storage.location, job.project.id, job.graph.id, built.graphId, async () => { await update({ progress: { stage: 'retiring-replaced-graph' } }); }, job.stage === 'cleanup' ? job.cleanupLegacyTarget : job.previousSnapshot?.legacyTarget);
    const retainedLegacyTargets = [...new Set([...(job.retainedLegacyTargets ?? []), ...cleanup.retainedTargets])];
    await update({ state: 'complete', result, ...(retainedLegacyTargets.length ? { retainedLegacyTargets } : {}) });
  } catch {
    // The account has already published this generation. Keep its claim and
    // retry cleanup through the existing lease if this attempt is interrupted.
    await update({ progress: { stage: 'waiting-to-retry-graph-retirement' } }).catch(() => {});
  }
  return true;
}

/** A connected computer waits for work over one event stream. */
async function watchAccountWork(origin: string, token: string, computerId: string, secret: string, onEvent: (event: unknown) => void): Promise<{ wait: () => Promise<void>; close: () => void }> {
  const controller = new AbortController();
  const handshake = setTimeout(() => controller.abort(), 20_000);
  let response: Response;
  try { response = await fetch(new URL('/account/computer-events', trustedUrl(origin, true)), {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ computerId, secret }), redirect: 'error', signal: controller.signal,
  }); } catch (error) { clearTimeout(handshake); throw error; }
  if (!response.ok || !response.body) { clearTimeout(handshake); throw Object.assign(new Error(`Computer connection failed (${response.status})`), { status: response.status }); }
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = false, ended: Error | null = null, waiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  let ready = false, readyResolve!: () => void, readyReject!: (error: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const fail = (error: Error) => { ended = error; if (!ready) readyReject(error); if (waiter) { waiter.reject(error); waiter = null; } };
  const notify = () => { if (waiter) { waiter.resolve(); waiter = null; } else pending = true; };
  void (async () => {
    let buffer = '';
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) throw new Error('Computer connection closed');
        buffer += decoder.decode(part.value, { stream: true }).replace(/\r\n/g, '\n');
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const data = frame.split('\n').find(line => line.startsWith('data:'))?.slice(5).trim();
          if (!data) continue;
          let event: unknown;
          try { event = JSON.parse(data); } catch { continue; }
          if (event === 'ready' && !ready) { ready = true; readyResolve(); }
          else if (event === 1 || (event && typeof event === 'object' && (event as { type?: unknown }).type === 'pause')) {
            onEvent(event); notify();
          } else onEvent(event);
        }
      }
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  })();
  try { await readyPromise; } catch (error) { controller.abort(); throw error; } finally { clearTimeout(handshake); }
  return {
    wait: async () => { if (ended) throw ended; if (pending) { pending = false; return; } await new Promise<void>((resolve, reject) => { waiter = { resolve, reject }; }); },
    close: () => controller.abort(),
  };
}

/** An explicitly connected computer uses the same graph worker as the CLI and Workbench. */
export async function runComputer(home: string, scratchDir: string, retain: number): Promise<void> {
  let credentials = await read(home);
  let accessToken = '', expiresAt = 0;
  let refreshing: Promise<void> | null = null;
  const ensureAccess = async () => {
    if (Date.now() >= expiresAt) {
      refreshing ??= (async () => {
        const refreshed = await refreshCredentials(home), tokens = refreshed.tokens;
        if (refreshed.credentials.origin !== credentials.origin || refreshed.credentials.computerId !== credentials.computerId || refreshed.credentials.secret !== credentials.secret) throw new Error('This computer link changed; reconnect it explicitly.');
        credentials = refreshed.credentials;
        accessToken = tokens.access_token; expiresAt = Date.now() + Math.max(1, Number(tokens.expires_in ?? 60) - 15) * 1000;
      })().finally(() => { refreshing = null; });
      await refreshing;
    }
  };
  const send = async (payload: Record<string, unknown>) => {
    await ensureAccess();
    return await workspace(credentials.origin, accessToken, { ...payload, computerId: credentials.computerId, secret: credentials.secret });
  };
  let paused = false;
  let events: Awaited<ReturnType<typeof watchAccountWork>> | null = null;
  const locallyPaused = async () => fs.access(path.join(home, 'pause-requested')).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const pauseCheck = setInterval(() => {
    void locallyPaused().then(requested => { if (requested) { paused = true; events?.close(); } }).catch(() => { paused = true; events?.close(); });
  }, 1000);
  pauseCheck.unref();
  try {
  console.log(`Connecting this computer to ${credentials.origin}.`);
  if (await locallyPaused()) { console.log('Computer connection paused.'); return; }
  await send({ action: 'computer-connect' });
  for (;;) {
    if (paused || await locallyPaused()) { events?.close(); console.log('Computer connection paused.'); return; }
    let job: BuildJob | BrowseJob | null;
    try {
      if (!events) { await ensureAccess(); events = await watchAccountWork(credentials.origin, accessToken, credentials.computerId, credentials.secret, event => {
        if (!event || typeof event !== 'object') return;
        const message = event as { type?: unknown; nonce?: unknown };
        if (message.type === 'pause') paused = true;
        else if (message.type === 'probe' && typeof message.nonce === 'string') void send({ action: 'computer-probe-response', nonce: message.nonce }).catch(() => {});
      }); }
      if (paused) continue;
      job = await send({ action: 'computer-claim-build', snapshotStaging: true, sharedTransferV2: true, snapshotHandoffVersion: 1, removalVersion: 1 }) as BuildJob | BrowseJob | null;
      if (!job) { await events.wait(); continue; }
    } catch (error) {
      events?.close(); events = null;
      const message = error instanceof Error ? error.message : String(error);
      if (paused || (error as { status?: number })?.status === 410) { console.log('Computer connection paused.'); return; }
      if (/authorization expired|not linked to this account/i.test(message) || [401, 403].includes((error as { status?: number })?.status ?? 0)) throw error;
      console.error(`Account connection interrupted: ${message}`);
      // Restore a session the user explicitly left active, without querying for work while idle.
      await new Promise(resolve => setTimeout(resolve, 5000)); continue;
    }
    const update = (data: Record<string, unknown>) => send({ action: 'computer-update-build', jobId: job.id, update: { ...data, claimId: job.claimId } });
    let renewal: ReturnType<typeof setInterval> | undefined;
    const resumeHostedRetirement = async (built: { graphId: string }) => {
      let started = false;
      try {
        let target: any;
        for (;;) {
          target = await send({ action: 'computer-start-hosted-transfer', jobId: job.id, claimId: job.claimId, graphId: built.graphId, retain });
          if (!target.waiting) break;
          await update({ progress: { stage: 'waiting-for-hosted-storage' } });
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
        started = true;
        const endpoint = trustedUrl(target.endpoint), until = Date.now() + (job.kind === 'browse' ? 60 : (job.graph.hostedResources?.timeoutMinutes ?? 60)) * 60_000;
        for (;;) {
          let ready: Response | undefined;
          try { ready = await fetch(new URL('/ready', endpoint), { headers: { authorization: `Bearer ${target.token}` }, redirect: 'error' }); } catch { /* receiver is starting */ }
          if (ready?.ok) break;
          if (ready?.status === 403) throw new Error('Hosted graph transfer authorization was rejected');
          if (Date.now() >= until) throw new Error('Hosted graph transfer receiver did not become ready within its configured session');
          await update({ progress: { stage: 'waiting-for-hosted-storage' } });
          await new Promise(resolve => setTimeout(resolve, 3000));
        }
        const response = await fetch(new URL('/retire', endpoint), { method: 'POST', headers: { authorization: `Bearer ${target.token}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw new Error('Hosted graph retirement was not confirmed');
        const outcome = await response.json() as { retainedTargets?: string[] };
        const retainedLegacyTargets = [...new Set([...(job.kind === 'build' ? job.retainedLegacyTargets ?? [] : []), ...(outcome.retainedTargets ?? [])])];
        await update({ state: 'complete', result: built, hostedTransferred: true, ...(retainedLegacyTargets.length ? { retainedLegacyTargets } : {}) });
      } catch {
        await update({ progress: { stage: 'waiting-to-retry-graph-retirement' } }).catch(() => {});
      } finally {
        if (started) await send({ action: 'computer-stop-hosted-transfer', jobId: job.id, claimId: job.claimId, graphId: built.graphId }).catch(() => {});
      }
    };
    try {
      if (job.kind === 'build' && job.stage === 'cleanup') {
        if (job.graph.transfer?.kind === 'direct-hosted' && job.graph.storage.computer === 'hosted' && typeof job.cleanupResult?.graphId === 'string') await resumeHostedRetirement(job.cleanupResult as { graphId: string });
        else if (!await finishLinkedSnapshot(job, job.cleanupResult, update)) throw new Error('This graph retirement requires its storage computer');
        continue;
      }
      if (job.kind === 'browse') {
        const directory = path.resolve(job.path ?? os.homedir());
        const entries = await fs.readdir(directory, { withFileTypes: true });
        const candidates = await Promise.all(entries.map(async (entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }) => ({ name: entry.name, path: path.join(directory, entry.name), directory: entry.isDirectory() || (entry.isSymbolicLink() && await fs.stat(path.join(directory, entry.name)).then((stat: { isDirectory(): boolean }) => stat.isDirectory()).catch(() => false)) })));
        const folders = candidates.filter((entry: { directory: boolean }) => entry.directory).map((entry: { name: string; path: string }) => ({ name: entry.name, path: entry.path })).sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
        const roots = process.platform === 'win32' ? (await Promise.all('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async letter => { const root = `${letter}:\\`; return await fs.access(root).then(() => root).catch(() => null); }))).filter(Boolean) : ['/'];
        await update({ state: 'complete', result: { path: directory, parent: path.dirname(directory) === directory ? null : path.dirname(directory), roots, folders } });
        continue;
      }
      if (job.kind === 'build' && job.stage === 'transfer') {
        const built = job.result as { graphId?: unknown; sharedTransferClaim?: unknown } | undefined;
        if (typeof built?.graphId !== 'string' || job.graph.transfer?.kind !== 'shared-folder') throw new Error('The graph transfer has no shared-folder generation');
        if (job.claimScopedTransfer && (typeof built.sharedTransferClaim !== 'string' || !/^[a-f0-9]{32}$/u.test(built.sharedTransferClaim) || built.sharedTransferClaim !== job.sharedTransferClaim)) throw new Error('The graph transfer claim is unavailable');
        const staging = path.join(job.graph.transfer.storageLocation, '.di-transfers', job.claimScopedTransfer ? `${job.id}-${built.sharedTransferClaim}` : job.id);
        renewal = setInterval(() => { void update({ progress: { stage: 'transferring-to-storage' } }).catch(() => {}); }, 60_000);
        const { importLocalSourceGraph, reconcileAccountGraphStages } = await import('../intelligence/localGraphStore.js');
        if (job.snapshotStaging && job.graphLease && job.previousSnapshot && job.previousSnapshot.storage.computer === job.graph.storage.computer && job.previousSnapshot.storage.location === job.graph.storage.location) await reconcileAccountGraphStages(job.graph.storage.location, job.project.id, job.graph.id, job.previousSnapshot.graphId, async () => { await update({ progress: { stage: 'reconciling-graph-storage' } }); });
        await importLocalSourceGraph(staging, job.graph.storage.location, job.project.id, built.graphId, job.snapshotStaging && job.claimId ? `.di-account-stage-${job.graph.id}-${job.claimId}` : job.graph.name, retain, Boolean(job.snapshotStaging));
        if (renewal) clearInterval(renewal);
        if (!await finishLinkedSnapshot(job, built, update)) await update({ state: 'complete', result: built });
        await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      const result = await executeAccountGraphJob(job, scratchDir, retain, async () => (await send({ action: 'computer-github-token', jobId: job.id, claimId: job.claimId })).token as string | null, progress => update({ progress }), async () => { await update({ progress: { stage: 'reconciling-graph-storage' } }); });
      if (renewal) clearInterval(renewal);
      if (job.kind === 'build' && job.graph.transfer?.kind === 'direct-hosted' && job.graph.storage.computer === 'hosted') {
        const built = result as { graphId?: unknown };
        if (typeof built?.graphId !== 'string') throw new Error('The graph build did not return a generation');
        const graphId = built.graphId, staging = path.join(scratchDir, 'di-hosted-transfer', job.id);
        renewal = setInterval(() => { void update({ progress: { stage: 'transferring-to-hosted-storage' } }).catch(() => {}); }, 60_000);
        let started = false;
        try {
          let target: any, retryUntil = 0;
          for (;;) {
            try {
              target = await send({ action: 'computer-start-hosted-transfer', jobId: job.id, claimId: job.claimId, graphId, retain });
              if (!target.waiting) break;
              retryUntil = 0;
              await update({ progress: { stage: 'waiting-for-hosted-storage' } });
            } catch (error) {
              const status = (error as { status?: number })?.status;
              if (!(error instanceof TypeError) && !(typeof status === 'number' && status >= 500)) throw error;
              if (!retryUntil) retryUntil = Date.now() + (job.graph.hostedResources?.timeoutMinutes ?? 60) * 60_000;
              if (Date.now() >= retryUntil) throw error;
              await update({ progress: { stage: 'reconnecting-hosted-transfer' } }).catch(() => {});
            }
            await new Promise(resolve => setTimeout(resolve, 5000));
          }
          started = true;
          const endpoint = trustedUrl(target.endpoint), until = Date.now() + (job.graph.hostedResources?.timeoutMinutes ?? 60) * 60_000;
          let lastStatus = 0;
          for (;;) {
            let response: Response | undefined;
            try { response = await fetch(new URL('/ready', endpoint), { headers: { authorization: `Bearer ${target.token}` }, redirect: 'error' }); }
            catch { /* The Sandbox prepares its engine asynchronously. */ }
            if (response?.ok) break;
            if (response?.status === 403) throw new Error('Hosted graph transfer authorization was rejected');
            if (Date.now() - lastStatus >= 15_000) {
              lastStatus = Date.now();
              const status = await send({ action: 'computer-hosted-transfer-status', jobId: job.id, claimId: job.claimId, graphId });
              if (!status.running) throw new Error(status.error || 'Hosted graph transfer receiver stopped');
            }
            if (Date.now() >= until) throw new Error('Hosted graph transfer receiver did not become ready within its configured session');
            await new Promise(resolve => setTimeout(resolve, 3000));
          }
          const { sendGraphTransfer } = await import('./graphTransfer.js');
          await sendGraphTransfer({ root: staging, project: job.project.id, graphId, endpoint: endpoint.href, token: target.token,
            progress: (completed, total, bytes, totalBytes) => { void update({ progress: { stage: 'transferring-to-hosted-storage', completed, total, bytes, totalBytes } }).catch(() => {}); } });
          if (job.snapshotStaging && job.graphLease && (!job.previousSnapshot || (job.previousSnapshot.storage.computer === job.graph.storage.computer && job.previousSnapshot.storage.location === job.graph.storage.location))) {
            try {
              await update({ state: 'publishing', result: built, hostedTransferred: true });
              const retired = await fetch(new URL('/retire', endpoint), { method: 'POST', headers: { authorization: `Bearer ${target.token}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
              if (!retired.ok) throw new Error('Hosted graph retirement was not confirmed');
              const outcome = await retired.json() as { retainedTargets?: string[] };
              const retainedLegacyTargets = [...new Set([...(job.retainedLegacyTargets ?? []), ...(outcome.retainedTargets ?? [])])];
              await update({ state: 'complete', result: built, hostedTransferred: true, ...(retainedLegacyTargets.length ? { retainedLegacyTargets } : {}) });
              await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
            } catch { await update({ progress: { stage: 'waiting-to-retry-graph-retirement' } }).catch(() => {}); }
          } else {
            await update({ state: 'complete', result: built, hostedTransferred: true });
            await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
          }
          try { await send({ action: 'computer-stop-hosted-transfer', jobId: job.id, claimId: job.claimId, graphId }); started = false; } catch { /* The receiver also expires at the configured session duration. */ }
        } finally {
          if (renewal) clearInterval(renewal);
          if (started) await send({ action: 'computer-stop-hosted-transfer', jobId: job.id, claimId: job.claimId, graphId }).catch(() => {});
        }
      } else if (job.kind === 'investigation') {
        const bytes = Buffer.from(JSON.stringify(result), 'utf8'), size = 192 * 1024;
        const parts = Math.ceil(bytes.length / size);
        renewal = setInterval(() => { void update({ progress: { stage: 'transferring-investigation' } }).catch(() => {}); }, 60_000);
        for (let index = 0; index < parts; index++) await send({ action: 'computer-investigation-part', jobId: job.id, claimId: job.claimId, index, part: bytes.subarray(index * size, (index + 1) * size).toString('base64') });
        if (renewal) clearInterval(renewal);
        await update({ state: 'complete', resultParts: parts });
      } else if (job.kind === 'build' && await finishLinkedSnapshot(job, result, update)) { /* completed by the storage owner */ }
      else await update({ state: 'complete', result });
    } catch (error) {
      if (renewal) clearInterval(renewal);
      await update({ state: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  }
  } finally { clearInterval(pauseCheck); events?.close(); }
}
