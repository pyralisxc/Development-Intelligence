import { createClerkClient, verifyToken } from '@clerk/backend';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface AccountIdentity { userId: string; tokenType: 'session_token' | 'oauth_token'; }

/** validateHost has already checked the request host before this is called. */
export function accountOrigin(req: IncomingMessage): string {
  if (process.env.VERCEL === '1') return new URL(`https://${String(req.headers.host ?? '')}`).origin;
  const configured = process.env.DEVINT_PUBLIC_BASE_URL?.trim();
  if (!configured) throw new Error('Account origin is not configured');
  return new URL(configured).origin;
}

/** Authenticate with Clerk before resolving any account-owned data. */
export async function authenticateAccount(req: IncomingMessage, res: ServerResponse): Promise<AccountIdentity | null> {
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  const publishableKey = process.env.CLERK_PUBLISHABLE_KEY?.trim();
  const origin = accountOrigin(req);
  if (!secretKey || !publishableKey || !origin) {
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: 'Account sign-in is not configured' }));
    return null;
  }
  const base = new URL(origin);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else if (typeof value === 'string') headers.set(key, value);
  }
  const url = new URL(req.url ?? '/', base);
  // The configured origin, not the incoming Host or forwarding headers, establishes the frontend authority.
  if (url.origin !== base.origin) throw new Error('Invalid account request URL');
  const client = createClerkClient({ secretKey, publishableKey });
  const state = await client.authenticateRequest(new Request(url, { method: req.method ?? 'GET', headers }), {
    acceptsToken: ['session_token', 'oauth_token'], authorizedParties: [base.origin],
  });
  if (state.status === 'handshake') {
    const location = state.headers.get('location');
    if (!location) throw new Error('Clerk handshake did not provide a destination');
    state.headers.forEach((value, key) => res.setHeader(key, value));
    res.writeHead(307); res.end(); return null;
  }
  if (!state.isAuthenticated) {
    if (state.reason === 'unexpected-error') {
      const session = headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith('__session='))?.slice('__session='.length);
      if (session) {
        try { await verifyToken(session, { secretKey, authorizedParties: [base.origin] }); console.warn('account-auth-verification', { outcome: 'verified' }); }
        catch (error) { const message = error instanceof Error ? error.message : ''; const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined; console.warn('account-auth-verification', { outcome: 'failed', name: error instanceof Error ? error.name : typeof error, messageKind: message === 'fetch failed' ? 'fetch-failed' : message.includes('Invalid URL') ? 'invalid-url' : message.includes('Cannot read properties') ? 'missing-property' : 'other', keyFormat: { livePrefix: secretKey.startsWith('sk_live_'), asciiOnly: /^[\x20-\x7e]+$/.test(secretKey), hasWhitespace: /\s/.test(secretKey) }, words: ['fetch', 'headers', 'header', 'ByteString', 'convert', 'character', 'invalid', 'undefined', 'function', 'crypto', 'response', 'JSON', 'URL', 'argument', 'null', 'string', 'key'].filter(word => message.toLowerCase().includes(word.toLowerCase())), causeCode: ['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(cause?.code ?? '') ? cause?.code : null }); }
      } else console.warn('account-auth-verification', { outcome: 'no-session-cookie' });
    }
    console.warn('account-auth-rejected', { reason: state.reason });
    res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: 'Sign in to continue' })); return null;
  }
  const auth = state.toAuth();
  if (!auth || !('userId' in auth) || !auth.userId || (state.tokenType !== 'session_token' && state.tokenType !== 'oauth_token')) {
    res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: 'This account token cannot access the workspace' })); return null;
  }
  if (state.tokenType === 'oauth_token') {
    const clientId = process.env.CLERK_DEVICE_CLIENT_ID?.trim();
    if (!clientId || !('clientId' in auth) || auth.clientId !== clientId || !('scopes' in auth) || !auth.scopes?.includes('profile')) {
      res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'This OAuth client cannot access DI computers' })); return null;
    }
  }
  return { userId: auth.userId, tokenType: state.tokenType };
}
