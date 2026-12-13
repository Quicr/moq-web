import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createStudioRoom,
  listStudioRooms,
  MoatAuthError,
  type MoatSession,
  type RoomVisibility,
  type StudioRoom,
} from '../moat';

export interface RoomPickerProps {
  session: MoatSession;
  /** Organization whose rooms to list and create in. */
  org: string;
  selected: StudioRoom | null;
  /** Room currently joined (live), if any — picking another room switches to it. */
  liveRoomId: string | null;
  /** Slug from `?room=` to preselect once the list loads. */
  initialSlug: string | null;
  disabled: boolean;
  /** Organizations to pick from; the picker shows a menu when there is more than one. */
  orgs: string[];
  onOrgChange: (org: string) => void;
  /** Room being joined right now, if any. */
  joiningId: string | null;
  onSelect: (room: StudioRoom) => void;
  /** Join `room` now (selects it, then connects). */
  onJoin: (room: StudioRoom) => void;
  onSignOut: () => void;
}

/** Room directory for C4M mode: the org's rooms, each joinable in one click, plus a new-room form. */
export function RoomPicker({
  session, org, selected, liveRoomId, initialSlug, disabled, orgs, onOrgChange, joiningId, onSelect, onJoin, onSignOut,
}: RoomPickerProps) {
  const isGuest = session.provider === 'guest';
  const [rooms, setRooms] = useState<StudioRoom[] | null>(null);
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<RoomVisibility>('public');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Preselect the `?room=` slug once, on the first list load only.
  const preselectRef = useRef(initialSlug);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const list = await listStudioRooms(org);
      setRooms(list);
      const slug = preselectRef.current;
      preselectRef.current = null;
      const match = slug ? list.find((r) => r.slug === slug) : undefined;
      if (match && !(isGuest && match.visibility === 'authenticated')) onSelect(match);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [isGuest, onSelect, org]);

  useEffect(() => { void refresh(); }, [refresh]);
  // Rooms others create show up when you come back to the tab.
  useEffect(() => {
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const room = await createStudioRoom(session, name, visibility, org);
      setName('');
      setCreating(false);
      setRooms((cur) => [room, ...(cur ?? [])]);
      onSelect(room);
    } catch (err) {
      if (err instanceof MoatAuthError) onSignOut();
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const joinable = (r: StudioRoom) => !(isGuest && r.visibility === 'authenticated');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="st-rooms-head">
        <h1 className="st-h1">
          Rooms in{' '}
          {orgs.length > 1 ? (
            <select
              className="st-inline-select"
              value={org}
              onChange={(e) => onOrgChange(e.target.value)}
              disabled={disabled}
              aria-label="Organization"
            >
              {orgs.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          ) : (
            <span className="st-accent" aria-label="Organization">{org}</span>
          )}
        </h1>
        <button className="st-text-btn" onClick={() => setCreating((c) => !c)} disabled={disabled} aria-expanded={creating}>
          {creating ? 'Cancel' : '+ New room'}
        </button>
      </div>

      {creating ? (
        <div className="st-card st-new-room">
          <input
            className="ak-input st-field"
            placeholder="Room name"
            value={name}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) void create(); }}
            disabled={busy}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {isGuest ? (
              <span className="st-muted st-small" style={{ flex: 1 }}>
                Public room. Sign in with Google to make sign-in-only rooms.
              </span>
            ) : (
              <div className="st-segmented" style={{ flex: 1, width: 'auto' }} role="radiogroup" aria-label="Who may join">
                {(['public', 'authenticated'] as const).map((v) => (
                  <button key={v} type="button" role="radio" aria-checked={visibility === v}
                    className={visibility === v ? 'active' : ''} onClick={() => setVisibility(v)}>
                    {v === 'public' ? 'Anyone' : 'Signed-in people'}
                  </button>
                ))}
              </div>
            )}
            <button className="st-small-primary" onClick={() => void create()} disabled={busy || !name.trim()}>
              {busy ? 'Creating…' : 'Create'}
            </button>
          </div>
        </div>
      ) : null}

      {error ? <div className="st-small" style={{ color: 'var(--st-red)' }}>{error}</div> : null}

      <div className="st-room-list">
        {rooms === null ? (
          <div className="st-empty">Loading rooms…</div>
        ) : rooms.length === 0 ? (
          <div className="st-empty">
            No rooms in {org} yet.{' '}
            <button className="st-text-btn" onClick={() => setCreating(true)}>Create the first one</button>
          </div>
        ) : rooms.map((r) => {
          const ok = joinable(r);
          const live = liveRoomId === r.id;
          const picked = selected?.id === r.id;
          const joining = joiningId === r.id;
          return (
            <div key={r.id} className={`st-room${picked ? ' picked' : ''}`}>
              <button className="st-room-main" onClick={() => onSelect(r)} disabled={disabled || !ok}
                title={ok ? r.namespace_prefix : 'Sign in with Google to join this room'}>
                <span className="st-room-icon" aria-hidden="true">{r.name.trim()[0]?.toUpperCase() ?? '#'}</span>
                <span style={{ minWidth: 0 }}>
                  <span className="st-room-name">{r.name}</span>
                  <span className="st-faint st-small" style={{ display: 'block' }}>
                    {r.visibility === 'authenticated' ? 'Signed-in people' : 'Anyone with the link'}
                    {live ? ' · you are here' : ''}
                  </span>
                </span>
              </button>
              {ok ? (
                <button className={picked ? 'st-small-primary' : 'st-small-secondary'} onClick={() => onJoin(r)}
                  disabled={disabled || live} aria-label={`Join ${r.name}`}>
                  {joining ? 'Joining…' : live ? 'Joined' : 'Join'}
                </button>
              ) : (
                <span className="st-faint st-small">Sign-in only</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
