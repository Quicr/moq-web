/**
 * Decode a CAT for display: who issued it, for which relay, until when, and
 * which MoQT actions it grants under which namespaces. No signature check —
 * the relay verifies; this only shows what the relay will be asked to accept.
 *
 * Reads both encodings moat mints:
 * - c4m-01: claim 327 = [scope…], actions numbered with CLIENT_SETUP = 0
 * - c4m-02: claim -65537 = {0: [scope…]}, draft-02 Table 1 (SETUP = 1)
 */

import { base64urlDecode, cborDecodeExact, cborDecodeTagged, type CborValue } from '@moq-web/cat';
import type { CatProfile } from '@moq-web/app-kit';

const CLAIM_MOQT_01 = 327;
const CLAIM_MOQT_02 = -65537;
/** `moqt-reval`: draft-02's private-use placeholder, as catapult and moqx read it. */
const CLAIM_MOQT_REVAL_02 = -65538;

const ACTIONS_01: Record<number, string> = {
  0: 'CLIENT_SETUP', 1: 'SERVER_SETUP', 2: 'PUBLISH_NAMESPACE', 3: 'SUBSCRIBE_NAMESPACE',
  4: 'SUBSCRIBE', 5: 'REQUEST_UPDATE', 6: 'PUBLISH', 7: 'FETCH', 8: 'TRACK_STATUS',
};
const ACTIONS_02: Record<number, string> = {
  1: 'SETUP', 2: 'PUBLISH_NAMESPACE', 3: 'SUBSCRIBE_NAMESPACE', 4: 'SUBSCRIBE',
  5: 'REQUEST_UPDATE', 6: 'PUBLISH', 7: 'FETCH', 8: 'TRACK_STATUS', 9: 'SUBSCRIBE_TRACKS',
};

export interface CatScopeView {
  actions: string[];
  /** Namespace fields joined with `/`; a prefix/suffix field shows as `<field>*` / `*<field>`. */
  namespace: string | null;
  /** True when the namespace ends in nil: descendants are excluded. */
  exactLength: boolean;
  track: string | null;
}

export interface CatView {
  profile: CatProfile;
  bytes: number;
  alg: string;
  iss?: string;
  sub?: string;
  aud: string[];
  expiresAt?: number;
  /** `iat`, in ms, when the token has one. */
  issuedAt?: number;
  /** `moqt-reval` interval in seconds: the relay ends what the token authorized when it expires. */
  revalSecs?: number;
  scopes: CatScopeView[];
}

const text = new TextDecoder();

function get(map: CborValue, key: number): CborValue | undefined {
  return map instanceof Map ? map.get(key) : undefined;
}

function str(v: CborValue | undefined): string | undefined {
  if (typeof v === 'string') return v;
  if (v instanceof Uint8Array) return text.decode(v);
  return undefined;
}

function binMatch(m: CborValue): string {
  if (m instanceof Uint8Array) return text.decode(m);
  if (Array.isArray(m) && m.length === 2) {
    const v = str(m[1]) ?? '?';
    return m[0] === 1 ? `${v}*` : m[0] === 2 ? `*${v}` : v;
  }
  return '?';
}

function scopeView(scope: CborValue, names: Record<number, string>): CatScopeView {
  const [acts, ns, track] = Array.isArray(scope) ? scope : [];
  const actions = Array.isArray(acts) ? acts.map((a) => names[Number(a)] ?? `#${String(a)}`) : [];
  let namespace: string | null = null;
  let exactLength = false;
  if (Array.isArray(ns)) {
    exactLength = ns.length > 0 && ns[ns.length - 1] === null;
    namespace = ns.filter((f) => f !== null).map(binMatch).join('/');
  }
  return { actions, namespace, exactLength, track: track !== undefined ? binMatch(track) : null };
}

export function decodeCat(raw: string): CatView {
  const bytes = base64urlDecode(raw);
  const { value } = cborDecodeTagged(bytes);
  if (!Array.isArray(value) || value.length !== 4) throw new Error('not a COSE_Sign1/Mac0 message');
  const [protectedBytes, , payloadBytes] = value;
  const header = protectedBytes instanceof Uint8Array && protectedBytes.length > 0
    ? cborDecodeExact(protectedBytes) : new Map();
  if (!(payloadBytes instanceof Uint8Array)) throw new Error('CAT payload is not a byte string');
  const claims = cborDecodeExact(payloadBytes);
  const algId = get(header, 1);
  const alg = algId === -7 ? 'ES256' : algId === 5 ? 'HMAC 256/256' : String(algId);

  let profile: CatProfile;
  let scopes: CborValue[] = [];
  const m02 = get(claims, CLAIM_MOQT_02);
  const m01 = get(claims, CLAIM_MOQT_01);
  if (m02 !== undefined) {
    profile = 'c4m-02';
    const list = get(m02, 0);
    if (Array.isArray(list)) scopes = list;
  } else {
    profile = 'c4m-01';
    if (Array.isArray(m01)) scopes = m01;
  }
  const names = profile === 'c4m-02' ? ACTIONS_02 : ACTIONS_01;

  const aud = get(claims, 3);
  const exp = get(claims, 4);
  const reval = get(claims, CLAIM_MOQT_REVAL_02);
  const iat = get(claims, 6);
  return {
    profile,
    bytes: bytes.length,
    alg,
    iss: str(get(claims, 1)),
    sub: str(get(claims, 2)),
    aud: Array.isArray(aud) ? aud.map((a) => str(a) ?? '?') : aud !== undefined ? [str(aud) ?? '?'] : [],
    expiresAt: typeof exp === 'number' || typeof exp === 'bigint' ? Number(exp) * 1000 : undefined,
    issuedAt: typeof iat === 'number' || typeof iat === 'bigint' ? Number(iat) * 1000 : undefined,
    revalSecs: profile === 'c4m-02' && (typeof reval === 'number' || typeof reval === 'bigint') ? Number(reval) : undefined,
    scopes: scopes.map((s) => scopeView(s, names)),
  };
}
