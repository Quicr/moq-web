import type { StudioError } from '../errors';

/**
 * Publishing in a watch-only session with a per-request token (pub_token).
 * Every phase after `publishing` is what the relay reported: Studio never
 * decides the token has expired.
 */
export type PubTokenState =
  | { phase: 'idle' }
  | { phase: 'requesting' }
  | { phase: 'publishing'; expiresAt: number; revalidates: boolean }
  | { phase: 'ended'; expired: boolean; reason: string }
  | { phase: 'failed'; error: StudioError };

export const MIN_PUB_TOKEN_SECS = 10;

export interface PublishUpgradeProps {
  state: PubTokenState;
  /** Requested pub_token lifetime, in seconds; also its moqt-reval interval. */
  lifetimeSecs: number;
  onLifetimeChange: (secs: number) => void;
  onRequest: () => void;
}

/** Title and text for the watch notice once a pub_token is involved; null keeps the watch notice. */
export function pubTokenNotice(state: PubTokenState): { title: string; body: string; tone: 'info' | 'warn' } | null {
  switch (state.phase) {
    case 'publishing': {
      const at = new Date(state.expiresAt).toLocaleTimeString();
      return {
        title: 'Publishing with pub_token',
        body: 'moqx authorized your PUBLISH_NAMESPACE and each PUBLISH with the request token (role publisher). '
          + 'Your session’s token still only allows watching. '
          + (state.revalidates
            ? `The token expires at ${at} and carries moqt-reval, so then moqx ends your publishing.`
            : `The token expires at ${at} but carries no moqt-reval, so moqx refuses only new requests after that; `
              + 'this publishing keeps running.'),
        tone: 'info',
      };
    }
    case 'ended':
      return state.expired
        ? {
          title: 'pub_token expired',
          body: 'moqx ended your publishing: when the request token expired it reset your PUBLISH_NAMESPACE with '
            + 'EXPIRED_AUTH_TOKEN and ended each PUBLISH. You’re watching again.',
          tone: 'warn',
        }
        : {
          title: 'Publishing ended',
          body: `moqx withdrew your namespace: ${state.reason}. You’re watching again.`,
          tone: 'warn',
        };
    case 'failed':
      return { title: state.error.title, body: state.error.body, tone: 'warn' };
    default:
      return null;
  }
}

/** “Request publish rights”: a pub_token lifetime and the button that asks moat for it. */
export function PublishUpgrade({ state, lifetimeSecs, onLifetimeChange, onRequest }: PublishUpgradeProps) {
  if (state.phase === 'publishing') return null;
  const busy = state.phase === 'requesting';
  return (
    <div className="st-upgrade">
      <button className="st-small-primary" onClick={onRequest} disabled={busy || lifetimeSecs < MIN_PUB_TOKEN_SECS}>
        {busy ? 'Requesting…' : 'Request publish rights'}
      </button>
      <label className="st-upgrade-lifetime">
        <span className="st-muted st-small">pub_token lifetime</span>
        <input
          className="ak-input st-field"
          type="number"
          min={MIN_PUB_TOKEN_SECS}
          max={3600}
          step={5}
          value={lifetimeSecs}
          disabled={busy}
          onChange={(e) => onLifetimeChange(Math.round(Number(e.target.value)))}
          aria-label="pub_token lifetime in seconds"
        />
        <span className="st-muted st-small">s</span>
      </label>
    </div>
  );
}

/** One thing the relay decided about our publishing, in the order it happened. */
export interface PubOutcome {
  at: number;
  outcome: 'refused' | 'allowed' | 'expired' | 'ended';
  text: string;
}

const OUTCOME_LABEL: Record<PubOutcome['outcome'], string> = {
  refused: 'Refused',
  allowed: 'Allowed',
  expired: 'Expired',
  ended: 'Ended',
};

/** Every publishing outcome so far, oldest first. */
export function PubOutcomeLog({ entries }: { entries: PubOutcome[] }) {
  return (
    <ol className="st-outcomes">
      {entries.map((e, i) => (
        <li key={i}>
          <span className="st-mono st-faint">{new Date(e.at).toLocaleTimeString()}</span>
          <span className={`st-tag ${e.outcome === 'allowed' ? 'green' : 'red'}`}>{OUTCOME_LABEL[e.outcome]}</span>
          <span className="st-mono st-outcome-text">{e.text}</span>
        </li>
      ))}
    </ol>
  );
}
