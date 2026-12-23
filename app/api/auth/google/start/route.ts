import { NextResponse } from 'next/server';
import {
  OAUTH_COOKIE,
  OAUTH_TTL_MS,
  challengeFor,
  createOAuthToken,
  getAuthConfig,
  isHttps,
  makeState,
  makeVerifier,
  safeNextPath,
} from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = url.origin;
  const next = safeNextPath(url.searchParams.get('next'));
  const config = await getAuthConfig();

  if (!config.configured) {
    return NextResponse.redirect(new URL('/?auth=unconfigured', origin));
  }

  const state = makeState();
  const verifier = makeVerifier();

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', config.clientId);
  authUrl.searchParams.set('redirect_uri', `${origin}/api/auth/google/callback`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid email profile');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', challengeFor(verifier));
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('prompt', 'select_account');

  const response = NextResponse.redirect(authUrl);
  const token = await createOAuthToken({ state, verifier, next }, config.secret);
  response.cookies.set(OAUTH_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: isHttps(request),
    maxAge: OAUTH_TTL_MS / 1000,
  });
  return response;
}
