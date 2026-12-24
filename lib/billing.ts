import { createHmac, timingSafeEqual } from 'node:crypto';
import { readEnv } from './auth';
import { PRO_CURRENCY, PRO_PRICE_CENTS } from './pro';
import type { AuthUser } from './types';

export type BillingConfig = {
  secretKey: string;
  webhookSecret: string;
  configured: boolean;
};

export async function getBillingConfig(): Promise<BillingConfig> {
  const [secretKey, webhookSecret] = await Promise.all([
    readEnv('STRIPE_SECRET_KEY'),
    readEnv('STRIPE_WEBHOOK_SECRET'),
  ]);
  return { secretKey, webhookSecret, configured: Boolean(secretKey) };
}

type StripeError = { error?: { message?: string } };

async function stripeRequest<T>(
  path: string,
  init: { method: 'GET' | 'POST'; params?: Record<string, string> },
): Promise<T> {
  const config = await getBillingConfig();
  if (!config.secretKey) throw new Error('Pro billing is not set up yet.');
  const headers: Record<string, string> = { Authorization: `Bearer ${config.secretKey}` };
  let url = `https://api.stripe.com${path}`;
  let body: string | undefined;
  if (init.method === 'POST') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.params ?? {}).toString();
  } else if (init.params) {
    url += `?${new URLSearchParams(init.params).toString()}`;
  }
  const response = await fetch(url, { method: init.method, headers, body });
  const data = (await response.json().catch(() => null)) as (T & StripeError) | null;
  if (!response.ok || !data) {
    throw new Error(data?.error?.message ?? `Stripe request failed (${response.status})`);
  }
  return data;
}

export type StripeSubscription = {
  id?: string;
  status?: string;
  customer?: string | { id?: string } | null;
  metadata?: Record<string, string> | null;
  current_period_end?: number;
  items?: { data?: Array<{ current_period_end?: number }> };
};

export function stripeCustomerId(sub: StripeSubscription): string | null {
  if (typeof sub.customer === 'string') return sub.customer;
  return sub.customer && typeof sub.customer.id === 'string' ? sub.customer.id : null;
}

/** Reads the period end from both the old and the new Stripe subscription shape. */
export function subscriptionPeriodEndMs(sub: StripeSubscription): number | null {
  const itemEnds = (sub.items?.data ?? [])
    .map((item) => item.current_period_end)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (itemEnds.length > 0) return Math.max(...itemEnds) * 1000;
  return typeof sub.current_period_end === 'number' && Number.isFinite(sub.current_period_end)
    ? sub.current_period_end * 1000
    : null;
}

export async function retrieveSubscription(id: string): Promise<StripeSubscription> {
  return stripeRequest<StripeSubscription>(
    `/v1/subscriptions/${encodeURIComponent(id)}`,
    { method: 'GET' },
  );
}

export async function createCheckoutSession(input: {
  user: AuthUser;
  customerId: string | null;
  origin: string;
}): Promise<{ id?: string; url?: string }> {
  const params: Record<string, string> = {
    mode: 'subscription',
    'line_items[0][price_data][currency]': PRO_CURRENCY,
    'line_items[0][price_data][unit_amount]': String(PRO_PRICE_CENTS),
    'line_items[0][price_data][recurring][interval]': 'month',
    'line_items[0][price_data][product_data][name]': 'SIGNAL Pro',
    'line_items[0][price_data][product_data][description]': 'No ads and API access',
    'line_items[0][quantity]': '1',
    client_reference_id: input.user.sub,
    'metadata[user_sub]': input.user.sub,
    'subscription_data[metadata][user_sub]': input.user.sub,
    success_url: `${input.origin}/?pro=success#pro`,
    cancel_url: `${input.origin}/?pro=cancelled#pro`,
    allow_promotion_codes: 'true',
  };
  if (input.customerId) params.customer = input.customerId;
  else params.customer_email = input.user.email;
  return stripeRequest<{ id?: string; url?: string }>('/v1/checkout/sessions', {
    method: 'POST',
    params,
  });
}

export async function createPortalSession(
  customerId: string,
  origin: string,
): Promise<{ url?: string }> {
  return stripeRequest<{ url?: string }>('/v1/billing_portal/sessions', {
    method: 'POST',
    params: { customer: customerId, return_url: `${origin}/?pro=portal#pro` },
  });
}

/** Checks the Stripe-Signature header against the raw request body. */
export function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
): boolean {
  if (!header) return false;
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=');
    if (key === 't' && value) timestamp = value;
    if (key === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || signatures.length === 0) return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
  const expected = Buffer.from(
    createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex'),
  );
  return signatures.some((signature) => {
    const given = Buffer.from(signature);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
