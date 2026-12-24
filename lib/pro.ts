/** Shared Pro plan constants (safe for client and server). */

/** $2.00 per month, in cents. */
export const PRO_PRICE_CENTS = 200;
export const PRO_CURRENCY = 'aud';
/** Daily request limit for each Pro API key. */
export const API_DAILY_LIMIT = 100;

/** Subscription states that get Pro access. */
export function isProStatus(status: string | null | undefined): boolean {
  return status === 'active' || status === 'trialing';
}

export function proPriceLabel(): string {
  return `$${(PRO_PRICE_CENTS / 100).toFixed(2)}`;
}
