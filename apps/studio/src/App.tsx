import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SettingsDialog,
  Toggle,
  catProfileFor,
  useTransportActions,
  useTransportConfig,
  type GroupPtsPoint,
  type StatusState,
} from '@moq-web/app-kit';
import type { FullCatalog } from '@moq-web/msf';
import { Timeline, type TimelineEntry } from './components/Timeline';
import { StreamRoster, type RosterEntry } from './components/StreamRoster';
import { MediaGrid, type MediaTile } from './components/MediaGrid';
import { EventComposer } from './components/EventComposer';
import { PeerDvrPanel } from './components/PeerDvrPanel';
import { LoginPanel, forgetGoogleAccount } from './components/LoginPanel';
import { RoomPicker } from './components/RoomPicker';
import { CatGrantPanel } from './components/CatGrantPanel';
import { TopBar } from './components/TopBar';
import { OrgPicker } from './components/OrgPicker';
import { AuthzTestPanel, type AuthzTest } from './components/AuthzTestPanel';
import { AccessTab, type PubTokenRecord } from './components/AccessTab';
import { PublishUpgrade, PubOutcomeLog, pubTokenNotice, type PubOutcome, type PubTokenState } from './components/PublishUpgrade';
import { decodeCat, type CatView } from './cat-inspect';
import { base64urlDecode } from '@moq-web/cat';
import { PeerAudioPlayer } from './audio-player';
import { explainError, explainWatchOnly, type ErrorContext, type StudioError } from './errors';
import './studio.css';
import { openStudioBroadcast, type PeerDvrHandle, type StudioBroadcast, type TimelineEvent } from './moqt';
import { listOrgs, listStudioRooms, loadSession, MoatAuthError, mintCat, saveSession, type MoatSession, type StudioRoom } from './moat';

const INITIAL_PARAMS = new URLSearchParams(globalThis.location?.search ?? '');
const INITIAL_ROOM_ID = INITIAL_PARAMS.get('room') ?? 'default';
const INITIAL_CONFIG = INITIAL_PARAMS.get('config');
const ORG_KEY = 'moq-web:studio:org';
// Studio's own defaults: the moqx relay with C4M access tokens, so a plain
// visit lands on sign-in, organization and rooms. app-kit's saved transport
// settings are shared by every moq-web app on this origin, so Studio applies
// these once per browser (DEFAULTS_KEY) and then leaves the user's choices alone.
const STUDIO_RELAY_URL: string =
  import.meta.env.VITE_STUDIO_RELAY_URL || 'https://eng-4.us-west-2.m10x.org:33446/';
const DEFAULTS_KEY = 'moq-web:studio:defaults-v1';
const PANEL_KEY = 'moq-web:studio:panel-open';
// Decided once per page load: a first visit without a shared link gets Studio's defaults.
let pendingStudioDefaults = (() => {
  if (INITIAL_CONFIG) return false;
  try {
    if (localStorage.getItem(DEFAULTS_KEY)) return false;
    localStorage.setItem(DEFAULTS_KEY, '1');
    return true;
  } catch { return false; }
})();
/** Org from the link, else the last one used; '' until moat's org list picks one. */
function initialOrg(): string {
  const fromLink = INITIAL_PARAMS.get('org');
  if (fromLink) return fromLink;
  try { return localStorage.getItem(ORG_KEY) || ''; } catch { return ''; }
}
/** The room's side panel starts closed, so video gets the full width, unless it was left open. */
function initialPanelOpen(): boolean {
  try { return localStorage.getItem(PANEL_KEY) === '1'; } catch { return false; }
}
const SELF_ID = `host-${Math.random().toString(36).slice(2, 8)}`;
const ICON = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
const MIC_ICON = (
  <svg {...ICON}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
);
const MIC_OFF_ICON = (
  <svg {...ICON}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16" /></svg>
);
const CAMERA_ICON = (
  <svg {...ICON}><rect x="3" y="6" width="13" height="12" rx="2.5" /><path d="M16 10.5l5-3v9l-5-3" /></svg>
);
const CAMERA_OFF_ICON = (
  <svg {...ICON}><rect x="3" y="6" width="13" height="12" rx="2.5" /><path d="M16 10.5l5-3v9l-5-3M3 3l18 18" /></svg>
);
const AUTHZ_TEST_LABEL: Record<AuthzTest, string> = {
  normal: 'Token for this room',
  'other-room': 'Token for another room',
  'subscribe-only': 'Subscribe-only token',
  'no-token': 'No token',
};

// Diff two peer-catalog snapshots and describe the change in human-readable
// form. The subscriber applies MSF deltas internally and re-fires the full
// catalog on every mutation, so the delta itself is not surfaced here — we
// reconstruct it by comparing the previous full snapshot.
function diffCatalogs(prev: FullCatalog | undefined, next: FullCatalog): string[] {
  if (!prev) return [`+catalog · ${next.tracks.length} tracks`];
  const msgs: string[] = [];
  const prevByName = new Map(prev.tracks.map((t) => [t.name, t]));
  const nextByName = new Map(next.tracks.map((t) => [t.name, t]));
  for (const [name, t] of nextByName) {
    const p = prevByName.get(name);
    if (!p) { msgs.push(`+${name} (${t.packaging})`); continue; }
    if (p.isLive !== t.isLive) msgs.push(`~${name} isLive→${t.isLive}`);
  }
  for (const name of prevByName.keys()) {
    if (!nextByName.has(name)) msgs.push(`-${name}`);
  }
  return msgs;
}

