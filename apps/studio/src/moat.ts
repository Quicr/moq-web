/**
 * Moat token-service client for studio's C4M (CAT) flow.
 *
 * Moat owns identity, organizations and rooms: a user signs in (Google ID
 * token or guest), picks an organization, then mints a CAT scoped to a
 * room's namespace prefix for the relay they connect to. Studio rooms are
 * moat rooms whose prefix is `orgs/<org>/studio/<slug>` — the CAT then
 * covers `<prefix>/<selfId>/*`,
 * exactly what openStudioBroadcast publishes and subscribes under.
 */

import type { CatProfile } from '@moq-web/app-kit';

export const MOAT_URL: string =
  import.meta.env.VITE_MOAT_URL || 'https://api.mocha-net.dev/v2';
export const GOOGLE_CLIENT_ID: string =
  import.meta.env.VITE_GOOGLE_CLIENT_ID ||
  '671105403127-u8qe711ovdobtgh2hsfb91u6m7k3qgu9.apps.googleusercontent.com';

/**
 * moat relay per CAT profile. Each relay has its own token format and
 * audience; a room's token is minted for the relay Studio connects to.
 */
const RELAYS: Record<CatProfile, string> = {
  'c4m-01': import.meta.env.VITE_MOAT_RELAY_CLOUDFLARE || 'cloudflare',
  'c4m-02': import.meta.env.VITE_MOAT_RELAY_MOQX || 'moqx',
};

export function relayFor(profile: CatProfile): string {
  return RELAYS[profile];
}

/**
 * Namespace prefix of an org's Studio rooms. Each org has its own
 * `orgs/<org>/` subtree, so a token for one org's room can never reach
 * another org's room on a shared relay.
 */
export function studioPrefix(org: string): string {
  return `orgs/${org}/studio/`;
}

/** CAT token type per draft-ietf-moq-c4m-01 §7.1.1. */
export const CAT_TOKEN_TYPE = 1;

const SESSION_KEY = 'moq-web:studio:moat-session';
// Moat rejects session tokens older than 24h; drop ours a little earlier.
const SESSION_MAX_AGE_MS = 23 * 3_600_000;

export interface MoatSession {
  sessionToken: string;
  userId: string;
  email: string;
  displayName: string;
  provider: string;
  issuedAt: number;
}

export type RoomVisibility = 'public' | 'authenticated' | 'private';

export interface MoatRoom {
  id: string;
  name: string;
  namespace_prefix: string;
  visibility: RoomVisibility;
  /** Organization the room belongs to (older moat builds omit it). */
  org?: string;
  created_at: string;
}

export interface MoatOrg {
  name: string;
  created_at: string;
}

export interface StudioRoom extends MoatRoom {
  /** Last segment of the room's namespace, used in links (`?room=`). */
  slug: string;
  /** Room namespace: `orgs/<org>/studio/<slug>`. Studio publishes under `<namespace>/<selfId>`. */
  namespace: string[];
}

/** Thrown when moat rejects the session token; the caller should sign in again. */
export class MoatAuthError extends Error {}

interface AuthResponse {
  user_id: string;
  email: string;
  display_name: string | null;
  provider: string;
  session_token: string;
}

async function moatFetch<T>(path: string, init: RequestInit = {}, sessionToken?: string): Promise<T> {
  const res = await fetch(`${MOAT_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (res.status === 401) throw new MoatAuthError('Session expired — please sign in again');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let msg = body;
    try { msg = (JSON.parse(body) as { error?: string }).error ?? body; } catch { /* not JSON */ }
    throw new Error(`moat ${path}: HTTP ${res.status}${msg ? ` — ${msg}` : ''}`);
  }
  return res.json() as Promise<T>;
}

function toSession(r: AuthResponse): MoatSession {
  return {
    sessionToken: r.session_token,
    userId: r.user_id,
    email: r.email,
    displayName: r.display_name || r.email,
    provider: r.provider,
    issuedAt: Date.now(),
  };
}

export function loadSession(): MoatSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as MoatSession;
    if (Date.now() - s.issuedAt > SESSION_MAX_AGE_MS) return null;
    return s;
  } catch {
    return null;
  }
}

export function saveSession(s: MoatSession | null): void {
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* storage unavailable */ }
}

/** Guest sign-in: moat creates a user with a server-chosen UUID. */
export async function guestLogin(displayName: string): Promise<MoatSession> {
  return toSession(await moatFetch<AuthResponse>('/auth/guest', {
    method: 'POST',
    body: JSON.stringify({ display_name: displayName }),
  }));
}

/** Google sign-in: moat verifies the ID token and upserts the user. */
export async function googleLogin(idToken: string): Promise<MoatSession> {
  return toSession(await moatFetch<AuthResponse>('/auth/google', {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}` },
  }));
}

/** Organizations; every room belongs to one. */
export async function listOrgs(): Promise<MoatOrg[]> {
  return moatFetch<MoatOrg[]>('/orgs');
}

export async function createOrg(session: MoatSession, name: string): Promise<MoatOrg> {
  return moatFetch<MoatOrg>('/orgs', {
    method: 'POST',
    body: JSON.stringify({ name: name.trim() }),
  }, session.sessionToken);
}

