import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import {
  OAUTH_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  createSessionToken,
  getAuthConfig,
  isHttps,
  readOAuthToken,
  safeNextPath,
} from '@/lib/auth';
import type { AuthUser } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = url.origin;

  const fail = () => {
    const response = NextResponse.redirect(new URL('/?auth=failed', origin));
    response.cookies.set(OAUTH_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
    });
    return response;
  };

  const config = await getAuthConfig();
  if (!config.configured) {
    return NextResponse.redirect(new URL('/?auth=unconfigured', origin));
  }

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state || url.searchParams.get('error')) return fail();

  const store = await cookies();
  const raw = store.get(OAUTH_COOKIE)?.value;
  if (!raw) return fail();

  const saved = await readOAuthToken(raw, config.secret);
  if (!saved || saved.state !== state || !saved.verifier) return fail();

  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: `${origin}/api/auth/google/callback`,
        grant_type: 'authorization_code',
        code_verifier: saved.verifier,
      }),
    });
    if (!tokenResponse.ok) {
      console.error('[signal] google token exchange failed', tokenResponse.status);
      return fail();
    }
    const tokenData = (await tokenResponse.json()) as { access_token?: string };
    if (!tokenData.access_token) return fail();

    const infoResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!infoResponse.ok) return fail();
    const info = (await infoResponse.json()) as {
      sub?: string;
      email?: string;
      name?: string;
      picture?: string;
    };
    if (!info.sub || !info.email) return fail();

    const user: AuthUser = {
      sub: info.sub,
      email: info.email,
      name: info.name?.trim() || info.email.split('@')[0],
      picture: info.picture ?? null,
    };

    const sessionToken = await createSessionToken(user, config.secret);
    const response = NextResponse.redirect(new URL(safeNextPath(saved.next ?? '/'), origin));
    response.cookies.set(SESSION_COOKIE, sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: isHttps(request),
      maxAge: SESSION_TTL_MS / 1000,
    });
    response.cookies.set(OAUTH_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
    });
    return response;
  } catch (error) {
    console.error('[signal] google sign-in failed', error);
    return fail();
  }
}