export function App() {
  const cfg = useTransportConfig();
  const {
    applyProfile, setRelay, setPublisher, setSubscriber, setPlayback, setTargetLatency,
    setAuthProvider, setAuthProviderState,
  } = useTransportActions();

  useEffect(() => {
    if (cfg.profile === 'interactive') applyProfile('live-streaming');
  }, [cfg.profile, applyProfile]);

  const switchToMoqxC4m = useCallback(() => {
    setRelay({ relays: [STUDIO_RELAY_URL], draft: 'draft-18' });
    setAuthProvider('moqx-c4m');
    setAuthProviderState({ catEnabled: true });
  }, [setRelay, setAuthProvider, setAuthProviderState]);

  // First visit without a shared link: start in the moqx C4M flow. Waits for the
  // profile switch above, since applyProfile resets the auth provider.
  useEffect(() => {
    if (!pendingStudioDefaults || cfg.profile === 'interactive') return;
    pendingStudioDefaults = false;
    switchToMoqxC4m();
  }, [cfg.profile, switchToMoqxC4m]);

  // Apply config from URL params (e.g. from shared link)
  useEffect(() => {
    if (!INITIAL_CONFIG) return;
    try {
      const shared = JSON.parse(atob(INITIAL_CONFIG));
      if (shared.profile) applyProfile(shared.profile);
      if (shared.relay) setRelay(shared.relay);
      if (shared.publisher) setPublisher(shared.publisher);
      if (shared.subscriber) setSubscriber(shared.subscriber);
      if (shared.playback) setPlayback(shared.playback);
      if (shared.targetLatencyMs != null) setTargetLatency(shared.targetLatencyMs);
      if (typeof shared.auth?.providerId === 'string') {
        setAuthProvider(shared.auth.providerId);
        if (shared.auth.providerState) setAuthProviderState(shared.auth.providerState);
      }
    } catch { /* ignore malformed config */ }
  }, [applyProfile, setRelay, setPublisher, setSubscriber, setPlayback, setTargetLatency, setAuthProvider, setAuthProviderState]);

  // C4M mode: the relay requires a CAT, so identity + rooms come from moat
  // (sign-in gate, room directory) instead of the free-text room field.
  // The profile follows the relay: c4m-01 for Cloudflare, c4m-02 for moqx.
  const catProfile = catProfileFor(cfg.auth);
  const catRequired = catProfile !== null;
  // Decoded CAT from the last join, shown so the grant is visible.
  const [lastCat, setLastCat] = useState<{ view: CatView; raw: string; roomNamespace: string } | null>(null);
  // Deliberately wrong CAT for the next join, to show the relay refusing it.
  const [authzTest, setAuthzTest] = useState<AuthzTest>('normal');
  const [moatSession, setMoatSession] = useState<MoatSession | null>(() => loadSession());
  const [catRoom, setCatRoom] = useState<StudioRoom | null>(null);
  const [liveRoomId, setLiveRoomId] = useState<string | null>(null);
  // Set when the user picks another room while live: leave + join on next render.
  const [switchPending, setSwitchPending] = useState(false);
  const [freeRoomId, setFreeRoomId] = useState<string>(INITIAL_ROOM_ID);
  const roomId = catRequired ? (catRoom?.slug ?? '') : freeRoomId;
  // Organization whose rooms Studio lists (C4M mode). Any org works on any relay.
  const [org, setOrgState] = useState<string>(initialOrg);
  // null until moat answers; then the orgs the user can pick from.
  const [orgs, setOrgs] = useState<string[] | null>(null);
  const setOrg = useCallback((next: string) => {
    setOrgState(next);
    setCatRoom(null);
    try { localStorage.setItem(ORG_KEY, next); } catch { /* storage unavailable */ }
  }, []);
  // An org from a link, or one picked before, that no longer exists: pick again.
  useEffect(() => {
    if (orgs && org && !orgs.includes(org)) {
      setOrgState('');
      try { localStorage.removeItem(ORG_KEY); } catch { /* storage unavailable */ }
    }
  }, [orgs, org]);
  const chooseOrg = useCallback(() => {
    setOrgState('');
    setCatRoom(null);
  }, []);
  useEffect(() => {
    if (!catRequired) return;
    listOrgs()
      .then((list) => setOrgs(list.map((o) => o.name)))
      .catch(() => setOrgs([]));
  }, [catRequired]);
  const roomNamespace = catRequired ? (catRoom?.namespace ?? []) : ['studio', freeRoomId];
  const roomNamespaceStr = roomNamespace.join('/');
  const [status, setStatus] = useState<StatusState>('idle');
  const [error, setError] = useState<StudioError | null>(null);
  // Joined, but the relay refused our PUBLISH: watching only.
  const [watchNotice, setWatchNotice] = useState<StudioError | null>(null);
  // Publishing anyway with a short-lived per-request token, and what the relay said about it.
  const [pubToken, setPubToken] = useState<PubTokenState>({ phase: 'idle' });
  const [pubLifetime, setPubLifetime] = useState(30);
  // Every pub_token requested in this session, oldest first, with what the relay did with it.
  const [pubTokens, setPubTokens] = useState<PubTokenRecord[]>([]);
  const updateLastPubToken = useCallback((patch: Partial<PubTokenRecord>) => {
    setPubTokens((cur) => (cur.length ? [...cur.slice(0, -1), { ...cur[cur.length - 1], ...patch }] : cur));
  }, []);
  // What the relay decided about our publishing, oldest first: refused at join, allowed with a
  // pub_token, ended at its expiry, and again for each later request.
  const [pubLog, setPubLog] = useState<PubOutcome[]>([]);
  const logPub = useCallback((outcome: PubOutcome['outcome'], text: string) => {
    setPubLog((cur) => [...cur, { at: Date.now(), outcome, text }]);
  }, []);
  const statusRef = useRef<StatusState>('idle');
  statusRef.current = status;
  // What the current join attempt sent, so a failure can be explained.
  const errorCtxRef = useRef<Omit<ErrorContext, 'duringSetup'>>({
    catRequired: false, tokenSent: false, room: '', roomNamespace: '', selfNamespace: '',
  });
  const authzTestRef = useRef<AuthzTest>('normal');
  // Keep the first error of an attempt: later ones are usually its fallout.
  const fail = useCallback((err: unknown) => {
    const explained = explainError(err, { ...errorCtxRef.current, duringSetup: statusRef.current !== 'ready' });
    const test = authzTestRef.current;
    if (errorCtxRef.current.catRequired && test !== 'normal') {
      explained.body = `Authorization test “${AUTHZ_TEST_LABEL[test]}”: this failure is expected. ${explained.body}`;
    }
    setError((prev) => prev ?? explained);
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => { if (error) globalThis.scrollTo?.({ top: 0, behavior: 'smooth' }); }, [error]);
  const [inspectorTab, setInspectorTab] = useState<'people' | 'activity' | 'access' | 'media'>('people');
  const [panelOpen, setPanelOpen] = useState(initialPanelOpen);
  const togglePanel = useCallback(() => {
    setPanelOpen((open) => {
      try { localStorage.setItem(PANEL_KEY, open ? '0' : '1'); } catch { /* storage unavailable */ }
      return !open;
    });
  }, []);
  const [shareCopied, setShareCopied] = useState(false);
  const audioRef = useRef<PeerAudioPlayer | null>(null);
  audioRef.current ??= new PeerAudioPlayer();
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [roster, setRoster] = useState<Record<string, RosterEntry>>({});
  const [localStream, setLocalStream] = useState<MediaStream | undefined>(undefined);
  const [peerVideoFrames, setPeerVideoFrames] = useState<Map<string, VideoFrame>>(new Map());
  const [peerCatalogs, setPeerCatalogs] = useState<Record<string, FullCatalog>>({});
  const [catalogLog, setCatalogLog] = useState<Array<{ t: number; peerId: string; msg: string }>>([]);
  const [muted, setMuted] = useState(false);
  const [videoOff, setVideoOff] = useState(false);
  const [publishMedia, setPublishMedia] = useState(true);
  const [peerTimelines, setPeerTimelines] = useState<Record<string, GroupPtsPoint[]>>({});
  const [dvrPeer, setDvrPeer] = useState<string | null>(null);
  const [dvrHandle, setDvrHandle] = useState<PeerDvrHandle | null>(null);
  const roomRef = useRef<StudioBroadcast | null>(null);
  const startedAtRef = useRef<number>(0);

  const disconnect = useCallback(async () => {
    const r = roomRef.current;
    roomRef.current = null;
    if (r) await r.close();
    audioRef.current?.stop();
    setLiveRoomId(null);
    setStatus('idle');
    setWatchNotice(null);
    setPubToken({ phase: 'idle' });
    setPubTokens([]);
    setPubLog([]);
    setEntries([]);
    setRoster({});
    setLocalStream(undefined);
    setPeerVideoFrames((prev) => {
      for (const f of prev.values()) try { f.close(); } catch { /* noop */ }
      return new Map();
    });
    setPeerCatalogs({});
    setCatalogLog([]);
    setPeerTimelines({});
    setDvrPeer(null);
    if (dvrHandle) void dvrHandle.stop();
    setDvrHandle(null);
  }, [dvrHandle]);

  useEffect(() => () => { void disconnect(); }, [disconnect]);

  const signIn = useCallback((s: MoatSession) => {
    saveSession(s);
    setMoatSession(s);
  }, []);

  const signOut = useCallback(() => {
    void disconnect();
    if (moatSession?.provider !== 'guest') forgetGoogleAccount();
    saveSession(null);
    setMoatSession(null);
    setCatRoom(null);
    setLastCat(null);
    setError(null);
  }, [disconnect, moatSession]);

  const connect = useCallback(async () => {
    // Called from the Join click: start audio output while the gesture counts.
    audioRef.current?.resume();
    await disconnect();
    setError(null);
    authzTestRef.current = authzTest;
    errorCtxRef.current = {
      catRequired, tokenSent: false, room: catRoom?.name ?? roomId,
      roomNamespace: roomNamespaceStr, selfNamespace: `${roomNamespaceStr}/${SELF_ID}`,
    };
    setStatus('connecting');
    startedAtRef.current = Date.now();
    try {
      let authToken: { raw: string; type: number } | undefined;
      if (catRequired) {
        if (!moatSession || !catRoom) throw new Error('Sign in and pick a room first');
        // Fresh CAT per connect: scoped to this room, short-lived (moat default 1h).
        // The authorization test swaps in a wrong one on purpose.
        let tokenRoom = catRoom;
        if (authzTest === 'other-room') {
          const guest = moatSession.provider === 'guest';
          const other = (await listStudioRooms(org)).find((r) =>
            r.id !== catRoom.id && !(guest && r.visibility === 'authenticated'));
          if (!other) throw new Error('Authorization test: no other room to borrow a token from');
          tokenRoom = other;
        }
        if (authzTest !== 'no-token') {
          authToken = await mintCat(moatSession, tokenRoom, catProfile,
            authzTest === 'subscribe-only' ? 'subscriber' : 'pubsub');
        }
        let view: CatView | null = null;
        try { view = authToken ? decodeCat(authToken.raw) : null; } catch { /* undecodable */ }
        setLastCat(view && authToken ? { view, raw: authToken.raw, roomNamespace: roomNamespaceStr } : null);
        errorCtxRef.current = { ...errorCtxRef.current, tokenSent: !!authToken, scopes: view?.scopes };
      } else {
        setLastCat(null);
      }
      const broadcast = await openStudioBroadcast({
        transport: cfg,
        roomId,
        roomNamespace,
        selfId: SELF_ID,
        publishMedia,
        authToken,
        onPeerJoined: (peerId) => {
          setRoster((cur) => ({ ...cur, [peerId]: { peerId, role: 'guest', delivery: 'stream', priority: cfg.publisher.publisherPriority } }));
        },
        onPeerLeft: (peerId) => {
          audioRef.current?.removePeer(peerId);
          setRoster((cur) => {
            const { [peerId]: _drop, ...rest } = cur;
            void _drop;
            return rest;
          });
          setPeerVideoFrames((cur) => {
            const next = new Map(cur);
            const f = next.get(peerId);
            if (f) { try { f.close(); } catch { /* noop */ } }
            next.delete(peerId);
            return next;
          });
          setPeerCatalogs((cur) => {
            const { [peerId]: _drop, ...rest } = cur;
            void _drop;
            return rest;
          });
          setPeerTimelines((cur) => {
            const { [peerId]: _drop, ...rest } = cur;
            void _drop;
            return rest;
          });
          if (dvrPeer === peerId) {
            setDvrPeer(null);
            if (dvrHandle) void dvrHandle.stop();
            setDvrHandle(null);
          }
        },
        onEvent: (peerId, evt) => {
          setEntries((cur) => [...cur, { ...evt, peerId, receivedAt: Date.now() }].slice(-256));
        },
        onPeerVideoFrame: (peerId, frame) => {
          setPeerVideoFrames((cur) => {
            const next = new Map(cur);
            const prev = next.get(peerId);
            if (prev) { try { prev.close(); } catch { /* noop */ } }
            next.set(peerId, frame);
            return next;
          });
        },
        onPeerAudioData: (peerId, audio) => {
          if (audioRef.current) audioRef.current.play(peerId, audio);
          else audio.close();
        },
        onPeerMediaTimeline: (peerId, point) => {
          setPeerTimelines((cur) => {
            const prev = cur[peerId] ?? [];
            const g = typeof point.groupId === 'bigint' ? Number(point.groupId) : point.groupId;
            if (prev.some((p) => p.groupId === g)) return cur;
            return { ...cur, [peerId]: [...prev, { groupId: g, ptsMs: point.mediaPTS }] };
          });
        },
        onPeerCatalog: (peerId, catalog) => {
          setPeerCatalogs((cur) => {
            const prev = cur[peerId];
            const changes = diffCatalogs(prev, catalog);
            if (changes.length > 0) {
              const now = Date.now();
              setCatalogLog((log) => [
                ...changes.map((msg) => ({ t: now, peerId, msg })),
                ...log,
              ].slice(0, 64));
            }
            return { ...cur, [peerId]: catalog };
          });
          setEntries((cur) => [...cur, {
            t: Date.now() - startedAtRef.current,
            kind: 'meta' as const,
            label: `catalog from ${peerId}: ${catalog.tracks.length} tracks`,
            peerId,
            receivedAt: Date.now(),
          }].slice(-256));
        },
        onError: (err) => {
          fail(err);
          setStatus('error');
        },
        // The relay ended the publishing a pub_token authorized: say what it reported.
        onPublishingEnded: ({ expired, reason }) => {
          setLocalStream(undefined);
          setRoster((cur) => (cur[SELF_ID] ? { ...cur, [SELF_ID]: { ...cur[SELF_ID], role: 'viewer' } } : cur));
          setPubToken({ phase: 'ended', expired, reason });
          updateLastPubToken({ status: expired ? 'expired' : 'ended', endedAt: Date.now(), reason });
          logPub(expired ? 'expired' : 'ended', expired
            ? `moqx reset PUBLISH_NAMESPACE with EXPIRED_AUTH_TOKEN and ended each PUBLISH (${reason})`
            : `moqx withdrew the namespace: ${reason}`);
        },
      });
      roomRef.current = broadcast;
      setLocalStream(broadcast.getLocalStream());
      if (broadcast.watchOnly) {
        const notice = explainWatchOnly(broadcast.watchOnly, errorCtxRef.current);
        if (authzTestRef.current !== 'normal') {
          notice.body = `Authorization test “${AUTHZ_TEST_LABEL[authzTestRef.current]}”: this is expected. ${notice.body}`;
        }
        setWatchNotice(notice);
        logPub('refused', broadcast.watchOnly.message);
      }
      // Merge — don't replace. Peers whose NAMESPACE arrived during the
      // openStudioBroadcast await already sit in `roster` via onPeerJoined;
      // an object-literal setRoster here would wipe them and drop their tiles.
      setRoster((cur) => ({
        ...cur,
        [SELF_ID]: { peerId: SELF_ID, role: broadcast.watchOnly ? 'viewer' : 'host', delivery: 'stream', priority: cfg.publisher.publisherPriority },
      }));
      setLiveRoomId(catRequired ? (catRoom?.id ?? null) : null);
      setStatus('ready');
      await broadcast.emitEvent({ t: Date.now() - startedAtRef.current, kind: 'join', label: `${SELF_ID} live` });
    } catch (err) {
      if (err instanceof MoatAuthError) {
        saveSession(null);
        setMoatSession(null);
      }
      fail(err);
      setStatus('error');
    }
  }, [cfg, disconnect, publishMedia, roomId, roomNamespace, roomNamespaceStr, org, catRequired, catProfile, moatSession, catRoom, authzTest, fail]);

  // A viewer asks moat for a short-lived publisher token (with moqt-reval) and
  // sends it on its own PUBLISH_NAMESPACE and PUBLISH requests. The relay
  // authorizes those with it, and ends them when it expires.
  const requestPublish = useCallback(async () => {
    const room = roomRef.current;
    if (!room || !moatSession || !catRoom) return;
    setPubToken({ phase: 'requesting' });
    try {
      const token = await mintCat(moatSession, catRoom, catProfile ?? undefined, 'publisher',
        { lifetimeSecs: pubLifetime, revalSecs: pubLifetime });
      let view: CatView | null = null;
      try { view = decodeCat(token.raw); } catch { /* undecodable */ }
      const tracked = view !== null;
      if (view) setPubTokens((cur) => [...cur, { view, raw: token.raw, status: 'pending' }]);
      try {
        await room.upgrade({ tokenBytes: base64urlDecode(token.raw), tokenType: token.type });
      } catch (err) {
        if (tracked) updateLastPubToken({ status: 'refused', endedAt: Date.now(), reason: (err as Error).message });
        throw err;
      }
      if (tracked) updateLastPubToken({ status: 'active' });
      setLocalStream(room.getLocalStream());
      setRoster((cur) => (cur[SELF_ID] ? { ...cur, [SELF_ID]: { ...cur[SELF_ID], role: 'host' } } : cur));
      const revalidates = view?.revalSecs !== undefined;
      setPubToken({ phase: 'publishing', expiresAt: token.expiresAt, revalidates });
      const lifetime = view?.issuedAt !== undefined ? `${Math.round((token.expiresAt - view.issuedAt) / 1000)} s ` : '';
      logPub('allowed', `pub_token accepted: PUBLISH_NAMESPACE and each PUBLISH allowed until `
        + `${new Date(token.expiresAt).toLocaleTimeString()} (${lifetime}token, ${revalidates ? 'moqt-reval' : 'no moqt-reval'})`);
    } catch (err) {
      if (err instanceof MoatAuthError) {
        saveSession(null);
        setMoatSession(null);
      }
      const error = explainError(err, { ...errorCtxRef.current, duringSetup: false });
      setPubToken({ phase: 'failed', error });
      logPub('refused', error.raw);
    }
  }, [moatSession, catRoom, catProfile, pubLifetime, logPub, updateLastPubToken]);

  // Picking a room: while live in another room, leave it and join the new one.
  const selectRoom = useCallback((room: StudioRoom) => {
    setCatRoom(room);
    if (liveRoomId && liveRoomId !== room.id) setSwitchPending(true);
  }, [liveRoomId]);

  useEffect(() => {
    if (!switchPending || !catRoom) return;
    setSwitchPending(false);
    void connect(); // connect() disconnects the current room first
  }, [switchPending, catRoom, connect]);

  // Join from a room card: select the room, then connect once that render has it.
  const [joinRequest, setJoinRequest] = useState<string | null>(null);
  const joinRoom = useCallback((room: StudioRoom) => {
    setCatRoom(room);
    setJoinRequest(room.id);
  }, []);
  useEffect(() => {
    if (!joinRequest || catRoom?.id !== joinRequest) return;
    setJoinRequest(null);
    void connect();
  }, [joinRequest, catRoom, connect]);

  const emit = useCallback(async (kind: TimelineEvent['kind'], label: string) => {
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.emitEvent({ t: Date.now() - startedAtRef.current, kind, label });
    } catch (err) {
      fail(err);
    }
  }, [fail]);

  const handleToggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    roomRef.current?.setLocalMuted(next);
  }, [muted]);

  const handleToggleVideo = useCallback(() => {
    const next = !videoOff;
    setVideoOff(next);
    roomRef.current?.setLocalVideoOff(next);
  }, [videoOff]);

  const handleToggleDvr = useCallback((peerId: string) => {
    const room = roomRef.current;
    if (!room) return;
    // Already rewinding this peer — return to live.
    if (dvrPeer === peerId) {
      if (dvrHandle) void dvrHandle.stop();
      setDvrHandle(null);
      setDvrPeer(null);
      return;
    }
    // Switching peers: stop the previous DVR first.
    if (dvrHandle) void dvrHandle.stop();
    const catalog = peerCatalogs[peerId];
    if (!catalog) return;
    const handle = room.startPeerDvr(peerId, {
      onDvrFrame: (frame) => { try { frame.close(); } catch { /* noop */ } },
      catalog,
    });
    if (!handle) return;
    setDvrHandle(handle);
    setDvrPeer(peerId);
  }, [dvrPeer, dvrHandle, peerCatalogs]);

  const peerHasVideo = (peerId: string): boolean => {
    const cat = peerCatalogs[peerId];
    if (!cat) return false;
    return cat.tracks.some((t) => t.name === 'video');
  };

  const tiles: MediaTile[] = [
    ...(publishMedia && (!watchNotice || pubToken.phase === 'publishing') ? [{ peerId: SELF_ID, isSelf: true }] : []),
    ...Object.keys(roster)
      .filter((id) => id !== SELF_ID && peerHasVideo(id))
      .map((id) => ({ peerId: id, isSelf: false })),
  ];

  const totalPeerTracks = Object.values(peerCatalogs).reduce((n, c) => n + c.tracks.length, 0);
  const isDraft16 = cfg.relay.draft === 'draft-16';

  const shareRoom = useCallback(() => {
    const url = new URL(globalThis.location.href);
    url.searchParams.set('room', roomId);
    if (catRequired && org) url.searchParams.set('org', org);
    else url.searchParams.delete('org');
    const shared = {
      profile: cfg.profile,
      relay: cfg.relay,
      publisher: cfg.publisher,
      subscriber: cfg.subscriber,
      playback: cfg.playback,
      targetLatencyMs: cfg.targetLatencyMs,
      // C4M rooms: the recipient needs the same auth provider. For Cloudflare
      // that includes the relay connection token; it only selects the relay,
      // and without a CAT (sign-in + room) the relay refuses the session, so
      // the token is only shared when C4M is required. moqx has no relay token.
      ...(catProfile === 'c4m-01' ? {
        auth: {
          providerId: cfg.auth.providerId,
          providerState: { relayJwt: (cfg.auth.providerState as { relayJwt?: string }).relayJwt, catEnabled: true },
        },
      } : catProfile === 'c4m-02' ? {
        auth: { providerId: cfg.auth.providerId, providerState: { catEnabled: true } },
      } : {}),
    };
    url.searchParams.set('config', btoa(JSON.stringify(shared)));
    navigator.clipboard?.writeText(url.toString()).then(() => {
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 1500);
    }).catch(() => { /* clipboard may be unavailable */ });
  }, [roomId, cfg, catProfile, catRequired, org]);

  useEffect(() => {
    if (!roomId) return; // C4M mode before a room is picked: keep ?room= for preselect
    const url = new URL(globalThis.location.href);
    const current = url.searchParams.get('room') ?? '';
    if (current !== roomId) {
      url.searchParams.set('room', roomId);
      globalThis.history?.replaceState(null, '', url.toString());
    }
  }, [roomId]);

  const roomLocked = status === 'ready' || status === 'connecting';
  const canGoLive = !catRequired || (moatSession !== null && catRoom !== null);
  const live = status === 'ready';
  const relayHost = (() => { try { return new URL(cfg.relay.relays[0]).host; } catch { return cfg.relay.relays[0]; } })();
  const relayKind = cfg.auth.providerId === 'moqx-c4m' ? 'moqx' : cfg.auth.providerId === 'cloudflare-moq-rs' ? 'Cloudflare' : 'Relay';
  const roomLabel = catRequired ? (catRoom?.name ?? null) : freeRoomId;
  const joinLabel = catRequired ? 'Join room' : 'Go live';
  const peerCount = Object.keys(roster).filter((id) => id !== SELF_ID).length;

  const errorCard = error ? (
    <div className="st-error" role="alert">
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1 }}>
          <div className="st-error-title">{error.title}</div>
          <div className="st-error-body">{error.body}</div>
        </div>
        <button className="st-text-btn" onClick={() => setError(null)}>Dismiss</button>
      </div>
      {error.raw !== error.body ? (
        <details className="st-disclosure" style={{ marginTop: 8 }}>
          <summary>Details</summary>
          <div className="st-mono st-muted" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>{error.raw}</div>
        </details>
      ) : null}
    </div>
  ) : null;

  const pubNotice = pubTokenNotice(pubToken);
  const watchCard = watchNotice ? (
    <div className={`st-error st-notice${pubNotice?.tone === 'warn' ? ' warn' : ''}`} role="status">
      <div className="st-error-title">{pubNotice?.title ?? watchNotice.title}</div>
      <div className="st-error-body">{pubNotice?.body ?? watchNotice.body}</div>
      {catRequired ? (
        <PublishUpgrade state={pubToken} lifetimeSecs={pubLifetime} onLifetimeChange={setPubLifetime}
          onRequest={() => void requestPublish()} />
      ) : null}
      <details className="st-disclosure" style={{ marginTop: 8 }}>
        <summary>Details{pubLog.length > 1 ? ` · ${pubLog.length} outcomes` : ''}</summary>
        <PubOutcomeLog entries={pubLog} />
      </details>
    </div>
  ) : null;

  const relayFooter = (
    <div className="st-footer">
      <span className="st-mono">{relayHost}</span> · {relayKind} · {cfg.relay.draft}{' '}
      <button className="st-text-btn" onClick={() => setSettingsOpen(true)}>Change</button>
    </div>
  );

  const tokenSent = error && catRequired && lastCat ? (
    <details className="st-disclosure">
      <summary>Token that was sent</summary>
      <div style={{ marginTop: 10 }}>
        <CatGrantPanel
          cat={lastCat.view}
          raw={lastCat.raw}
          roomNamespace={lastCat.roomNamespace}
          joinNamespace={`${lastCat.roomNamespace}/${SELF_ID}`}
          relayUrl={cfg.relay.relays[0]}
        />
      </div>
    </details>
  ) : null;

  const mediaSwitch = (
    <label className="st-switch-row">
      <span>
        <span style={{ fontWeight: 500 }}>Join with camera and microphone</span>
        <span className="st-faint st-small" style={{ display: 'block' }}>
          {publishMedia ? 'Others see and hear you.' : 'You join to watch and listen only.'}
        </span>
      </span>
      <Toggle checked={publishMedia} onChange={setPublishMedia} ariaLabel="Join with camera and microphone" />
    </label>
  );

  let lobby: JSX.Element;
  if (catRequired && !moatSession) {
    lobby = (
      <div className="st-lobby st-welcome">
        <div className="st-hero">
          <div className="st-hero-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round"><path d="M5 9v6M9.5 6v12M14 9v6M18.5 11v2" /></svg>
          </div>
          <h1 className="st-hero-title">Studio</h1>
          <p className="st-lede" style={{ textAlign: 'center' }}>
            Live rooms over Media over QUIC. Sign in to see your organization's rooms.
          </p>
        </div>
        {errorCard}
        <LoginPanel onSignedIn={signIn} />
        {relayFooter}
      </div>
    );
  } else if (catRequired) {
    lobby = (
      <div className="st-lobby">
        {errorCard}
        {tokenSent}
        {orgs === null ? (
          <div className="st-empty">Loading organizations…</div>
        ) : orgs.length === 0 ? (
          <div className="st-card" style={{ textAlign: 'center' }}>
            <div style={{ fontWeight: 600, fontSize: 17 }}>No organizations yet</div>
            <div className="st-muted st-small" style={{ marginTop: 6 }}>
              Organizations are set up by the operator. Once one exists, its rooms show up here.
            </div>
          </div>
        ) : !org || !orgs.includes(org) ? (
          <OrgPicker orgs={orgs} onPick={setOrg} />
        ) : (
          <>
            <div className="st-org-bar">
              <span className="st-room-icon st-org-icon" aria-hidden="true">{org[0]?.toUpperCase()}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span className="st-faint st-small" style={{ display: 'block' }}>Organization</span>
                <span style={{ fontWeight: 600 }}>{org}</span>
              </span>
              <button className="st-small-secondary" onClick={chooseOrg} disabled={status === 'connecting'}>Switch</button>
            </div>
            <RoomPicker
              key={org}
              session={moatSession!}
              org={org}
              selected={catRoom}
              liveRoomId={liveRoomId}
              initialSlug={INITIAL_PARAMS.get('room')}
              disabled={status === 'connecting'}
              joiningId={status === 'connecting' ? (catRoom?.id ?? null) : null}
              onSelect={selectRoom}
              onJoin={joinRoom}
              onSignOut={signOut}
            />
          </>
        )}
        {orgs && org && orgs.includes(org) ? mediaSwitch : null}
        {orgs && org && orgs.includes(org) ? (
          <details className="st-disclosure st-advanced">
            <summary>Authorization test</summary>
            <div style={{ marginTop: 10 }}>
              <AuthzTestPanel value={authzTest} onChange={setAuthzTest} disabled={roomLocked} />
            </div>
          </details>
        ) : null}
        {relayFooter}
      </div>
    );
  } else {
    lobby = (
      <div className="st-lobby">
        <h1 className="st-h1">Go live</h1>
        {errorCard}
        <div className="st-card" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 16 }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600 }}>Organizations and access tokens</div>
            <div className="st-muted st-small" style={{ marginTop: 2 }}>
              This relay is used without access tokens, so there are no organizations or rooms to pick.
              Use the moqx relay with C4M access tokens to sign in and join an organization's rooms.
            </div>
          </div>
          <button className="ak-btn ak-btn-primary" onClick={switchToMoqxC4m} disabled={roomLocked}>
            Use moqx with access tokens
          </button>
        </div>
        <input
          className="ak-input st-field"
          value={freeRoomId}
          onChange={(e) => setFreeRoomId(e.target.value.trim() || 'default')}
          disabled={roomLocked}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          placeholder="Room name"
          aria-label="Room name"
        />
        {mediaSwitch}
        <button className="st-primary-btn" onClick={() => void connect()} disabled={!canGoLive || status === 'connecting'}>
          {status === 'connecting' ? 'Joining…' : joinLabel}
        </button>
        {relayFooter}
      </div>
    );
  }

  const inspectorTabs: Array<{ id: typeof inspectorTab; label: string }> = [
    { id: 'people', label: `People${peerCount ? ` ${peerCount + 1}` : ''}` },
    { id: 'activity', label: 'Activity' },
    ...(catRequired ? [{ id: 'access' as const, label: 'Access' }] : []),
    { id: 'media', label: 'Media' },
  ];

  const stage = (
    <div className={`st-stage-layout${panelOpen ? '' : ' panel-closed'}`}>
      <div className="st-stage">
        {error ? <div style={{ padding: '12px 12px 0' }}>{errorCard}</div> : null}
        {watchCard ? <div style={{ padding: '12px 12px 0' }}>{watchCard}</div> : null}
        {isDraft16 ? (
          <div className="st-stage-note" style={{ paddingTop: 12 }}>
            Draft-16 has no namespace subscribe, so peers only find each other through announcements.
          </div>
        ) : null}
        <MediaGrid
          tiles={tiles}
          localStream={localStream}
          peerVideoFrames={peerVideoFrames}
          muted={muted}
          videoOff={videoOff}
          dvrPeer={dvrPeer}
          onToggleDvr={handleToggleDvr}
        />
        {dvrPeer && dvrHandle ? (
          <div style={{ padding: '0 12px' }}>
            <PeerDvrPanel
              peerId={dvrPeer}
              handle={dvrHandle}
              timeline={peerTimelines[dvrPeer] ?? []}
              liveEdgeMs={(peerTimelines[dvrPeer]?.at(-1)?.ptsMs) ?? 0}
              onClose={() => handleToggleDvr(dvrPeer)}
            />
          </div>
        ) : null}
        <div className="st-controls">
          <button
            className={`st-control${muted ? ' off' : ''}`}
            onClick={handleToggleMute}
            disabled={!localStream}
            title={muted ? 'Unmute' : 'Mute'}
            aria-label={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? MIC_OFF_ICON : MIC_ICON}
          </button>
          <button
            className={`st-control${videoOff ? ' off' : ''}`}
            onClick={handleToggleVideo}
            disabled={!localStream}
            title={videoOff ? 'Turn camera on' : 'Turn camera off'}
            aria-label={videoOff ? 'Turn camera on' : 'Turn camera off'}
          >
            {videoOff ? CAMERA_OFF_ICON : CAMERA_ICON}
          </button>
          <button className="st-control leave" onClick={() => void disconnect()}>
            {catRequired ? 'Leave room' : 'Stop'}
          </button>
        </div>
      </div>

      <button
        className="st-panel-handle"
        onClick={togglePanel}
        title={panelOpen ? 'Hide details' : 'Show people, activity, access and media'}
        aria-label={panelOpen ? 'Hide details' : 'Show details'}
        aria-expanded={panelOpen}
        aria-controls="st-inspector"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={panelOpen ? 'M9 6l6 6-6 6' : 'M15 6l-6 6 6 6'} />
        </svg>
        <span className="st-panel-handle-label">{panelOpen ? 'Hide details' : 'Details'}</span>
      </button>
      {panelOpen ? (
        <aside className="st-inspector" id="st-inspector">
          <div className="st-inspector-head">
            <div className="st-segmented" role="tablist">
              {inspectorTabs.map((t) => (
                <button
                  key={t.id}
                  role="tab"
                  aria-selected={inspectorTab === t.id}
                  className={inspectorTab === t.id ? 'active' : ''}
                  onClick={() => setInspectorTab(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="st-inspector-body">
            {inspectorTab === 'people' ? <StreamRoster entries={Object.values(roster)} selfId={SELF_ID} /> : null}
            {inspectorTab === 'activity' ? (
              <>
                <EventComposer onEmit={(kind, label) => void emit(kind, label)} disabled={!live} />
                <Timeline entries={entries} durationMs={60_000} selfId={SELF_ID} />
              </>
            ) : null}
            {inspectorTab === 'access' ? (
              <AccessTab
                session={lastCat}
                selfId={SELF_ID}
                relayUrl={cfg.relay.relays[0]}
                watchOnly={!!watchNotice}
                pubToken={pubToken}
                pubTokens={pubTokens}
              />
            ) : null}
            {inspectorTab === 'media' ? (
              <>
                <section>
                  <div className="st-section-title">Tracks</div>
                  {totalPeerTracks === 0 ? (
                    <div className="st-muted st-small" style={{ marginLeft: 4 }}>No peer catalogs yet.</div>
                  ) : (
                    <div className="st-list">
                      {Object.entries(peerCatalogs).map(([peerId, catalog]) => (
                        <div key={peerId} className="st-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                          <span style={{ fontWeight: 500 }}>{peerId}</span>
                          <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                            {catalog.tracks.map((t, i) => (
                              <span key={i} className="st-tag">{t.name} · {t.packaging}</span>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                {catalogLog.length > 0 ? (
                  <section>
                    <div className="st-section-title">Catalog changes</div>
                    <div className="st-list" style={{ maxHeight: 260, overflowY: 'auto' }}>
                      {catalogLog.map((e, i) => (
                        <div key={i} className="st-list-row st-small" style={{ gap: 8 }}>
                          <span className="st-faint st-mono">{new Date(e.t).toLocaleTimeString([], { hour12: false })}</span>
                          <span style={{ fontWeight: 500 }}>{e.peerId}</span>
                          <span className="st-muted" style={{ flex: 1 }}>{e.msg}</span>
                        </div>
                      ))}
                    </div>
                  </section>
                ) : null}
              </>
            ) : null}
          </div>
        </aside>
      ) : null}
    </div>
  );

  return (
    <div className="st-app">
      <TopBar
        status={status}
        roomName={roomLabel}
        people={peerCount + 1}
        selfId={SELF_ID}
        badge={watchNotice ? (pubToken.phase === 'publishing' ? 'pub_token' : 'Watching') : undefined}
        session={catRequired ? moatSession : null}
        shareCopied={shareCopied}
        onShare={shareRoom}
        onSignOut={signOut}
        onSettings={() => setSettingsOpen(true)}
      />
      {live ? stage : lobby}
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
