import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { Redis } from '@upstash/redis';

// Main owns grants and issued link credentials. Preview owns only its
// account-to-credential association; neither account is matched by email.
function store() {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim() || process.env.KV_REST_API_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim() || process.env.KV_REST_API_TOKEN?.trim();
  const scope = process.env.DEVINT_ACCOUNT_NAMESPACE?.trim();
  if (!url || !token || !scope || !/^[A-Za-z0-9_-]+$/u.test(scope)) throw new Error('Developer access storage is not configured');
  return { redis: new Redis({ url, token, enableTelemetry: false }), root: `di:developer-access:${scope}` };
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function subjectId(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 512) throw new Error('Invalid account identity');
  return digest(value);
}
function linkParts(value: unknown): [string, string] {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/u.test(value)) throw new Error('Invalid developer link');
  return value.split('.') as [string, string];
}
function encryptionKey(): Buffer {
  const key = process.env.DEVINT_PREVIEW_LINK_KEY?.trim() ?? '';
  if (!/^[a-fA-F0-9]{64}$/u.test(key)) throw new Error('Preview account linking is not configured');
  return Buffer.from(key, 'hex');
}
function encrypt(value: string): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const content = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), content]).toString('base64url');
}
function decrypt(value: string): string {
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length < 29 || bytes.length > 1024) throw new Error('Invalid stored developer link');
  const cipher = createDecipheriv('aes-256-gcm', encryptionKey(), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
}
function mainOrigin(): URL {
  const raw = process.env.DEVINT_MAIN_ACCOUNT_ORIGIN?.trim() ?? '';
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.origin !== raw || url.username || url.password) throw new Error('Main account service is not configured');
  return url;
}

