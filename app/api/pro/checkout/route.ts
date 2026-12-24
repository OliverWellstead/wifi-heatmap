import { readSessionUser } from '@/lib/auth';
import { createCheckoutSession, getBillingConfig } from '@/lib/billing';
import { getSubscription } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const user = await readSessionUser();
  if (!user) {
    return Response.json({ error: 'Sign in with Google first.' }, { status: 401 });
  }

  const billing = await getBillingConfig();
  if (!billing.configured) {
    return Response.json({ error: 'Pro billing is not set up yet.' }, { status: 503 });
  }

  try {
    const current = await getSubscription(user.sub);
    const origin = new URL(request.url).origin;
    const session = await createCheckoutSession({
      user,
      customerId: current?.stripeCustomerId ?? null,
      origin,
    });
    if (!session.url) throw new Error('Stripe did not return a checkout link.');
    return Response.json({ url: session.url }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] checkout failed', error);
    const message = error instanceof Error ? error.message : 'Could not start checkout.';
    return Response.json({ error: message }, { status: 502 });
  }
}
