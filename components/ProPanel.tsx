'use client';

import { useEffect, useRef, useState } from 'react';
import { API_DAILY_LIMIT, proPriceLabel } from '@/lib/pro';
import { AccountAvatar, GoogleGlyph } from './AccountMenu';
import type { AuthUser, ProInfo } from '@/lib/types';

function dateText(ms: number | null): string {
  if (ms == null) return '';
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

export default function ProPanel({
  user,
  authConfigured,
  pro,
  onRefresh,
  onClose,
}: {
  user: AuthUser | null;
  authConfigured: boolean;
  pro: ProInfo | null;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [newKey, setNewKey] = useState('');
  const dialogRef = useRef<HTMLElement>(null);

  /* The dialog takes focus when it opens and closes on Escape. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    dialogRef.current?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const state = new URLSearchParams(window.location.search).get('pro');
    if (state === 'success') {
      setNote('Payment received. Pro can take a few seconds to start.');
      const timers = [
        window.setTimeout(() => void onRefresh(), 2000),
        window.setTimeout(() => void onRefresh(), 6000),
      ];
      return () => timers.forEach((id) => window.clearTimeout(id));
    }
    if (state === 'cancelled') {
      setNote('Checkout cancelled. You are still on the free plan.');
    } else if (state === 'portal') {
      setNote('Subscription settings updated.');
      void onRefresh();
    }
    return undefined;
  }, [onRefresh]);

  const startCheckout = async () => {
    setBusy('checkout');
    setNote('');
    try {
      const response = await fetch('/api/pro/checkout', { method: 'POST' });
      const data = (await response.json().catch(() => null)) as
        | { url?: string; error?: string }
        | null;
      if (!response.ok || !data?.url) {
        throw new Error(data?.error ?? 'Could not start checkout.');
      }
      window.location.href = data.url;
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'Could not start checkout.');
      setBusy('');
    }
  };

  const openPortal = async () => {
    setBusy('portal');
    setNote('');
    try {
      const response = await fetch('/api/pro/portal', { method: 'POST' });
      const data = (await response.json().catch(() => null)) as
        | { url?: string; error?: string }
        | null;
      if (!response.ok || !data?.url) {
        throw new Error(data?.error ?? 'Could not open billing settings.');
      }
      window.location.href = data.url;
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'Could not open billing settings.');
      setBusy('');
    }
  };

  const createKey = async () => {
    setBusy('key');
    setNote('');
    try {
      const response = await fetch('/api/pro/api-key', { method: 'POST' });
      const data = (await response.json().catch(() => null)) as
        | { key?: string; error?: string }
        | null;
      if (!response.ok || !data?.key) {
        throw new Error(data?.error ?? 'Could not create an API key.');
      }
      setNewKey(data.key);
      setNote('Copy this key now. It is shown once.');
      await onRefresh();
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'Could not create an API key.');
    } finally {
      setBusy('');
    }
  };

  const revokeKey = async () => {
    setBusy('revoke');
    setNote('');
    try {
      const response = await fetch('/api/pro/api-key', { method: 'DELETE' });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? 'Could not revoke the API key.');
      }
      setNewKey('');
      setNote('API key revoked.');
      await onRefresh();
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'Could not revoke the API key.');
    } finally {
      setBusy('');
    }
  };

  const copyKey = async () => {
    try {
      await navigator.clipboard.writeText(newKey);
      setNote('Key copied.');
    } catch {
      setNote('Could not copy. Select the key and copy it by hand.');
    }
  };

  const active = Boolean(pro?.active);
  const billingReady = Boolean(pro?.billingConfigured);
  const renews = dateText(pro?.currentPeriodEnd ?? null);
  const key = pro?.apiKey ?? null;

  return (
    <div
      className="pro-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="panel pro-panel"
        id="pro"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pro-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <header className="panel-head">
          <div className="panel-title">
            <h2 id="pro-title">SIGNAL Pro</h2>
            <p className="panel-sub">
              {proPriceLabel()} per month · no ads · API access
            </p>
          </div>
          <div className="pro-head-side">
            <span className={`chip ${active ? 'ok' : 'amber'}`}>
              {active ? 'pro active' : user ? 'free plan' : 'not signed in'}
            </span>
            <button
              type="button"
              className="pro-close"
              onClick={onClose}
              aria-label="Close SIGNAL Pro"
            >
              <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
                <path
                  d="M2.5 2.5l7 7m0-7l-7 7"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        </header>

      <div className="pro-grid">
        <div className="pro-card pro-plan">
          <h3>What you get</h3>
          <ul className="pro-benefits">
            <li>No ads on the page.</li>
            <li>API access, up to {API_DAILY_LIMIT} requests a day.</li>
            <li>Cancel any time from the billing page.</li>
          </ul>

          {user && (
            <div className="account-strip">
              <AccountAvatar user={user} size={34} />
              <div className="account-strip-text">
                <strong>{user.name}</strong>
                <span>{user.email}</span>
              </div>
            </div>
          )}

          {active ? (
            <>
              <p className="pro-status">
                Pro is active{renews ? ` · renews ${renews}` : ''}.
              </p>
              <div className="pro-actions">
                <button
                  type="button"
                  className="map-btn"
                  onClick={() => void openPortal()}
                  disabled={busy !== '' || !billingReady}
                >
                  {busy === 'portal' ? 'Opening…' : 'Manage subscription'}
                </button>
              </div>
            </>
          ) : user ? (
            <>
              <p className="pro-status">
                {pro?.status && pro.status !== 'inactive' && pro.status !== 'canceled'
                  ? `Subscription status: ${pro.status}.`
                  : 'You are on the free plan.'}
              </p>
              <div className="pro-actions">
                <button
                  type="button"
                  className="btn primary pro-btn"
                  onClick={() => void startCheckout()}
                  disabled={busy !== '' || !billingReady}
                >
                  {busy === 'checkout' ? 'Opening checkout…' : `Go Pro — ${proPriceLabel()}/month`}
                </button>
              </div>
              {!billingReady && (
                <p className="pro-sub">Billing is not set up yet. Add the Stripe keys to turn it on.</p>
              )}
            </>
          ) : authConfigured ? (
            <>
              <p className="pro-status">
                Sign in with a Google account to save your plan and start Pro.
              </p>
              <div className="pro-actions">
                <a className="google-btn" href="/api/auth/google/start?next=/%23pro">
                  <GoogleGlyph />
                  <span>Sign in with Google</span>
                </a>
              </div>
            </>
          ) : (
            <p className="pro-sub">Sign-in is not set up yet, so Pro cannot start.</p>
          )}
        </div>

        <div className="pro-card pro-api">
          <h3>API access</h3>
          <p className="pro-sub">
            Endpoint: <code>GET /api/v1/results</code>
            <br />
            Header: <code>Authorization: Bearer &lt;key&gt;</code>
            <br />
            Limit: {pro?.apiKey?.dailyLimit ?? API_DAILY_LIMIT} requests a day.
          </p>

          {!active ? (
            <p className="pro-empty">API keys are for Pro members.</p>
          ) : (
            <>
              {newKey && (
                <>
                  <code className="pro-key">{newKey}</code>
                  <div className="pro-actions">
                    <button type="button" className="map-btn" onClick={() => void copyKey()}>
                      Copy key
                    </button>
                  </div>
                </>
              )}
              {key ? (
                <p className="pro-sub">
                  Active key: <code>{key.prefix}…</code> · {key.usedToday}/{key.dailyLimit}{' '}
                  requests today.
                </p>
              ) : (
                <p className="pro-empty">No API key yet.</p>
              )}
              <div className="pro-actions">
                <button
                  type="button"
                  className="map-btn"
                  onClick={() => void createKey()}
                  disabled={busy !== ''}
                >
                  {busy === 'key' ? 'Creating…' : key ? 'Replace API key' : 'Create API key'}
                </button>
                {key && (
                  <button
                    type="button"
                    className="map-btn"
                    onClick={() => void revokeKey()}
                    disabled={busy !== ''}
                  >
                    {busy === 'revoke' ? 'Revoking…' : 'Revoke key'}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>

        {note && <p className="notice trip-notice pro-note">{note}</p>}
      </section>
    </div>
  );
}
