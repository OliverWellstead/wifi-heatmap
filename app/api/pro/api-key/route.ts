import { createHash, randomBytes } from 'node:crypto';
import { readSessionUser } from '@/lib/auth';
import { API_DAILY_LIMIT, isProStatus } from '@/lib/pro';
import { createApiKey, getApiKey, getSubscription, revokeApiKeys } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const user = await readSessionUser();
  if (!user) return Response.json({ error: 'Sign in with Google first.' }, { status: 401 });
  try {
    const [subscription, apiKey] = await Promise.all([
      getSubscription(user.sub),
      getApiKey(user.sub),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    return Response.json(
      {
        active: isProStatus(subscription?.status),
        apiKey: apiKey
          ? {
              prefix: apiKey.prefix,
              createdAt: apiKey.createdAt,
              usedToday: apiKey.day === today ? apiKey.dayCount : 0,
              dailyLimit: API_DAILY_LIMIT,
            }
          : null,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('[signal] api key lookup failed', error);
    return Response.json({ error: 'Could not read the API key.' }, { status: 503 });
  }
}

export async function POST() {
  const user = await readSessionUser();
  if (!user) return Response.json({ error: 'Sign in with Google first.' }, { status: 401 });
  try {
    const subscription = await getSubscription(user.sub);
    if (!isProStatus(subscription?.status)) {
      return Response.json({ error: 'An active Pro subscription is needed.' }, { status: 403 });
    }

    const key = `sig_pro_${randomBytes(24).toString('hex')}`;
    const prefix = key.slice(0, 16);
    const keyHash = createHash('sha256').update(key).digest('hex');
    await createApiKey({
      id: randomBytes(8).toString('hex'),
      userSub: user.sub,
      keyHash,
      prefix,
      createdAt: Date.now(),
    });
    return Response.json(
      { key, prefix, dailyLimit: API_DAILY_LIMIT },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('[signal] api key create failed', error);
    return Response.json({ error: 'Could not create an API key.' }, { status: 503 });
  }
}

export async function DELETE() {
  const user = await readSessionUser();
  if (!user) return Response.json({ error: 'Sign in with Google first.' }, { status: 401 });
  try {
    await revokeApiKeys(user.sub);
    return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] api key revoke failed', error);
    return Response.json({ error: 'Could not revoke the API key.' }, { status: 503 });
  }
}
