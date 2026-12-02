import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withDirectoryLock } from '../util/fs.js';
import { trustedUrl, protect, postForm, authorizeInBrowser } from './localBrowserAuth.js';

type ReleaseCredentials = { origin: string; clientId: string; tokenEndpoint: string; refreshToken: string };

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
export async function signInPreviewReleases(home: string, workbench: string, openVerification?: (url: string) => void, signal?: AbortSignal): Promise<void> {
  await authorizeInBrowser(workbench, openVerification, async (origin, config, discovery, tokens) => {
    const timeout = AbortSignal.timeout(20_000);
    const response = await fetch(new URL('/account/releases/access', origin), { headers: { authorization: `Bearer ${tokens.access_token}` }, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok || (await response.json() as { allowed?: boolean }).allowed !== true) throw new Error('This Preview account is not linked to an owner-granted Main developer account');
    await withDirectoryLock(path.join(home, '.release-credential.lock'), () => { signal?.throwIfAborted(); return saveReleaseCredentials(home, { origin, clientId: config.clientId, tokenEndpoint: discovery.token_endpoint, refreshToken: tokens.refresh_token }); });
    return 'Preview release sign-in complete. Return to the DI launcher.';
  }, signal);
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
