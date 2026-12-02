import { spawnSync } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

type Discovery = { authorization_endpoint: string; token_endpoint: string };

export function trustedUrl(raw: string, allowLocal = false): URL {
  const url = new URL(raw);
  if (url.username || url.password || (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Use an HTTPS Workbench or a local loopback address');
  return url;
}
export function protect(text: string, decrypt = false): string {
  if (process.platform !== 'win32') return text;
  const script = decrypt
    ? '$v=[Convert]::FromBase64String([Console]::In.ReadToEnd());[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))'
    : '$v=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd());[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Security;${script}`], { input: text, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || !result.stdout) throw new Error('Could not access this Windows user’s protected credential store');
  return result.stdout;
}
export async function postForm(url: string, form: Record<string, string>, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(trustedUrl(url), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form), redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const result = await response.json() as any;
  if (!response.ok && !result.error) throw new Error(`Authorization request failed (${response.status})`);
  return result;
}
/** Use a verified provider and loopback PKCE flow for a local account operation. */
export async function authorizeInBrowser(workbench: string, openVerification: ((url: string) => void) | undefined,
  complete: (origin: string, config: { issuer: string; clientId: string }, discovery: Discovery, tokens: any) => Promise<string>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const origin = trustedUrl(workbench, true).origin;
  const configResponse = await fetch(new URL('/account/client-config', origin), { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  if (!configResponse.ok) throw new Error('This Workbench does not yet offer computer linking');
  const config = await configResponse.json() as { issuer: string; clientId: string };
  const issuer = trustedUrl(config.issuer);
  const discoveryResponse = await fetch(new URL('/.well-known/openid-configuration', issuer), { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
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
  const cancel = () => rejectCode(new Error('Sign-in cancelled'));
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (signal?.aborted) cancel();
    const authorization = trustedUrl(discovery.authorization_endpoint);
    authorization.search = new URLSearchParams({ client_id: config.clientId, response_type: 'code', redirect_uri: redirectUri, scope: 'openid profile offline_access', state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    if (!signal?.aborted) {
      console.log('Continue sign-in in your browser.');
      openVerification(authorization.href);
    }
    const code = await codePromise;
    const tokens = await postForm(discovery.token_endpoint, { client_id: config.clientId, grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }, signal);
    if (tokens.error || !tokens.access_token || !tokens.refresh_token) throw new Error(`Authorization did not complete: ${tokens.error || 'missing credentials'}`);
    const message = await complete(origin, config, discovery, tokens);
    callbackResponse?.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    callbackResponse?.end(`<!doctype html><title>Development Intelligence</title><script>history.replaceState(null, "", "/di-auth/callback")</script><p>${message}</p>`);
  } catch (error) {
    if (callbackResponse && !callbackResponse.headersSent) { callbackResponse.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); callbackResponse.end('Sign-in did not complete. Return to DI and try again.'); }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    await new Promise<void>(resolve => callback.close(() => resolve()));
  }
}
