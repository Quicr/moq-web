import type { CatView } from '../cat-inspect';
import { CatGrantPanel } from './CatGrantPanel';
import type { PubTokenState } from './PublishUpgrade';

/** A pub_token Studio requested, and what the relay did with it. */
export interface PubTokenRecord {
  view: CatView;
  raw: string;
  /** `active` once the relay accepted our publishing with it; the rest are what the relay reported. */
  status: 'pending' | 'active' | 'refused' | 'expired' | 'ended';
  /** When the relay refused or ended it, in ms. */
  endedAt?: number;
  reason?: string;
}

export interface AccessTabProps {
  /** The token sent in SETUP, if any. */
  session: { view: CatView; raw: string; roomNamespace: string } | null;
  selfId: string;
  relayUrl: string;
  /** The relay refused our PUBLISH at join: we joined to watch. */
  watchOnly: boolean;
  pubToken: PubTokenState;
  /** pub_tokens requested this session, oldest first. */
  pubTokens: PubTokenRecord[];
}

const time = (ms: number) => new Date(ms).toLocaleTimeString();

/** What the relay currently allows, from what it reported: Studio never decides this itself. */
function publishNow(watchOnly: boolean, pubToken: PubTokenState): { ok: boolean; text: string } {
  if (!watchOnly) return { ok: true, text: 'Allowed by the session token' };
  switch (pubToken.phase) {
    case 'publishing':
      return { ok: true, text: `Allowed by pub_token until ${time(pubToken.expiresAt)}` };
    case 'ended':
      return pubToken.expired
        ? { ok: false, text: 'pub_token expired: moqx ended your publishing' }
        : { ok: false, text: `Ended by moqx: ${pubToken.reason}` };
    case 'failed':
      return { ok: false, text: 'Refused: the pub_token request failed' };
    default:
      return { ok: false, text: 'Refused: the session token only allows watching' };
  }
}

const STATUS: Record<PubTokenRecord['status'], { label: string; ok: boolean }> = {
  pending: { label: 'Sending', ok: true },
  active: { label: 'Active', ok: true },
  refused: { label: 'Refused', ok: false },
  expired: { label: 'Expired', ok: false },
  ended: { label: 'Ended', ok: false },
};

function statusText(t: PubTokenRecord): string {
  const { label } = STATUS[t.status];
  if (t.status === 'expired' && t.endedAt) return `${label} at ${time(t.endedAt)}`;
  if (t.status === 'active' && t.view.expiresAt) return `${label} until ${time(t.view.expiresAt)}`;
  return label;
}

/** The inspector's Access tab: what holds right now, the session token, and each pub_token. */
export function AccessTab({ session, selfId, relayUrl, watchOnly, pubToken, pubTokens }: AccessTabProps) {
  if (!session) return <div className="st-muted st-small">No access token was sent on this join.</div>;
  const publish = publishNow(watchOnly, pubToken);
  const joinNamespace = `${session.roomNamespace}/${selfId}`;
  const newestFirst = [...pubTokens].reverse();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <section>
        <div className="st-section-title">Right now</div>
        <div className="st-list">
          <div className="st-list-row">
            <span style={{ flex: 1 }}>
              <span>Watch the room</span>
              <span className="st-faint st-small" style={{ display: 'block', marginTop: 2 }}>Allowed by the session token</span>
            </span>
            <span className="st-tag green">Allowed</span>
          </div>
          <div className="st-list-row">
            <span style={{ flex: 1 }}>
              <span>Publish your camera</span>
              <span className="st-faint st-small" style={{ display: 'block', marginTop: 2 }}>{publish.text}</span>
            </span>
            <span className={`st-tag ${publish.ok ? 'green' : 'red'}`}>{publish.ok ? 'Allowed' : 'Not allowed'}</span>
          </div>
        </div>
      </section>

      <section>
        <div className="st-section-title">Session token</div>
        <div className="st-muted st-small" style={{ margin: '0 4px 10px' }}>
          Sent in SETUP. moqx keeps its grants for the whole session; they don’t change.
        </div>
        <CatGrantPanel cat={session.view} raw={session.raw} roomNamespace={session.roomNamespace}
          joinNamespace={joinNamespace} relayUrl={relayUrl} />
      </section>

      {newestFirst.length ? (
        <section>
          <div className="st-section-title">pub_tokens</div>
          <div className="st-muted st-small" style={{ margin: '0 4px 10px' }}>
            Each was sent on Studio’s PUBLISH_NAMESPACE and every PUBLISH. Its status is what the relay reported.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {newestFirst.map((t, i) => (
              <details key={pubTokens.length - i} className="st-disclosure st-pubtoken" open={i === 0}>
                <summary>
                  <span>pub_token {pubTokens.length - i}</span>
                  {t.view.issuedAt && t.view.expiresAt ? (
                    <span className="st-faint"> · {Math.round((t.view.expiresAt - t.view.issuedAt) / 1000)} s</span>
                  ) : null}
                  {t.view.revalSecs !== undefined ? <span className="st-faint"> · moqt-reval</span> : null}
                  <span className={`st-tag ${STATUS[t.status].ok ? 'green' : 'red'}`} style={{ marginLeft: 8 }}>
                    {statusText(t)}
                  </span>
                </summary>
                {t.reason ? <div className="st-mono st-muted st-small" style={{ margin: '8px 4px' }}>{t.reason}</div> : null}
                <div style={{ marginTop: 10 }}>
                  <CatGrantPanel cat={t.view} raw={t.raw} roomNamespace={session.roomNamespace}
                    joinNamespace={joinNamespace} relayUrl={relayUrl} />
                </div>
              </details>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
