import { createHash } from 'node:crypto';
import { API_DAILY_LIMIT, isProStatus } from '@/lib/pro';
import {
  getApiKeyByHash,
  getSnapshot,
  getSubscription,
  incrementApiUsage,
} from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function nextUtcMidnightMs(): number {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

function errorJson(message: string, status: number, headers: Record<string, string> = {}) {
  return Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export async function GET(request: Request) {
  const auth = request.headers.get('authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
  const rawKey = bearer || new URL(request.url).searchParams.get('key')?.trim() || '';
  if (!rawKey) {
    return errorJson('Missing API key. Send Authorization: Bearer <key>.', 401);
  }

  try {
    const keyHash = createHash('sha256').update(rawKey).digest('hex');
    const key = await getApiKeyByHash(keyHash);
    if (!key || key.revokedAt != null) {
      return errorJson('Invalid API key.', 401);
    }

    const subscription = await getSubscription(key.userSub);
    if (!subscription || !isProStatus(subscription.status)) {
      return errorJson('This API key needs an active Pro subscription.', 403);
    }

    const today = new Date().toISOString().slice(0, 10);
    const used = key.day === today ? key.dayCount : 0;
    const resetSeconds = Math.floor(nextUtcMidnightMs() / 1000);
    if (used >= API_DAILY_LIMIT) {
      const retryAfter = Math.max(1, Math.ceil((resetSeconds * 1000 - Date.now()) / 1000));
      return errorJson(`Daily API limit reached (${API_DAILY_LIMIT} requests a day).`, 429, {
        'Retry-After': String(retryAfter),
        'X-RateLimit-Limit': String(API_DAILY_LIMIT),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(resetSeconds),
      });
    }

    const count = await incrementApiUsage(key.id, today);
    const remaining = Math.max(0, API_DAILY_LIMIT - count);
    const snapshot = await getSnapshot();
    return Response.json(
      {
        ...snapshot,
        api: {
          plan: 'pro',
          limitPerDay: API_DAILY_LIMIT,
          usedToday: count,
          remainingToday: remaining,
        },
      },
      {
        headers: {
          'Cache-Control': 'no-store',
          'X-RateLimit-Limit': String(API_DAILY_LIMIT),
          'X-RateLimit-Remaining': String(remaining),
          'X-RateLimit-Reset': String(resetSeconds),
        },
      },
    );
  } catch (error) {
    console.error('[signal] v1 results failed', error);
    return errorJson('Could not load results.', 503);
  }
}
