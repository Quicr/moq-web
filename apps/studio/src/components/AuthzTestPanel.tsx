/**
 * Which CAT Studio presents on the next join. Anything but `normal` is a
 * deliberate mismatch, to show the relay enforcing the token's scopes.
 */
export type AuthzTest = 'normal' | 'other-room' | 'subscribe-only' | 'no-token';

const OPTIONS: Array<{ id: AuthzTest; label: string; expect: string }> = [
  {
    id: 'normal',
    label: 'Token for this room',
    expect: 'Normal join: the token covers this room, so the relay accepts everything.',
  },
  {
    id: 'other-room',
    label: 'Token for another room',
    expect: 'SETUP passes (it has no namespace), then the relay refuses PUBLISH and SUBSCRIBE_NAMESPACE under this room.',
  },
  {
    id: 'subscribe-only',
    label: 'Subscribe-only token',
    expect: 'moat mints role "subscriber": SUBSCRIBE scopes only. The relay lets you watch and refuses Studio\'s first PUBLISH, so you join as a viewer.',
  },
  {
    id: 'no-token',
    label: 'No token',
    expect: 'No AUTHORIZATION_TOKEN in SETUP: a relay with require_setup_token closes the session.',
  },
];

export interface AuthzTestPanelProps {
  value: AuthzTest;
  disabled: boolean;
  onChange: (next: AuthzTest) => void;
}

/** Pick a deliberately wrong CAT for the next join, to show authorization failing. */
export function AuthzTestPanel({ value, disabled, onChange }: AuthzTestPanelProps) {
  const current = OPTIONS.find((o) => o.id === value) ?? OPTIONS[0];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="st-list">
        {OPTIONS.map((o) => (
          <label key={o.id} className="st-list-row" style={{ cursor: disabled ? 'default' : 'pointer' }}>
            <input
              type="radio"
              name="authz-test"
              checked={value === o.id}
              onChange={() => onChange(o.id)}
              disabled={disabled}
              style={{ accentColor: 'var(--st-accent)' }}
            />
            <span style={{ flex: 1 }}>{o.label}</span>
          </label>
        ))}
      </div>
      <div className="st-muted st-small" style={{ marginLeft: 4, lineHeight: 1.45 }}>{current.expect}</div>
    </div>
  );
}
