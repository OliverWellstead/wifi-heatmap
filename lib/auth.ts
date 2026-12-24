import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import type { AuthUser } from './types';

export const SESSION_COOKIE = 'signal_session';
export const OAUTH_COOKIE = 'signal_oauth';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const OAUTH_TTL_MS = 10 * 60 * 1000;

/** Cloudflare Workers cannot reuse a socket across requests. */
function isWorkersRuntime(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

/**
 * Reads a secret from the Cloudflare binding first (Workers), then from
 * process.env (local Node dev and .dev.vars in wrangler preview).
 */
export async function readEnv(name: string): Promise<string> {
  if (isWorkersRuntime()) {
    try {
      const { getCloudflareContext } = await import('@opennextjs/cloudflare');
      const value = (getCloudflareContext().env as Record<string, unknown>)[name];
      if (typeof value === 'string' && value.length > 0) return value;
    } catch {
      /* fall back to process.env */
    }
  }
  return process.env[name] ?? '';
}

export async function getAuthConfig(): Promise<{
  clientId: string;
  clientSecret: string;
  secret: string;
  configured: boolean;
}> {
  const [clientId, clientSecret, secret] = await Promise.all([
    readEnv('GOOGLE_CLIENT_ID'),
    readEnv('GOOGLE_CLIENT_SECRET'),
    readEnv('AUTH_SECRET'),
  ]);
  return {
    clientId,
    clientSecret,
    secret,
    configured: Boolean(clientId && clientSecret && secret),
  };
}

/* ------------------------------------------------------------------ */
/* Signed cookies (HMAC-SHA256)                                        */
/* ------------------------------------------------------------------ */

export async function signToken(
  payload: Record<string, unknown>,
  secret: string,
): Promise<string> {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

export async function verifyToken<T extends { exp?: unknown }>(
  token: string,
  secret: string,
): Promise<T | null> {
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;

  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
    if (typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

type SessionPayload = { user?: Partial<AuthUser>; exp?: unknown };
type OAuthPayload = { state?: string; verifier?: string; next?: string; exp?: unknown };

export async function createSessionToken(user: AuthUser, secret: string): Promise<string> {
  return signToken({ user, exp: Date.now() + SESSION_TTL_MS }, secret);
}

export async function createOAuthToken(
  data: { state: string; verifier: string; next: string },
  secret: string,
): Promise<string> {
  return signToken({ ...data, exp: Date.now() + OAUTH_TTL_MS }, secret);
}

export async function readOAuthToken(token: string, secret: string): Promise<OAuthPayload | null> {
  return verifyToken<OAuthPayload>(token, secret);
}

export async function readSessionUser(): Promise<AuthUser | null> {
  try {
    const store = await cookies();
    const token = store.get(SESSION_COOKIE)?.value;
    if (!token) return null;
    const config = await getAuthConfig();
    if (!config.secret) return null;
    const payload = await verifyToken<SessionPayload>(token, config.secret);
    const user = payload?.user;
    if (!user || typeof user.sub !== 'string' || typeof user.email !== 'string') return null;
    return {
      sub: user.sub,
      email: user.email,
      name: typeof user.name === 'string' && user.name ? user.name : user.email,
      picture: typeof user.picture === 'string' ? user.picture : null,
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* OAuth helpers                                                       */
/* ------------------------------------------------------------------ */

export function makeState(): string {
  return randomBytes(16).toString('hex');
}

export function makeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

export function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Only same-site paths are allowed after sign-in. */
export function safeNextPath(value: string | null): string {
  if (!value) return '/';
  return value.startsWith('/') && !value.startsWith('//') ? value : '/';
}

export function isHttps(request: Request): boolean {
  try {
    if (new URL(request.url).protocol === 'https:') return true;
  } catch {
    /* ignore malformed URLs */
  }
  return (request.headers.get('x-forwarded-proto') ?? '').split(',')[0].trim() === 'https';
}
