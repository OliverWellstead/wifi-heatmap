import { getAuthConfig, readSessionUser } from '@/lib/auth';
import { getBillingConfig } from '@/lib/billing';
import { API_DAILY_LIMIT, isProStatus } from '@/lib/pro';
import { getApiKey, getSubscription } from '@/lib/store';
import type { ProInfo } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const [config, billing, user] = await Promise.all([
    getAuthConfig(),
    getBillingConfig(),
    readSessionUser(),
  ]);

  let pro: ProInfo = {
    active: false,
    status: null,
    currentPeriodEnd: null,
    billingConfigured: billing.configured,
    apiKey: null,
  };

  if (user) {
    try {
      const [subscription, apiKey] = await Promise.all([
        getSubscription(user.sub),
        getApiKey(user.sub),
      ]);
      const today = new Date().toISOString().slice(0, 10);
      pro = {
        active: isProStatus(subscription?.status),
        status: subscription?.status ?? null,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        billingConfigured: billing.configured,
        apiKey: apiKey
          ? {
              prefix: apiKey.prefix,
              createdAt: apiKey.createdAt,
              usedToday: apiKey.day === today ? apiKey.dayCount : 0,
              dailyLimit: API_DAILY_LIMIT,
            }
          : null,
      };
    } catch (error) {
      console.error('[signal] account lookup failed', error);
    }
  }

  return Response.json(
    { configured: config.configured, user, pro },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
