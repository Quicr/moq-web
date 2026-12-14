// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

import { cloudflareAdapter } from '@moq-web/app-kit/auth';
import { connectMoqtSession, type ConnectedSession } from '@moq-web/app-kit/moqt';
import type { TransportConfig } from '@moq-web/app-kit/transport';
import { MediaSession, SubscribePipeline, type MediaConfig, type SubscribePipelineConfig } from '@moq-web/media';
import type { FetchOptions } from '@moq-web/session';
import {
  MSFSession,
  createCatalog,
  createDelta,
  CATALOG_TRACK_NAME,
  encodeEventTimelineEntry,
  decodeEventTimelineEntry,
  encodeMediaTimelineEntry,
  decodeMediaTimelineEntry,
  type EventTimelineEntry,
  type MediaTimelineEntry,
  type MediaTimelinePoint,
  type FullCatalog,
} from '@moq-web/msf';
import type { IncomingPublishEvent, RequestAuthToken, RequestRejectedError } from '@moq-web/session';
import { StreamResetErrorCodeDraft18 } from '@moq-web/core';
import { isScopeRefusal } from './errors';

const EVENT_TRACK = 'timeline';
const MEDIA_TIMELINE_TRACK = 'mediatimeline';
const VIDEO_TRACK = 'video';
const AUDIO_TRACK = 'audio';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const MEDIA_CONFIG: MediaConfig = {
  videoBitrate: 1_200_000,
  audioBitrate: 64_000,
  videoResolution: '720p',
  videoEnabled: true,
  audioEnabled: true,
  deliveryMode: 'stream',
  audioDeliveryMode: 'datagram',
  keyframeInterval: 1,
  isLive: true,
  catalogFramerate: 30,
  filterType: 'latest',
};

export interface TimelineEvent {
  t: number;
  label: string;
  kind: 'meta' | 'join' | 'delta';
}

// Accept either an MSF EventTimelineEntry `{ t, data: { kind, label } }` or the
// legacy JSON shape `{ t, kind, label }` we shipped before the codec migration.
// Kept until every deployed peer publishes the MSF form.
function parseTimelineEvent(raw: unknown): TimelineEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.data === 'object' && obj.data !== null) {
    const point = decodeEventTimelineEntry(obj as EventTimelineEntry);
    const data = point.data ?? {};
    const kind = (data as { kind?: unknown }).kind;
    const label = (data as { label?: unknown }).label;
    if (typeof label !== 'string' || (kind !== 'meta' && kind !== 'join' && kind !== 'delta')) return null;
    return { t: point.wallclockTime ?? Date.now(), kind, label };
  }
  const kind = obj.kind;
  const label = obj.label;
  const t = obj.t;
  if (typeof label !== 'string' || typeof t !== 'number') return null;
  if (kind !== 'meta' && kind !== 'join' && kind !== 'delta') return null;
  return { t, kind, label };
}

export interface PeerDvrDriver {
  fetch: (window: {
    startGroup: number;
    endGroup: number;
    onObject: (groupId: number, objectId: number, data: Uint8Array) => void;
    fetchOptions?: FetchOptions;
  }) => Promise<bigint>;
  cancel: (rid: bigint) => Promise<void>;
}

export interface PeerDvrHandle {
  /** Ready-to-attach FetchDriver for `useSawtoothFetch`. */
  driver: PeerDvrDriver;
  /** Feed FETCH objects into the decode pipeline. Frames land in the peer canvas. */
  pushObject: (data: Uint8Array, groupId: number, objectId: number, ptsUs: number) => void;
  /**
   * Register (or clear) a paint sink for decoded DVR frames. The DVR panel
   * component owns the canvas ref, so it installs the sink on mount and clears
   * it on unmount. Passing `null` swallows frames until the next sink is set.
   */
  setFrameSink: (sink: ((frame: VideoFrame) => void) | null) => void;
  stop: () => Promise<void>;
}

