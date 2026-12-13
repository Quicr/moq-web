import { useEffect, useRef, useState } from 'react';
import { GOOGLE_CLIENT_ID, googleLogin, guestLogin, type MoatSession } from '../moat';

interface GoogleIdApi {
  initialize(opts: { client_id: string; callback: (r: { credential: string }) => void }): void;
  renderButton(el: HTMLElement, opts: Record<string, unknown>): void;
  disableAutoSelect(): void;
}
declare global {
  interface Window { google?: { accounts: { id: GoogleIdApi } } }
}

const GSI_SRC = 'https://accounts.google.com/gsi/client';
let gsiLoading: Promise<GoogleIdApi> | null = null;

function loadGoogleIdentity(): Promise<GoogleIdApi> {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  gsiLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GSI_SRC;
    script.async = true;
    script.onload = () => (window.google?.accounts?.id
      ? resolve(window.google.accounts.id)
      : reject(new Error('Google Identity Services failed to initialize')));
    script.onerror = () => { gsiLoading = null; reject(new Error('Could not load Google sign-in')); };
    document.head.appendChild(script);
  });
  return gsiLoading;
}

export interface LoginPanelProps {
  onSignedIn: (session: MoatSession) => void;
}

/** Sign-in gate for C4M mode: Google SSO or a guest account (UUID chosen by moat). */
export function LoginPanel({ onSignedIn }: LoginPanelProps) {
  const googleBtnRef = useRef<HTMLDivElement>(null);
  const [guestName, setGuestName] = useState('');
  const [busy, setBusy] = useState<null | 'google' | 'guest'>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadGoogleIdentity()
      .then((gsi) => {
        if (cancelled || !googleBtnRef.current) return;
        gsi.initialize({
          client_id: GOOGLE_CLIENT_ID,
          callback: ({ credential }) => {
            setBusy('google');
            setError(null);
            googleLogin(credential)
              .then(onSignedIn)
              .catch((err: Error) => setError(err.message))
              .finally(() => setBusy(null));
          },
        });
        // Google's button takes a pixel width (max 400): fill the card.
        const width = Math.min(400, Math.max(200, Math.floor(googleBtnRef.current.clientWidth)));
        gsi.renderButton(googleBtnRef.current, {
          theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', width, logo_alignment: 'center',
        });
      })
      .catch((err: Error) => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [onSignedIn]);

  const continueAsGuest = async () => {
    setBusy('guest');
    setError(null);
    try {
      onSignedIn(await guestLogin(guestName.trim() || 'studio-guest'));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="st-auth-card">
      <div ref={googleBtnRef} className="st-google-btn" />
      {busy === 'google' ? <div className="st-muted st-small" style={{ textAlign: 'center' }}>Signing in with Google…</div> : null}
      <div className="st-or"><span>or</span></div>
      <input
        className="ak-input st-field"
        placeholder="Display name"
        value={guestName}
        onChange={(e) => setGuestName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') void continueAsGuest(); }}
        maxLength={64}
        autoComplete="nickname"
      />
      <button className="st-secondary-btn" onClick={() => void continueAsGuest()} disabled={busy !== null}>
        {busy === 'guest' ? 'Signing in…' : 'Continue as guest'}
      </button>
      <div className="st-faint st-small" style={{ textAlign: 'center' }}>
        Guests can join public rooms.
      </div>
      {error ? <div className="st-small" style={{ color: 'var(--st-red)', textAlign: 'center' }}>{error}</div> : null}
    </div>
  );
}

/**
 * After signing out, stop Google from silently picking the last account, so
 * the next Google sign-in can choose a different one.
 */
export function forgetGoogleAccount(): void {
  try { window.google?.accounts?.id?.disableAutoSelect(); } catch { /* not loaded */ }
}
