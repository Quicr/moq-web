import { GlassPanel } from '@moq-web/app-kit';

/**
 * Which CAT Studio presents on the next join. Anything but `normal` is a
 * deliberate mismatch, to show the relay enforcing the token's scopes.
 */
export type AuthzTest = 'normal' | 'other-room' | 'subscribe-only' | 'no-token';

const OPTIONS: Array<{ id: AuthzTest; label: string; expect: string }> = [
  {
    id: 'normal',
    label: 'Token for this room',
    expect: 'moat grants this room: the relay accepts SETUP and every request.',
  },
  {
    id: 'other-room',
    label: 'Token for another room',
    expect: 'SETUP passes (it has no namespace), then the relay refuses PUBLISH and SUBSCRIBE_NAMESPACE under this room.',
  },
  {
    id: 'subscribe-only',
    label: 'Subscribe-only token',
    expect: 'moat mints role "subscriber": no PUBLISH_NAMESPACE / PUBLISH scope, so the relay refuses Studio\'s first PUBLISH.',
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
    <GlassPanel padding="md">
      <div className="ak-heading" style={{ marginBottom: 4 }}>Authorization test</div>
      <div className="ak-subtle" style={{ fontSize: 11, marginBottom: 8 }}>
        Applies on the next <b>Join room</b>.
      </div>
      <div className="ak-stack" style={{ gap: 4 }}>
        {OPTIONS.map((o) => (
          <label key={o.id} className="ak-row" style={{ gap: 6, fontSize: 12 }}>
            <input
              type="radio"
              name="authz-test"
              checked={value === o.id}
              onChange={() => onChange(o.id)}
              disabled={disabled}
            />
            {o.label}
          </label>
        ))}
      </div>
      <div className="ak-caption" style={{ fontSize: 11, marginTop: 8 }}>Expect: {current.expect}</div>
    </GlassPanel>
  );
}
