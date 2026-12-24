import {
  getBillingConfig,
  retrieveSubscription,
  stripeCustomerId,
  subscriptionPeriodEndMs,
  verifyStripeSignature,
  type StripeSubscription,
} from '@/lib/billing';
import { findSubscriptionByStripe, saveSubscription } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type StripeEvent = {
  type?: string;
  data?: { object?: Record<string, unknown> };
};

export async function POST(request: Request) {
  const billing = await getBillingConfig();
  if (!billing.secretKey || !billing.webhookSecret) {
    return Response.json({ error: 'Billing is not set up' }, { status: 503 });
  }

  const payload = await request.text();
  const signature = request.headers.get('stripe-signature');
  if (!verifyStripeSignature(payload, signature, billing.webhookSecret)) {
    return Response.json({ error: 'Invalid signature' }, { status: 400 });
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  try {
    const type = event.type ?? '';
    const object = (event.data?.object ?? {}) as Record<string, unknown>;

    if (type === 'checkout.session.completed') {
      const metadata = (object.metadata ?? {}) as Record<string, unknown>;
      const userSub = typeof metadata.user_sub === 'string' ? metadata.user_sub : null;
      const customerId = typeof object.customer === 'string' ? object.customer : null;
      const subscriptionId = typeof object.subscription === 'string' ? object.subscription : null;
      if (userSub && subscriptionId) {
        const subscription = await retrieveSubscription(subscriptionId);
        await saveSubscription({
          userSub,
          stripeCustomerId: customerId ?? stripeCustomerId(subscription),
          stripeSubscriptionId: subscriptionId,
          status: subscription.status ?? 'active',
          currentPeriodEnd: subscriptionPeriodEndMs(subscription),
        });
      }
    } else if (
      type === 'customer.subscription.created' ||
      type === 'customer.subscription.updated' ||
      type === 'customer.subscription.deleted'
    ) {
      const eventSub = object as StripeSubscription;
      const eventId = typeof object.id === 'string' ? object.id : null;
      // Always read the current object so an older event cannot undo newer state.
      let subscription = eventSub;
      if (eventId) {
        try {
          subscription = await retrieveSubscription(eventId);
        } catch (error) {
          console.error('[signal] stripe subscription fetch failed, using event data', error);
        }
      }
      const metadata = (subscription.metadata ?? {}) as Record<string, unknown>;
      let userSub = typeof metadata.user_sub === 'string' ? metadata.user_sub : null;
      if (!userSub) {
        const match = await findSubscriptionByStripe({
          subscriptionId: subscription.id ?? eventId,
          customerId: stripeCustomerId(subscription),
        });
        userSub = match?.userSub ?? null;
      }
      if (userSub) {
        const status =
          type === 'customer.subscription.deleted'
            ? 'canceled'
            : subscription.status ?? 'inactive';
        await saveSubscription({
          userSub,
          stripeCustomerId: stripeCustomerId(subscription),
          stripeSubscriptionId: subscription.id ?? eventId,
          status,
          currentPeriodEnd: subscriptionPeriodEndMs(subscription),
        });
      }
    }

    return Response.json({ received: true });
  } catch (error) {
    console.error('[signal] stripe webhook failed', error);
    return Response.json({ error: 'Webhook handling failed' }, { status: 500 });
  }
}
