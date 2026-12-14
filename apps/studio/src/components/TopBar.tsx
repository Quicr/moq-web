import { useEffect, useRef, useState } from 'react';
import { useTheme, type ThemeMode } from '@moq-web/app-kit';
import type { MoatSession } from '../moat';

const ICON = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

const THEME_ICON: Record<ThemeMode, JSX.Element> = {
  light: <svg {...ICON}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>,
  dark: <svg {...ICON}><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></svg>,
  system: <svg {...ICON}><circle cx="12" cy="12" r="8" /><path d="M12 4v16" /><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" /></svg>,
};
const THEME_NEXT: Record<ThemeMode, ThemeMode> = { system: 'light', light: 'dark', dark: 'system' };
const THEME_LABEL: Record<ThemeMode, string> = { system: 'Appearance: automatic', light: 'Appearance: light', dark: 'Appearance: dark' };

function ThemeToggle() {
  const { mode, setMode } = useTheme();
  return (
    <button className="st-icon-btn" onClick={() => setMode(THEME_NEXT[mode])} title={THEME_LABEL[mode]} aria-label={THEME_LABEL[mode]}>
      {THEME_ICON[mode]}
    </button>
  );
}

function AccountMenu({ session, onSignOut }: { session: MoatSession; onSignOut: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const guest = session.provider === 'guest';
  const initial = (session.displayName.trim()[0] ?? '?').toUpperCase();
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button className="st-avatar" onClick={() => setOpen((o) => !o)} aria-label={`Account: ${session.displayName}`} aria-expanded={open}>
        {initial}
      </button>
      {open ? (
        <div className="st-menu" role="menu">
          <div style={{ padding: '10px 14px' }}>
            <div style={{ fontWeight: 600 }}>{session.displayName}</div>
            <div className="st-muted st-small">{guest ? 'Guest' : session.email}</div>
          </div>
          <button className="st-menu-item" role="menuitem" onClick={() => { setOpen(false); onSignOut(); }}>Sign out</button>
        </div>
      ) : null}
    </div>
  );
}

export interface TopBarProps {
  status: 'idle' | 'connecting' | 'ready' | 'error';
  roomName: string | null;
  /** Everyone in the room, you included. */
  people: number;
  selfId: string;
  /** A short tag after the room, e.g. “Watching” when the relay refused our PUBLISH. */
  badge?: string;
  session: MoatSession | null;
  shareCopied: boolean;
  onShare: () => void;
  onSignOut: () => void;
  onSettings: () => void;
}

/** Studio's bar: name on the left; live room, account, appearance and settings on the right. */
export function TopBar({ status, roomName, people, selfId, badge, session, shareCopied, onShare, onSignOut, onSettings }: TopBarProps) {
  const live = status === 'ready';
  return (
    <header className="st-topbar">
      <span className="st-brand">
        <span className="st-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round"><path d="M5 9v6M9.5 6v12M14 9v6M18.5 11v2" /></svg>
        </span>
        Studio
      </span>
      {live ? (
        <span className="st-live-pill" title={`You are ${selfId}`}>
          <span className="st-dot live" />
          <span className="st-live-room">{roomName}</span>
          <span className="st-faint">· {people} {people === 1 ? 'person' : 'people'}</span>
          {badge ? <span className="st-tag">{badge}</span> : null}
        </span>
      ) : status === 'connecting' ? (
        <span className="st-live-pill"><span className="st-dot connecting" />Joining {roomName}…</span>
      ) : null}
      <span className="st-spacer" />
      {live ? (
        <button className="st-text-btn" onClick={onShare} title="Copy a link to this room">
          {shareCopied ? 'Link copied' : 'Share'}
        </button>
      ) : null}
      <ThemeToggle />
      <button className="st-icon-btn" onClick={onSettings} aria-label="Settings" title="Settings">
        <svg {...ICON}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>
      </button>
      {session ? <AccountMenu session={session} onSignOut={onSignOut} /> : null}
    </header>
  );
}
