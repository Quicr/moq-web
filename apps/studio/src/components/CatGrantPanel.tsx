import { useEffect, useState } from 'react';
import type { CatScopeView, CatView } from '../cat-inspect';
import { catapultValidateUrl, getSigningKey, type SigningKey } from '../moat';

/** moqx's default `min_revalidation_interval_seconds`. */
const MOQX_MIN_REVAL_SECS = 10;

export interface CatGrantPanelProps {
  cat: CatView;
  /** The CAT as sent (base64url), for copying into c4m_validate. */
  raw: string;
  /** Room namespace on this join, e.g. `studio/<room>` or `orgs/<org>/studio/<room>`. */
  roomNamespace: string;
  /** Namespace Studio publishes under on this join: `<roomNamespace>/<selfId>`. */
  joinNamespace: string;
  /** Relay the CAT was presented to. */
  relayUrl: string;
}

/**
 * Whether a scope with `action` covers `ns`. Exact fields only; a field with a
 * prefix/suffix match (`x*`, `*x`) counts as unknown and is treated as a miss.
 */
function grants(scopes: CatScopeView[], action: string, ns: string): boolean {
  const fields = ns.split('/');
  return scopes.some((s) => {
    if (!s.actions.includes(action) || s.namespace === null) return false;
    const want = s.namespace.split('/');
    if (s.exactLength ? want.length !== fields.length : want.length > fields.length) return false;
    return want.every((f, i) => f === fields[i]);
  });
}

const ACTION_LABEL: Record<string, string> = {
  SETUP: 'Connect',
  CLIENT_SETUP: 'Connect',
  PUBLISH_NAMESPACE: 'Announce',
  PUBLISH: 'Publish',
  SUBSCRIBE_NAMESPACE: 'Discover',
  SUBSCRIBE_TRACKS: 'Follow tracks',
  SUBSCRIBE: 'Subscribe',
  FETCH: 'Fetch',
  TRACK_STATUS: 'Track status',
  REQUEST_UPDATE: 'Update',
};

/** What the relay was asked to authorize: the decoded CAT from the last join. */
export function CatGrantPanel({ cat, raw, roomNamespace, joinNamespace, relayUrl }: CatGrantPanelProps) {
  const [copied, setCopied] = useState(false);
  const [signingKey, setSigningKey] = useState<SigningKey | null>(null);
  useEffect(() => { void getSigningKey().then(setSigningKey); }, []);
  const validateUrl = catapultValidateUrl({
    token: raw,
    key: signingKey,
    issuer: cat.iss,
    audience: cat.aud,
    namespace: joinNamespace,
    // A pub_token carries moqt-reval: check it as moqx does, which honours it from 10 s
    // (min_revalidation_interval_seconds' default).
    minRevalSecs: cat.revalSecs !== undefined ? MOQX_MIN_REVAL_SECS : undefined,
  });
  const relay = (() => { try { return new URL(relayUrl).host; } catch { return relayUrl; } })();
  const checks = [
    { action: 'PUBLISH', label: 'Publish your camera', ns: joinNamespace },
    { action: 'SUBSCRIBE_NAMESPACE', label: 'See others in the room', ns: roomNamespace },
  ].map((c) => ({ ...c, ok: grants(cat.scopes, c.action, c.ns) }));
  const copy = () => {
    void navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section>
        <div className="st-section-title">What this token allows here</div>
        <div className="st-list">
          {checks.map((c) => (
            <div key={c.action} className="st-list-row">
              <span style={{ flex: 1 }}>
                <span>{c.label}</span>
                <span className="st-faint st-mono" style={{ display: 'block', marginTop: 2 }}>{c.action} {c.ns}</span>
              </span>
              <span className={`st-tag ${c.ok ? 'green' : 'red'}`}>{c.ok ? 'Allowed' : 'Not allowed'}</span>
            </div>
          ))}
        </div>
      </section>

      <section>
        <div className="st-section-title">Token</div>
        <div className="st-card" style={{ padding: 14 }}>
          <dl className="st-kv">
            <dt>Format</dt><dd>{cat.profile} · {cat.alg} · {cat.bytes} bytes</dd>
            <dt>Issuer</dt><dd>{cat.iss ?? '–'}</dd>
            <dt>User</dt><dd>{cat.sub ?? '–'}</dd>
            <dt>Audience</dt><dd>{cat.aud.join(', ') || '–'}</dd>
            <dt>Sent to</dt><dd>{relay}</dd>
            <dt>Expires</dt><dd>{cat.expiresAt ? new Date(cat.expiresAt).toLocaleTimeString() : '–'}</dd>
            {cat.revalSecs !== undefined ? (
              <><dt>moqt-reval</dt><dd>{cat.revalSecs} s: the relay ends what it authorized at expiry</dd></>
            ) : null}
          </dl>
        </div>
      </section>

      <section>
        <div className="st-section-title">Scopes</div>
        <div className="st-list">
          {cat.scopes.map((s, i) => (
            <div key={i} className="st-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
              <span className="st-small st-muted">
                {s.namespace === null ? 'Whole session' : <span className="st-mono">{s.namespace}{s.exactLength ? '' : '/…'}{s.track !== null ? ` · ${s.track}` : ''}</span>}
              </span>
              <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {s.actions.map((a) => (
                  <span key={a} className="st-tag" title={a}>{ACTION_LABEL[a] ?? a}</span>
                ))}
              </span>
            </div>
          ))}
        </div>
      </section>

      <details className="st-disclosure">
        <summary>Raw token</summary>
        <textarea
          className="ak-input st-mono"
          readOnly
          value={raw}
          rows={5}
          style={{ width: '100%', marginTop: 8, fontSize: 11, boxSizing: 'border-box' }}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
          <button className="ak-btn" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
          <a className="st-text-btn" href={validateUrl} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none' }}
            title="Open catapult's validator with this token, moat's key, issuer and audience, checking PUBLISH on your namespace">
            Validate in catapult ↗
          </a>
        </div>
        {signingKey ? null : (
          <div className="st-faint st-small" style={{ marginTop: 4 }}>
            moat did not provide its public key, so paste it into catapult's Key field to check the signature.
          </div>
        )}
      </details>
    </div>
  );
}
