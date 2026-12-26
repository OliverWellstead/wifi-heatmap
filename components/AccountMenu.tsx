'use client';

import { useEffect, useRef, useState } from 'react';
import type { AuthUser, ProInfo } from '@/lib/types';

/** Google "G" mark, drawn inline so no extra request is needed. */
export function GoogleGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.6 30.2.5 24 .5 14.6.5 6.5 5.9 2.6 13.8l7.8 6.1C12.3 13.9 17.6 9.5 24 9.5Z"
      />
      <path
        fill="#4285F4"
        d="M46.5 24.5c0-1.6-.1-2.8-.4-4.1H24v7.8h12.7c-.3 2.1-1.7 5.3-4.9 7.4l7.6 5.9c4.5-4.2 7.1-10.3 7.1-17Z"
      />
      <path
        fill="#FBBC05"
        d="M10.4 28.1A14.3 14.3 0 0 1 9.6 24c0-1.4.3-2.8.7-4.1l-7.8-6.1A23.9 23.9 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.8-6.7Z"
      />
      <path
        fill="#34A853"
        d="M24 47.5c6.2 0 11.4-2 15.2-5.6l-7.6-5.9c-2 1.4-4.6 2.4-7.6 2.4-6.4 0-11.7-4.4-13.6-10.4l-7.8 6.7C6.5 42.1 14.6 47.5 24 47.5Z"
      />
    </svg>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

export function AccountAvatar({ user, size = 30 }: { user: AuthUser; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (user.picture && !broken) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        className="account-avatar"
        src={user.picture}
        alt=""
        width={size}
        height={size}
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span className="account-avatar account-avatar-fallback" style={{ width: size, height: size }}>
      <span>{initials(user.name)}</span>
    </span>
  );
}

export default function AccountMenu({
  user,
  pro,
  onSignOut,
  onOpenPro,
}: {
  user: AuthUser | null;
  pro: ProInfo | null;
  onSignOut: () => void;
  onOpenPro: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event: MouseEvent | TouchEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('touchstart', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('touchstart', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!user) {
    return (
      <a className="google-btn" href="/api/auth/google/start?next=/">
        <GoogleGlyph />
        <span>Sign in with Google</span>
      </a>
    );
  }

  const active = Boolean(pro?.active);

  return (
    <div className="account" ref={wrapRef}>
      <button
        type="button"
        className="account-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <AccountAvatar user={user} />
        <span className="account-name">{user.name}</span>
        <svg className="account-caret" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>

      {open && (
        <div className="account-menu" role="menu">
          <div className="account-id">
            <div className="account-id-top">
              <AccountAvatar user={user} size={34} />
              <div className="account-id-text">
                <strong>{user.name}</strong>
                <span>{user.email}</span>
              </div>
            </div>
            <span className={`account-plan ${active ? 'is-pro' : ''}`}>
              {active ? 'SIGNAL Pro' : 'Free plan'}
            </span>
          </div>
          {!active && (
            <button
              type="button"
              className="account-item"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenPro();
              }}
            >
              Go Pro
              <span className="account-item-hint">$2/month</span>
            </button>
          )}
          {active && (
            <button
              type="button"
              className="account-item"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenPro();
              }}
            >
              Manage Pro
              <span className="account-item-hint">API &amp; billing</span>
            </button>
          )}
          <button
            type="button"
            className="account-item account-item-danger"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onSignOut();
            }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