export interface StudioBroadcast {
  namespace: string[];
  connected: ConnectedSession;
  /**
   * Set when the relay refused our first PUBLISH on scope (a subscribe-only
   * token) while letting us watch: we joined without publishing anything.
   */
  watchOnly?: RequestRejectedError;
  /**
   * Start publishing in a watch-only session by attaching `authToken` to each
   * publishing request (PUBLISH_NAMESPACE and every PUBLISH). The relay
   * authorizes them with that token; the session's own grants are unchanged.
   * Rejects if the relay refuses any of them.
   */
  upgrade: (authToken: RequestAuthToken) => Promise<void>;
  emitEvent: (evt: TimelineEvent) => Promise<void>;
  getLocalStream: () => MediaStream | undefined;
  setLocalMuted: (muted: boolean) => void;
  setLocalVideoOff: (off: boolean) => void;
  /**
   * Open a per-peer DVR pipeline. Runs alongside the live SUBSCRIBE — the live
   * decode keeps painting into `onPeerVideoFrame`, and the DVR decode paints
   * into `onDvrFrame` so the tile can render either one.
   */
  startPeerDvr: (peerId: string, opts: {
    onDvrFrame: (frame: VideoFrame) => void;
    catalog: FullCatalog;
  }) => PeerDvrHandle | null;
  close: () => Promise<void>;
}

export interface OpenStudioOptions {
  transport: TransportConfig;
  roomId: string;
  /** Room namespace; defaults to `studio/<roomId>`. Org rooms live under `orgs/<org>/studio/<slug>`. */
  roomNamespace?: string[];
  selfId: string;
  displayName?: string;
  publishMedia: boolean;
  /** CAT for SETUP AUTHORIZATION_TOKEN when the relay requires C4M. */
  authToken?: { raw: string; type: number };
  onEvent: (peerId: string, evt: TimelineEvent) => void;
  onPeerJoined: (peerId: string) => void;
  onPeerLeft: (peerId: string) => void;
  onPeerVideoFrame: (peerId: string, frame: VideoFrame) => void;
  onPeerAudioData: (peerId: string, audio: AudioData) => void;
  onPeerCatalog: (peerId: string, catalog: FullCatalog) => void;
  /** Fires when a peer's mediatimeline track lands a new keyframe entry. */
  onPeerMediaTimeline?: (peerId: string, point: MediaTimelinePoint) => void;
  onError: (err: Error) => void;
  /**
   * The relay withdrew our namespace and ended our publishing, e.g. because the
   * request token that authorized it expired (`expired`: the request stream was
   * reset with EXPIRED_AUTH_TOKEN). Studio has stopped its tracks and camera.
   */
  onPublishingEnded?: (info: { expired: boolean; reason: string }) => void;
  signal?: AbortSignal;
}

interface PeerState {
  namespace: string[];
  tracksSubId?: number;
  /** Pull mode: per-track SUBSCRIBEs for video/audio (MediaSession). */
  mediaSubIds?: number[];
  /** Pull mode: per-track SUBSCRIBEs for timeline/mediatimeline (raw session). */
  dataSubIds?: number[];
  /** Pull mode: this peer's catalog subscriber. */
  catalog?: MSFSession;
}

/**
 * Draft-18 peer discovery + track routing:
 *   1. `mediaSession.subscribeNamespace(studio/<room>, MEDIA_CONFIG)` — one
 *      long-lived SUBSCRIBE_NAMESPACE that both surfaces peer NAMESPACE events
 *      and registers a media config so `MediaSession.handleIncomingPublish`
 *      auto-builds a decode pipeline for each PUBLISHed video/audio track.
 *   2. On NAMESPACE announce for a peer, send SUBSCRIBE_TRACKS(peerNs) so the
 *      relay fans PUBLISHes for that peer's tracks back to us.
 *   3. When a PUBLISH lands, `session.on('incoming-publish')` fires with a new
 *      subscriptionId whose object-callback is not yet attached. For non-media
 *      tracks we bind the callback via `setSubscriptionCallback` (timeline) or
 *      `MSFSession.followCatalog` (catalog); video/audio are handled by
 *      MediaSession.
 *      Any pre-callback objects are flushed automatically (pendingObjects).
 */