/** Studio rooms of `org`: moat rooms whose prefix is exactly `<studioPrefix(org)><slug>`. */
export async function listStudioRooms(org: string): Promise<StudioRoom[]> {
  const prefix = studioPrefix(org);
  const rooms = await moatFetch<MoatRoom[]>(`/rooms?limit=1000&org=${encodeURIComponent(org)}`);
  return rooms
    // moat filters by org; also drop other orgs' rooms in case it is an older build.
    .filter((r) => r.org === org)
    .filter((r) => r.namespace_prefix.startsWith(prefix) && r.visibility !== 'private')
    .map((r) => ({ ...r, slug: r.namespace_prefix.slice(prefix.length), namespace: r.namespace_prefix.split('/') }))
    .filter((r) => r.slug.length > 0 && !r.slug.includes('/'))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

export async function createStudioRoom(
  session: MoatSession,
  name: string,
  visibility: RoomVisibility,
  org: string,
): Promise<StudioRoom> {
  const slug = slugify(name);
  if (!slug) throw new Error('Room name needs at least one letter or digit');
  const room = await moatFetch<MoatRoom>('/rooms', {
    method: 'POST',
    body: JSON.stringify({ name: name.trim(), namespace_prefix: `${studioPrefix(org)}${slug}`, visibility, org }),
  }, session.sessionToken);
  return { ...room, slug, namespace: room.namespace_prefix.split('/') };
}

/**
 * Mint a CAT for `room`. Moat auto-joins the user to public rooms (and to
 * sign-in-required rooms for IdP users). Studio always publishes its timeline
 * and catalog, so it asks for publish + subscribe scopes; `subscriber` is
 * for the authorization test, where the relay then refuses PUBLISH, and
 * `publisher` for the publish token a viewer attaches to its requests.
 *
 * `profile` names the relay Studio connects to (`relayFor`): moat mints that
 * relay's encoding and audience, c4m-01 for Cloudflare, c4m-02 for moqx.
 * `lifetimeSecs` asks for a shorter lifetime than moat's default, and
 * `revalSecs` adds `moqt-reval`, so the relay ends what the token authorized
 * when it expires. `expiresAt` (ms) is what moat actually minted.
 */
export async function mintCat(
  session: MoatSession,
  room: StudioRoom,
  profile: CatProfile = 'c4m-01',
  role: 'pubsub' | 'subscriber' | 'publisher' = 'pubsub',
  timing: { lifetimeSecs?: number; revalSecs?: number } = {},
): Promise<{ raw: string; type: number; expiresAt: number }> {
  const r = await moatFetch<{ token: string; expires_at: number }>('/token', {
    method: 'POST',
    body: JSON.stringify({
      room_id: room.id, role, relay: relayFor(profile), profile,
      lifetime_secs: timing.lifetimeSecs, reval_secs: timing.revalSecs,
    }),
  }, session.sessionToken);
  return { raw: r.token, type: CAT_TOKEN_TYPE, expiresAt: r.expires_at * 1000 };
}

export interface SigningKey {
  issuer: string;
  /** ES256 public key, SPKI PEM. */
  publicKeyPem: string;
}

let signingKey: Promise<SigningKey | null> | null = null;

/**
 * The public key moat signs tokens with (GET /keys), for validating a token
 * elsewhere. Null when this moat build has no such endpoint. Fetched once.
 */
export function getSigningKey(): Promise<SigningKey | null> {
  signingKey ??= moatFetch<{ issuer: string; keys: Array<{ alg: string; public_key_pem: string }> }>('/keys')
    .then((r) => {
      const key = r.keys.find((k) => k.alg === 'ES256');
      return key ? { issuer: r.issuer, publicKeyPem: key.public_key_pem } : null;
    })
    .catch(() => { signingKey = null; return null; });
  return signingKey;
}

export const CATAPULT_URL: string = import.meta.env.VITE_CATAPULT_URL || 'https://quicr.github.io/catapult/';

/**
 * Link to catapult's web validator with the Validate tab filled in and run:
 * the token, moat's key, issuer and audience, and a PUBLISH check on
 * `namespace`. Everything rides in the URL fragment, which the browser never
 * sends to the server.
 */
export function catapultValidateUrl(opts: {
  token: string;
  key?: SigningKey | null;
  issuer?: string;
  audience: string[];
  namespace: string;
  track?: string;
  /**
   * Shortest `moqt-reval` the relay honours, for a token that carries one;
   * without it catapult rejects such a token, as a validator that can't revalidate must.
   */
  minRevalSecs?: number;
}): string {
  const params = new URLSearchParams({ token: opts.token });
  if (opts.key) params.set('key', opts.key.publicKeyPem);
  const iss = opts.key?.issuer ?? opts.issuer;
  if (iss) params.set('iss', iss);
  if (opts.audience.length) params.set('aud', opts.audience.join('\n'));
  params.set('action', 'PUBLISH');
  params.set('namespace', opts.namespace);
  params.set('track', opts.track ?? 'video');
  if (opts.minRevalSecs !== undefined) params.set('min_reval', String(opts.minRevalSecs));
  params.set('run', '1');
  return `${CATAPULT_URL}#validate&${params.toString()}`;
}
