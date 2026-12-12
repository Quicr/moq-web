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
  onSelect: (room: StudioRoom) => void;
  onSignOut: () => void;
}

/** Room directory for C4M mode: pick an existing studio room or create one. */
export function RoomPicker({ session, org, selected, liveRoomId, initialSlug, disabled, onSelect, onSignOut }: RoomPickerProps) {
  const isGuest = session.provider === 'guest';
  const [rooms, setRooms] = useState<StudioRoom[] | null>(null);
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<RoomVisibility>('public');
  const [busy, setBusy] = useState(false);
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

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const room = await createStudioRoom(session, name, visibility, org);
      setName('');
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <div className="st-section-title" style={{ margin: '0 0 0 4px' }}>Rooms</div>
        <div className="st-spacer" />
        <button className="st-text-btn" onClick={() => void refresh()} disabled={disabled}>Refresh</button>
      </div>

      {error ? <div className="st-small" style={{ color: 'var(--st-red)', marginLeft: 4 }}>{error}</div> : null}

      <div className="st-list" style={{ maxHeight: 264, overflowY: 'auto' }}>
        {rooms === null ? (
          <div className="st-list-row st-muted">Loading rooms…</div>
        ) : rooms.length === 0 ? (
          <div className="st-list-row st-muted">No rooms yet. Create one below.</div>
        ) : rooms.map((r) => {
          const active = selected?.id === r.id;
          const ok = joinable(r);
          return (
            <button
              key={r.id}
              className={`st-list-row${active ? ' selected' : ''}`}
              onClick={() => onSelect(r)}
              disabled={disabled || !ok}
              title={!ok ? 'Sign in with Google to join this room'
                : liveRoomId && liveRoomId !== r.id ? `Switch to ${r.name}` : r.namespace_prefix}
            >
              <span className="st-check">{active ? '✓' : ''}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ fontWeight: 500 }}>{r.name}</span>
                <span className="st-faint st-small" style={{ marginLeft: 6 }}>{r.slug}</span>
              </span>
              {liveRoomId === r.id ? <span className="st-tag green">Live</span> : null}
              <span className="st-tag">{r.visibility === 'authenticated' ? 'Sign-in only' : 'Public'}</span>
            </button>
          );
        })}
      </div>

      <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
        <input
          className="ak-input"
          placeholder="New room name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) void create(); }}
          disabled={disabled || busy}
          style={{ flex: 1 }}
        />
        {isGuest ? (
          <span className="st-tag" style={{ alignSelf: 'center' }} title="Guests can only create public rooms">Public</span>
        ) : (
          <select
            className="ak-input"
            value={visibility}
            onChange={(e) => setVisibility(e.target.value as RoomVisibility)}
            disabled={disabled || busy}
            aria-label="Who may join"
            style={{ width: 'auto' }}
          >
            <option value="public">Public</option>
            <option value="authenticated">Sign-in only</option>
          </select>
        )}
        <button className="ak-btn" onClick={() => void create()} disabled={disabled || busy || !name.trim()}>
          {busy ? 'Creating…' : 'Create'}
        </button>
      </div>
      {isGuest ? (
        <div className="st-faint st-small" style={{ marginLeft: 4 }}>
          Guests can create public rooms only. Sign in with Google to create sign-in-only rooms.
        </div>
      ) : null}
    </div>
  );
}
