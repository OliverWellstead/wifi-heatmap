import { readSessionUser } from '@/lib/auth';
import { createPortalSession, getBillingConfig } from '@/lib/billing';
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
    if (!current?.stripeCustomerId) {
      return Response.json({ error: 'No subscription found for this account.' }, { status: 400 });
    }
    const origin = new URL(request.url).origin;
    const session = await createPortalSession(current.stripeCustomerId, origin);
    if (!session.url) throw new Error('Stripe did not return a billing link.');
    return Response.json({ url: session.url }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] billing portal failed', error);
    const message = error instanceof Error ? error.message : 'Could not open billing settings.';
    return Response.json({ error: message }, { status: 502 });
  }
}