/** Owner authorization is an exact provider identity, never an email match. */
export function isDeveloperOwner(userId: string): boolean {
  const owner = process.env.DEVINT_DEVELOPER_OWNER_USER_ID?.trim();
  return Boolean(owner && owner === userId);
}
export async function setDeveloperGrant(userId: string, enabled: boolean): Promise<void> {
  const { redis, root } = store(), subject = subjectId(userId);
  if (enabled) await redis.sadd(`${root}:grants`, subject); else await redis.srem(`${root}:grants`, subject);
}
export async function hasDeveloperGrant(userId: string): Promise<boolean> {
  const { redis, root } = store();
  return await redis.sismember(`${root}:grants`, subjectId(userId)) === 1;
}
export async function issueDeveloperLinkCode(userId: string): Promise<string> {
  const { redis, root } = store(), code = randomBytes(32).toString('base64url'), subject = subjectId(userId);
  // Bound issuance by the signed-in identity rather than accepting unlimited
  // live bearer codes from one account. Expiration also recovers after crashes.
  const issued = await redis.eval<unknown[], number>(`if not redis.call('SET',KEYS[1],'1','EX',30,'NX') then return 0 end; if not redis.call('SET',KEYS[2],ARGV[1],'EX',300,'NX') then return 0 end; redis.call('ZREMRANGEBYSCORE',KEYS[3],'-inf',ARGV[3]-300000); redis.call('ZADD',KEYS[3],ARGV[3],ARGV[2]); redis.call('EXPIRE',KEYS[3],600); return 1`, [`${root}:issue-limit:${subject}`, `${root}:code:${digest(code)}`, `${root}:subject-codes:${subject}`], [subject, digest(code), Date.now()]);
  if (issued !== 1) throw new Error('Please wait before creating another linking code');
  return code;
}
/** A code is bound atomically to one Preview reservation; retries return the same credential. */
export async function redeemDeveloperLinkCode(code: unknown, nonce: unknown): Promise<string> {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(code)) throw new Error('Invalid or expired linking code');
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(nonce)) throw new Error('Invalid linking reservation');
  const { redis, root } = store();
  const id = createHmac('sha256', code).update(`link-id:${nonce}`).digest('hex').slice(0, 32);
  const secret = createHmac('sha256', code).update(`link-secret:${nonce}`).digest('base64url');
  const ok = await redis.eval<unknown[], number>(`local subject=redis.call('GET',KEYS[1]); if not subject then return 0 end; local bound=redis.call('GET',KEYS[3]); if bound then if bound~=ARGV[4] then return 0 end; if not redis.call('HGET',KEYS[2],ARGV[1]) then return 0 end; return 1 end; local ttl=redis.call('TTL',KEYS[1]); if ttl<=0 then return 0 end; redis.call('SET',KEYS[3],ARGV[4],'EX',ttl); redis.call('HSET',KEYS[2],ARGV[1],cjson.encode({subject=subject,digest=ARGV[2]})); redis.call('SADD',ARGV[3]..subject,ARGV[1]); return 1`, [`${root}:code:${digest(code)}`, `${root}:links`, `${root}:code-binding:${digest(code)}`], [id, digest(secret), `${root}:subject-links:`, digest(nonce)]);
  if (ok !== 1) throw new Error('Invalid or expired linking code');
  return `${id}.${secret}`;
}
/** A link credential can check entitlement or revoke itself, never access Main data. */
export async function inspectDeveloperLink(link: unknown): Promise<boolean> {
  const [id, secret] = linkParts(link), { redis, root } = store();
  const result = await redis.eval<unknown[], number>(`local raw=redis.call('HGET',KEYS[1],ARGV[1]); if not raw then return 0 end; local item=cjson.decode(raw); if item.digest~=ARGV[2] then return 0 end; return redis.call('SISMEMBER',KEYS[2],item.subject)`, [`${root}:links`, `${root}:grants`], [id, digest(secret)]);
  return result === 1;
}
export async function revokeDeveloperLink(link: unknown): Promise<void> {
  const [id, secret] = linkParts(link), { redis, root } = store();
  await redis.eval<unknown[], number>(`local raw=redis.call('HGET',KEYS[1],ARGV[1]); if not raw then return 0 end; local item=cjson.decode(raw); if item.digest~=ARGV[2] then return 0 end; redis.call('HDEL',KEYS[1],ARGV[1]); redis.call('SREM',ARGV[3]..item.subject,ARGV[1]); return 1`, [`${root}:links`], [id, digest(secret), `${root}:subject-links:`]);
}
export async function revokeAllDeveloperLinks(userId: string): Promise<void> {
  const { redis, root } = store(), subject = subjectId(userId);
  await redis.eval<unknown[], number>(`local ids=redis.call('SMEMBERS',KEYS[2]); for _,id in ipairs(ids) do redis.call('HDEL',KEYS[1],id) end; local codes=redis.call('ZRANGE',KEYS[3],0,-1); for _,code in ipairs(codes) do redis.call('DEL',ARGV[1]..code,ARGV[2]..code) end; redis.call('DEL',KEYS[2],KEYS[3]); return #ids`, [`${root}:links`, `${root}:subject-links:${subject}`, `${root}:subject-codes:${subject}`], [`${root}:code:`, `${root}:code-binding:`]);
}
async function mainRequest(action: string, value: string, nonce?: string): Promise<any> {
  const response = await fetch(new URL('/account/developer-link/exchange', mainOrigin()), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, value, nonce }), redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('Main developer access could not be verified');
  return await response.json();
}
export async function attachPreviewAccount(userId: string, code: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(code)) throw new Error('Invalid or expired linking code');
  const { redis, root } = store(), key = `${root}:preview:${subjectId(userId)}`;
  // Reserve before consuming the code so concurrent requests cannot silently
  // replace an existing association or attach two Main accounts.
  const proposed = `pending:${digest(code)}:${randomBytes(32).toString('base64url')}`;
  const reservation = await redis.set(key, proposed, { ex: 300, nx: true }) === 'OK' ? proposed : await redis.get<string>(key);
  if (!reservation?.startsWith(`pending:${digest(code)}:`)) throw new Error('This Preview account is already linked or another link is in progress');
  const nonce = reservation.split(':')[2];
  const result = await mainRequest('redeem', code, nonce);
  const link = result.link; linkParts(link);
  const saved = await redis.eval<unknown[], number>(`if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end; redis.call('SET',KEYS[1],ARGV[2]); return 1`, [key], [reservation, encrypt(link)]);
  if (saved !== 1) {
    // A concurrent retry may have stored the same link first. Never revoke it.
    const current = await redis.get<string>(key);
    if (!current || current.startsWith('pending:') || decrypt(current) !== link) throw new Error('Preview link reservation expired');
  }
}
async function previewLink(userId: string): Promise<string | null> {
  const { redis, root } = store(), value = await redis.get<string>(`${root}:preview:${subjectId(userId)}`);
  if (!value || value.startsWith('pending:')) return null;
  return decrypt(value);
}
export async function previewDeveloperAllowed(userId: string): Promise<boolean> {
  const link = await previewLink(userId);
  if (!link) return false;
  return (await mainRequest('inspect', link)).allowed === true;
}
export async function unlinkPreviewAccount(userId: string): Promise<void> {
  const { redis, root } = store(), key = `${root}:preview:${subjectId(userId)}`, value = await redis.get<string>(key);
  if (!value) return;
  if (value.startsWith('pending:')) throw new Error('A link is still in progress');
  await mainRequest('revoke', decrypt(value));
  await redis.eval<unknown[], number>(`if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end; return 0`, [key], [value]);
}