export async function openStudioBroadcast(opts: OpenStudioOptions): Promise<StudioBroadcast> {
  // Studio is both a publisher (local media + timeline) and a subscriber
  // (peer namespaces). Request a combined-op token so the auth adapter can
  // mint a single JWT covering both. Ignored when no adapter is selected.
  const connected = await connectMoqtSession({
    transport: opts.transport,
    signal: opts.signal,
    authToken: opts.authToken,
    auth: {
      operations: opts.publishMedia ? ['publish', 'subscribe'] : ['subscribe'],
    },
  });
  const session = connected.session;

  const roomPrefix = opts.roomNamespace ?? ['studio', opts.roomId];
  const selfNamespace = [...roomPrefix, opts.selfId];
  const selfNamespaceStr = selfNamespace.join('/');

  session.on('session-terminated', (evt) =>
    opts.onError(new Error(`Session terminated: ${evt.reason ?? evt.code}`)),
  );

  const mediaSession = new MediaSession({ session });
  mediaSession.setOwnNamespacePrefix(selfNamespaceStr);
  // Republish the catalog every 2s so late joiners pick it up. Draft-18
  // subscriptions deliver from the current object forward and the relay does
  // not replay history — without this heartbeat, a peer subscribing after our
  // one-shot publishCatalog() never receives the catalog and their tile is
  // filtered out by App.tsx's peerHasVideo gate.
  const msfSession = new MSFSession(session, selfNamespace, {
    catalogPublishOptions: { republishIntervalMs: 2000 },
  });

  const peers = new Map<string, PeerState>();
  const subIdToPeer = new Map<number, string>();

  mediaSession.on('video-frame', ({ subscriptionId, frame }) => {
    const peerId = subIdToPeer.get(subscriptionId);
    if (!peerId) { frame.close(); return; }
    opts.onPeerVideoFrame(peerId, frame);
  });

  mediaSession.on('audio-data', ({ subscriptionId, audioData }) => {
    const peerId = subIdToPeer.get(subscriptionId);
    if (!peerId) { audioData.close(); return; }
    opts.onPeerAudioData(peerId, audioData);
  });

  const peerIdFromNs = (ns: string[]): string | undefined => {
    if (ns.length < roomPrefix.length + 1) return undefined;
    for (let i = 0; i < roomPrefix.length; i++) {
      if (ns[i] !== roomPrefix[i]) return undefined;
    }
    const pid = ns[roomPrefix.length]!;
    if (pid === opts.selfId) return undefined;
    return pid;
  };

  const mediaTimelineHandler = (peerId: string) => (data: Uint8Array) => {
    try {
      const entry = JSON.parse(decoder.decode(data)) as MediaTimelineEntry;
      const point = decodeMediaTimelineEntry(entry);
      opts.onPeerMediaTimeline?.(peerId, point);
    } catch (err) {
      opts.onError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const eventTimelineHandler = (peerId: string) => (data: Uint8Array) => {
    try {
      const parsed = JSON.parse(decoder.decode(data)) as unknown;
      const timelineEvt = parseTimelineEvent(parsed);
      if (timelineEvt) opts.onEvent(peerId, timelineEvt);
    } catch (err) {
      opts.onError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  session.on('incoming-publish', (evt: IncomingPublishEvent) => {
    if (evt.namespace.join('/') === selfNamespaceStr) return;
    const peerId = peerIdFromNs(evt.namespace);
    if (!peerId) return;
    subIdToPeer.set(evt.subscriptionId, peerId);

    const trackName = evt.trackName;
    const lower = trackName.toLowerCase();

    if (trackName === CATALOG_TRACK_NAME) {
      const onCatalogError = (err: Error) =>
        opts.onError(new Error(`Failed to read catalog from ${peerId}: ${err.message}`));
      // Also fills the current group, so a late joiner gets the catalog now
      // instead of at the publisher's next republish.
      msfSession
        .followCatalog(evt.subscriptionId, (cat) => opts.onPeerCatalog(peerId, cat), onCatalogError)
        .catch(onCatalogError);
      return;
    }

    if (lower === MEDIA_TIMELINE_TRACK) {
      session.setSubscriptionCallback(evt.subscriptionId, mediaTimelineHandler(peerId));
      return;
    }

    if (lower === EVENT_TRACK || lower.includes('timeline')) {
      session.setSubscriptionCallback(evt.subscriptionId, eventTimelineHandler(peerId));
      return;
    }
    // video/audio: MediaSession.handleIncomingPublish attaches the pipeline
    // callback for us; nothing to do here.
  });

  // Cloudflare's draft-18 relay accepts SUBSCRIBE_TRACKS but never sends the
  // PUBLISHes for the peer's tracks, so there we SUBSCRIBE to each track by
  // name once the peer's namespace is announced (peers publish every track
  // before announcing, so they exist by then).
  const isCloudflare = opts.transport.auth?.providerId === cloudflareAdapter.id;
  const pullPeerTracks = isCloudflare;

  const subscribePeerTracks = async (peerId: string, ns: string[]): Promise<void> => {
    const onErr = (what: string) => (err: unknown) =>
      opts.onError(new Error(`Subscribe ${what} from ${peerId}: ${err instanceof Error ? err.message : String(err)}`));
    // Records a subscription on the peer, or releases it if the peer already left.
    const keep = (kind: 'mediaSubIds' | 'dataSubIds', subId: number) => {
      const state = peers.get(peerId);
      if (state) (state[kind] ??= []).push(subId);
      else if (kind === 'mediaSubIds') void mediaSession.unsubscribe(subId).catch(() => {});
      else void session.unsubscribe(subId).catch(() => {});
    };

    const state = peers.get(peerId);
    if (!state) return;
    const catalog = new MSFSession(session, ns);
    state.catalog = catalog;
    void catalog
      .subscribeCatalog((cat) => opts.onPeerCatalog(peerId, cat), onErr('catalog'))
      .catch(onErr('catalog'));

    const media: Array<[string, 'video' | 'audio']> = [[VIDEO_TRACK, 'video'], [AUDIO_TRACK, 'audio']];
    for (const [track, kind] of media) {
      void mediaSession.subscribe(ns, track, MEDIA_CONFIG, kind)
        .then((subId) => { subIdToPeer.set(subId, peerId); keep('mediaSubIds', subId); })
        .catch(onErr(track));
    }

    const data: Array<[string, (data: Uint8Array) => void]> = [
      [EVENT_TRACK, eventTimelineHandler(peerId)],
      [MEDIA_TIMELINE_TRACK, mediaTimelineHandler(peerId)],
    ];
    for (const [track, onObject] of data) {
      void session.subscribe(ns, track, { filterType: 'latest' }, onObject)
        .then((subId) => keep('dataSubIds', subId))
        .catch(onErr(track));
    }
  };

  const releasePeer = async (state: PeerState): Promise<void> => {
    const tasks: Array<Promise<unknown>> = [];
    if (state.tracksSubId !== undefined) tasks.push(mediaSession.unsubscribeNamespace(state.tracksSubId));
    for (const id of state.mediaSubIds ?? []) {
      subIdToPeer.delete(id);
      tasks.push(mediaSession.unsubscribe(id));
    }
    for (const id of state.dataSubIds ?? []) tasks.push(session.unsubscribe(id));
    if (state.catalog) tasks.push(state.catalog.unsubscribeCatalog());
    await Promise.allSettled(tasks);
  };

  session.on('namespace-announced', (evt) => {
    const ns = evt.namespace;
    if (ns.length !== roomPrefix.length + 1) return;
    const peerId = peerIdFromNs(ns);
    if (!peerId) return;
    if (peers.has(peerId)) return;
    peers.set(peerId, { namespace: ns });
    opts.onPeerJoined(peerId);
    if (pullPeerTracks) {
      void subscribePeerTracks(peerId, ns);
      return;
    }
    // SUBSCRIBE_TRACKS(peerNs) — asks the relay to send us a PUBLISH for every
    // track this peer has under their namespace. Goes through MediaSession so
    // the peer's video/audio PUBLISHes (matched to this, the longer prefix)
    // get a decode pipeline.
    void mediaSession.subscribeTracks(ns, MEDIA_CONFIG)
      .then((subId) => {
        const state = peers.get(peerId);
        if (state) state.tracksSubId = subId;
      })
      .catch((err) => opts.onError(err instanceof Error ? err : new Error(String(err))));
  });

  session.on('namespace-done', (evt) => {
    const ns = evt.namespace;
    if (ns.length !== roomPrefix.length + 1) return;
    const peerId = ns[ns.length - 1]!;
    const state = peers.get(peerId);
    if (!state) return;
    peers.delete(peerId);
    void releasePeer(state);
    opts.onPeerLeft(peerId);
  });

  // Draft-18 sends SUBSCRIBE_NAMESPACE without waiting for the relay's answer.
  // That answer says whether the token lets us watch the room, which decides
  // what a refused PUBLISH below means, so we only wait for it then. Peers'
  // SUBSCRIBE_TRACKS follow their announcements, so the first answer is ours.
  const roomAnswer = new Promise<boolean>((resolve) => {
    const offs = [
      session.on('request-ok', (evt) => { if (evt.requestKind === 'subscribe-namespace') settle(true); }),
      session.on('namespace-error', (evt) => { if (evt.kind === 'subscribe-namespace') settle(false); }),
    ];
    const timer = setTimeout(() => settle(false), 5000);
    function settle(ok: boolean) {
      clearTimeout(timer);
      for (const off of offs) off();
      resolve(ok);
    }
  });
  // MediaSession-aware subscribe so incoming PUBLISHes auto-attach a decode
  // pipeline (see MediaSession.handleIncomingPublish).
  const roomSent = await mediaSession.subscribeNamespace(roomPrefix, MEDIA_CONFIG)
    .then(() => true, () => false);

  // Publish all our tracks BEFORE announcing our namespace. Otherwise a peer
  // that sees our announce can race ahead and subscribe to a track we haven't
  // registered yet, and the relay rejects our subsequent PUBLISH with
  // DUPLICATE_SUBSCRIPTION (draft-18 error code 0x19).
  // A token that may watch but not publish (role "subscriber") gets this
  // first PUBLISH refused. Stay in the room to watch rather than fail the join,
  // and publish nothing else: no media, catalog or namespace announce.
  let watchOnly: RequestRejectedError | undefined;
  const publishEventTrack = (authToken?: RequestAuthToken) => session.publish(selfNamespace, EVENT_TRACK, {
    deliveryMode: 'stream',
    deliveryTimeout: 0,
    skipForwardWait: true,
    priority: opts.transport.publisher.publisherPriority,
    authToken,
  });
  let trackAlias = await publishEventTrack().catch(async (err: unknown) => {
    if (!isScopeRefusal(err) || !(roomSent && await roomAnswer)) throw err;
    watchOnly = err;
    return undefined;
  });

  let localStream: MediaStream | undefined;
  let videoTrackAlias: bigint | undefined;
  let audioTrackAlias: bigint | undefined;
  let mediaTimelineAlias: bigint | undefined;
  let publishStartMs = 0;
  let mediaTimelineSeq = 0;

  // Emit a mediatimeline entry each time the video track lands a keyframe
  // (draft-18 marks keyframes as objectId === 0 in a fresh group). PTS is a
  // monotonic offset from `publishStartMs`; wallclock is Date.now().
  mediaSession.on('publish-stats', (stats) => {
    if (stats.type !== 'video' || stats.objectId !== 0) return;
    if (videoTrackAlias === undefined || stats.trackAlias !== videoTrackAlias.toString()) return;
    if (mediaTimelineAlias === undefined) return;
    const mediaPTS = performance.now() - publishStartMs;
    const point: MediaTimelinePoint = {
      mediaPTS,
      groupId: stats.groupId,
      objectId: 0,
      wallclockTime: Date.now(),
    };
    const entry = encodeMediaTimelineEntry(point);
    const seq = mediaTimelineSeq++;
    void session.sendObject(
      mediaTimelineAlias,
      encoder.encode(JSON.stringify(entry)),
      { groupId: seq, objectId: 0 },
    ).catch((err) => opts.onError(err instanceof Error ? err : new Error(String(err))));
  });

  // Everything published after the event track: camera and microphone, the
  // media timeline, the catalog, then the namespace announce. `authToken` rides
  // on each of those requests (the upgrade); at join there is none. At join a
  // media failure is reported and a catalog failure ignored; `strict` (the
  // upgrade) throws either, since the relay refusing them means no upgrade.
  const publishRest = async (authToken: RequestAuthToken | undefined, strict: boolean) => {
    publishStartMs = performance.now();
    if (opts.publishMedia) {
      try {
        localStream = await navigator.mediaDevices.getUserMedia({
          video: { width: 1280, height: 720 },
          audio: true,
        });
        // Cloudflare's draft-18 relay rejects a PUBLISH carrying
        // SUBGROUP_DELIVERY_TIMEOUT / DYNAMIC_GROUPS with REQUEST_ERROR 3
        // ("track extensions not supported"); send publisher priority only.
        const publishConfig: MediaConfig = isCloudflare
          ? { ...MEDIA_CONFIG, deliveryTimeout: 0, dynamicGroups: false }
          : MEDIA_CONFIG;
        videoTrackAlias = await mediaSession.publish(selfNamespace, VIDEO_TRACK, localStream, {
          ...publishConfig,
          audioEnabled: false,
          authToken,
        });
        audioTrackAlias = await mediaSession.publish(selfNamespace, AUDIO_TRACK, localStream, {
          ...publishConfig,
          videoEnabled: false,
          authToken,
        });
        mediaTimelineAlias = await session.publish(selfNamespace, MEDIA_TIMELINE_TRACK, {
          deliveryMode: 'stream',
          deliveryTimeout: 0,
          skipForwardWait: true,
          priority: opts.transport.publisher.publisherPriority,
          authToken,
        });
      } catch (err) {
        if (strict) throw err;
        opts.onError(err instanceof Error ? err : new Error(String(err)));
      }
    }

    try {
      await msfSession.startCatalogPublishing({ authToken });
      const builder = createCatalog().generatedAt();
      if (opts.publishMedia && localStream) {
        builder.addVideoTrack({
          name: VIDEO_TRACK,
          codec: 'avc1.42E01E',
          width: 1280,
          height: 720,
          framerate: 30,
          bitrate: MEDIA_CONFIG.videoBitrate,
          isLive: true,
        });
        builder.addAudioTrack({
          name: AUDIO_TRACK,
          codec: 'opus',
          samplerate: 48000,
          channelConfig: 'stereo',
          bitrate: MEDIA_CONFIG.audioBitrate,
          isLive: true,
        });
      }
      const catalog = builder.build() as FullCatalog;
      (catalog as unknown as { tracks: unknown[] }).tracks.push({
        name: EVENT_TRACK,
        packaging: 'eventtimeline',
        isLive: true,
        eventType: 'studio-timeline',
      });
      if (opts.publishMedia && localStream) {
        (catalog as unknown as { tracks: unknown[] }).tracks.push({
          name: MEDIA_TIMELINE_TRACK,
          packaging: 'mediatimeline',
          isLive: true,
          depends: [VIDEO_TRACK],
        });
      }
      await msfSession.publishCatalog(catalog);
    } catch (err) {
      if (strict) throw err;
    }
    await session.announceNamespace(selfNamespace, { deliveryMode: 'stream', authToken });
  };

  if (trackAlias !== undefined) {
    await publishRest(undefined, false);
  }

  // Undo publishRest and the event track, back to watching: what the relay has
  // already ended, it ignores.
  const stopPublishing = async () => {
    const tracks = [videoTrackAlias, audioTrackAlias];
    const own = [trackAlias, mediaTimelineAlias];
    trackAlias = videoTrackAlias = audioTrackAlias = mediaTimelineAlias = undefined;
    for (const alias of tracks) if (alias !== undefined) await mediaSession.unpublish(alias).catch(() => {});
    for (const alias of own) if (alias !== undefined) await session.unpublish(alias).catch(() => {});
    await msfSession.stopCatalogPublishing().catch(() => {});
    for (const track of localStream?.getTracks() ?? []) track.stop();
    localStream = undefined;
  };

  // The relay withdrawing our namespace ends our publishing; with moqt-reval it
  // does so when the token that authorized it expires.
  session.on('namespace-error', (evt) => {
    if (evt.kind !== 'publish-namespace' || evt.namespace.join('/') !== selfNamespaceStr) return;
    if (trackAlias === undefined) return;
    const expired = evt.resetCode === StreamResetErrorCodeDraft18.EXPIRED_AUTH_TOKEN;
    void stopPublishing().then(() => opts.onPublishingEnded?.({ expired, reason: evt.reasonPhrase }));
  });

  let seq = 0;
  return {
    namespace: selfNamespace,
    connected,
    watchOnly,
    upgrade: async (authToken) => {
      if (trackAlias !== undefined) throw new Error('Already publishing');
      try {
        trackAlias = await publishEventTrack(authToken);
        await publishRest(authToken, true);
      } catch (err) {
        await stopPublishing();
        throw err;
      }
    },
    emitEvent: async (evt) => {
      if (trackAlias === undefined) {
        opts.onEvent(opts.selfId, evt);
        return;
      }
      const groupId = seq;
      const objectId = 0;
      seq += 1;
      const entry = encodeEventTimelineEntry({
        wallclockTime: evt.t,
        data: { kind: evt.kind, label: evt.label },
      });
      await session.sendObject(trackAlias, encoder.encode(JSON.stringify(entry)), { groupId, objectId });
      opts.onEvent(opts.selfId, evt);
    },
    getLocalStream: () => localStream,
    setLocalMuted: (muted) => {
      if (trackAlias === undefined) return;
      localStream?.getAudioTracks().forEach((t) => { t.enabled = !muted; });
      // Signal the state change to peers with a catalog delta flipping the
      // audio track's `isLive` flag (MSF §7 update). Peers ignore the flag
      // for rendering but the debug panel surfaces the transition.
      const delta = createDelta()
        .update(AUDIO_TRACK, { isLive: !muted })
        .build();
      void msfSession.publishCatalogDelta(delta).catch((err) =>
        opts.onError(err instanceof Error ? err : new Error(String(err))),
      );
    },
    setLocalVideoOff: (off) => {
      if (trackAlias === undefined) return;
      localStream?.getVideoTracks().forEach((t) => { t.enabled = !off; });
      const delta = createDelta()
        .update(VIDEO_TRACK, { isLive: !off })
        .build();
      void msfSession.publishCatalogDelta(delta).catch((err) =>
        opts.onError(err instanceof Error ? err : new Error(String(err))),
      );
    },
    startPeerDvr: (peerId, dvrOpts) => {
      const peerState = peers.get(peerId);
      if (!peerState) return null;
      const catalog = dvrOpts.catalog;
      const video = catalog.tracks.find((t) => (t as { name?: string }).name === VIDEO_TRACK)
        ?? catalog.tracks.find((t) => (t as { packaging?: string }).packaging === 'loc');
      if (!video) return null;
      const initRef = (video as { initRef?: string }).initRef;
      const initList = (catalog as unknown as { initDataList?: Array<{ id: string; data?: string }> }).initDataList;
      const description = initList?.find((e) => e.id === initRef)?.data;
      const descBytes = description
        ? Uint8Array.from(atob(description), (c) => c.charCodeAt(0))
        : undefined;
      const playback = opts.transport.playback;
      const cfg: SubscribePipelineConfig = {
        mediaType: 'video',
        video: {
          codec: (video as { codec?: string }).codec ?? 'avc1.42E01E',
          codedWidth: (video as { width?: number }).width ?? 1280,
          codedHeight: (video as { height?: number }).height ?? 720,
          description: descBytes,
        },
        // Peer DVR uses VOD playback semantics — sequential release, no
        // catch-up, no skip. Reuses the transport dialog's playback block.
        policyType: 'vod',
        isLive: false,
        jitterBufferDelay: playback.jitterBufferDelay,
        maxLatency: playback.maxLatency,
        estimatedGopDuration: playback.estimatedGopDuration,
        useLatencyDeadline: playback.useLatencyDeadline,
        skipToLatestGroup: playback.skipToLatestGroup,
        skipGraceFrames: playback.skipGraceFrames,
        enableCatchUp: playback.enableCatchUp,
        catchUpThreshold: playback.catchUpThreshold,
        catalogFramerate: (video as { framerate?: number }).framerate,
      };
      const pipeline = new SubscribePipeline(cfg);
      let frameSink: ((frame: VideoFrame) => void) | null = dvrOpts.onDvrFrame;
      pipeline.on('video-frame', (frame) => {
        const f = frame as VideoFrame;
        if (frameSink) frameSink(f);
        else f.close();
      });
      void pipeline.start();
      const ns = peerState.namespace;
      return {
        driver: {
          fetch: async ({ startGroup, endGroup, onObject, fetchOptions }) => {
            return session.fetch(
              ns,
              VIDEO_TRACK,
              { startGroup, startObject: 0, endGroup, endObject: 0 },
              {
                priority: opts.transport.subscriber.subscriberPriority,
                ...fetchOptions,
              },
              (data, groupId, objectId) => onObject(groupId, objectId, data),
            );
          },
          cancel: (rid) => session.cancelFetch(rid),
        },
        pushObject: (data, groupId, objectId, ptsUs) => {
          pipeline.push(data, groupId, objectId, ptsUs);
        },
        setFrameSink: (sink) => { frameSink = sink; },
        stop: async () => {
          try { await pipeline.stop(); } catch { /* noop */ }
        },
      };
    },
    close: async () => {
      for (const state of peers.values()) await releasePeer(state);
      peers.clear();
      subIdToPeer.clear();
      try { await msfSession.stopCatalogPublishing(); } catch { /* noop */ }
      try { await mediaSession.close(); } catch { /* noop */ }
      for (const track of localStream?.getTracks() ?? []) track.stop();
      try { await session.close(); } catch { /* noop */ }
    },
  };
}
