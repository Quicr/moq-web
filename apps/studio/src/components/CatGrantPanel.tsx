import { GlassPanel } from '@moq-web/app-kit';
import type { CatScopeView, CatView } from '../cat-inspect';

export interface CatGrantPanelProps {
  cat: CatView;
  /** The CAT as sent (base64url), for copying into c4m_validate. */
  raw: string;
  /** Namespace Studio publishes under on this join: `studio/<room>/<selfId>`. */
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

/** What the relay was asked to authorize: the decoded CAT from the last join. */
export function CatGrantPanel({ cat, raw, joinNamespace, relayUrl }: CatGrantPanelProps) {
  const relay = (() => { try { return new URL(relayUrl).host; } catch { return relayUrl; } })();
  const roomNamespace = joinNamespace.split('/').slice(0, 2).join('/');
  const checks = [
    { action: 'PUBLISH', ns: joinNamespace },
    { action: 'SUBSCRIBE_NAMESPACE', ns: roomNamespace },
  ].map((c) => ({ ...c, ok: grants(cat.scopes, c.action, c.ns) }));
  return (
    <GlassPanel padding="md">
      <div className="ak-row-between" style={{ marginBottom: 8 }}>
        <div>
          <div className="ak-heading">C4M authorization</div>
          <div className="ak-subtle" style={{ fontSize: 11 }}>
            CAT sent in SETUP to <code>{relay}</code> · {cat.bytes} bytes · {cat.alg}
          </div>
        </div>
        <span className="ak-chip ak-chip-neutral" style={{ fontSize: 10 }}
          title={cat.profile === 'c4m-02'
            ? 'draft-02: moqt claim -65537, SETUP = action 1 (moqx / catapult)'
            : 'draft-01: moqt claim 327, CLIENT_SETUP = action 0 (Cloudflare)'}>
          {cat.profile}
        </span>
      </div>
      <div className="ak-caption" style={{ fontSize: 11, marginBottom: 8, lineHeight: 1.5 }}>
        <div>iss <code>{cat.iss ?? '–'}</code></div>
        <div>sub <code>{cat.sub ?? '–'}</code></div>
        <div>aud <code>{cat.aud.join(', ') || '–'}</code></div>
        <div>exp {cat.expiresAt ? new Date(cat.expiresAt).toLocaleTimeString() : '–'}</div>
      </div>
      <div className="ak-stack" style={{ gap: 2, marginBottom: 8 }}>
        {checks.map((c) => (
          <div key={c.action} className="ak-row" style={{ gap: 6, fontSize: 11 }}>
            <span className={`ak-chip ${c.ok ? 'ak-chip-success' : 'ak-chip-danger'}`} style={{ fontSize: 10 }}>
              {c.ok ? 'granted' : 'not granted'}
            </span>
            <span>{c.action} <code>{c.ns}</code></span>
          </div>
        ))}
      </div>
      <div className="ak-stack" style={{ gap: 4 }}>
        {cat.scopes.map((s, i) => (
          <div key={i} style={{ padding: '6px 8px', border: '1px solid var(--ak-border)', borderRadius: 6, fontSize: 11 }}>
            <div className="ak-row" style={{ gap: 4, flexWrap: 'wrap', marginBottom: s.namespace !== null ? 4 : 0 }}>
              {s.actions.map((a) => (
                <span key={a} className="ak-chip ak-chip-success" style={{ fontSize: 10 }}>{a}</span>
              ))}
            </div>
            {s.namespace !== null ? (
              <div className="ak-subtle" style={{ fontSize: 10 }}>
                namespace <code>{s.namespace}{s.exactLength ? '' : '/…'}</code>
                {s.track !== null ? <> · track <code>{s.track}</code></> : ' · any track'}
              </div>
            ) : (
              <div className="ak-subtle" style={{ fontSize: 10 }}>session admission</div>
            )}
          </div>
        ))}
      </div>
      <details style={{ marginTop: 8, fontSize: 11 }}>
        <summary className="ak-subtle" style={{ cursor: 'pointer' }}>Raw token (base64url)</summary>
        <textarea
          className="ak-input ak-input-mono"
          readOnly
          value={raw}
          rows={4}
          style={{ width: '100%', fontSize: 10, fontFamily: 'monospace', marginTop: 4 }}
        />
        <button
          className="ak-btn ak-btn-ghost"
          onClick={() => { void navigator.clipboard?.writeText(raw).catch(() => {}); }}
        >
          Copy
        </button>
      </details>
    </GlassPanel>
  );
}
