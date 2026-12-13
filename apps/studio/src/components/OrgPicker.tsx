export interface OrgPickerProps {
  orgs: string[];
  onPick: (org: string) => void;
}

/** First step after sign-in: pick the organization whose rooms to see. */
export function OrgPicker({ orgs, onPick }: OrgPickerProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <h1 className="st-h1">Choose an organization</h1>
        <p className="st-lede">Each organization has its own rooms. You can switch later.</p>
      </div>
      <div className="st-room-list">
        {orgs.map((o) => (
          <button key={o} className="st-room st-org-choice" onClick={() => onPick(o)} aria-label={`Open ${o}`}>
            <span className="st-room-icon st-org-icon" aria-hidden="true">{o[0]?.toUpperCase()}</span>
            <span className="st-room-name" style={{ flex: 1, textAlign: 'left' }}>{o}</span>
            <span className="st-chevron" aria-hidden="true">›</span>
          </button>
        ))}
      </div>
    </div>
  );
}
