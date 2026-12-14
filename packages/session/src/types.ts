// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Generic MOQT Session Types
 *
 * Type definitions for the generic MOQT session layer.
 * These types define the protocol-level abstractions without
 * any media-specific dependencies.
 */

import type { GroupOrder, FetchTypeDraft18, RangeFilterDraft22 } from '@moq-web/core';
import type { RequestRedirect } from './request-rejected-error.js';

/**
 * Session state
 */
export type SessionState = 'none' | 'setup' | 'ready' | 'closing' | 'error';

/**
 * Session event types
 */
export type SessionEventType =
  | 'state-change'
  | 'object'
  | 'error'
  | 'publish-stats'
  | 'subscribe-stats'
  | 'subscribe-ok'
  | 'subscribe-error'
  | 'namespace-error'
  | 'request-ok'
  | 'incoming-subscribe'
  | 'incoming-subscribe-tracks'
  | 'namespace-acknowledged'
  | 'namespace-announced'
  | 'namespace-done'
  | 'incoming-publish'
  | 'forward-paused'
  | 'forward-resumed'
  | 'namespace-forward-paused'
  | 'namespace-forward-resumed'
  | 'goaway'
  | 'session-terminated'
  | 'session-migrating'
  | 'session-migrated'
  | 'publish-done'
  | 'publish-blocked'
  | 'subscription-cancelled'
  | 'delivery-timeout'
  | 'stream-reset'
  | 'new-group-request'
  | 'fetch-object'
  | 'fetch-complete'
  | 'fetch-stream-complete'
  | 'fill-stream-ended'
  | 'fetch-gap'
  | 'fetch-error'
  | 'incoming-fetch'
  | 'message-sent'
  | 'message-received'
  | 'forward-state-change'
  | 'publish-skipped'
  | 'publish-state-notify';

/**
 * Fired when the underlying transport closes and carries a draft-18 §15.10.1
 * Session Termination Code from the peer. `remote` is true when the peer
 * initiated the close; local closes via `session.close({ code })` will not
 * re-emit this event.
 */
export interface SessionTerminatedEvent {
  /** Draft-18 SessionErrorCode value the peer supplied (0 = NO_ERROR). */
  code: number;
  /** Human-readable reason phrase from the peer (may be empty). */
  reason: string;
  /** True when the peer initiated the close. */
  remote: boolean;
}

/**
 * Fired when the session begins/completes a §3.6 migration triggered by
 * GOAWAY carrying `newSessionUri`. `session-migrating` fires immediately
 * before the current transport is torn down; `session-migrated` fires after
 * the new transport has re-run SETUP and reached the `ready` state.
 */
export interface SessionMigrationEvent {
  /** URI the client is migrating to (from GOAWAY.newSessionUri). */
  newSessionUri: string;
  /** URI the session was previously connected to (undefined on first connect). */
  oldSessionUri?: string;
}

/**
 * Per-request authorization token for SUBSCRIBE/PUBLISH/FETCH.
 * Used when per-action tokens are needed beyond the session-level token.
 */
export interface RequestAuthToken {
  /** Raw token bytes (COSE_Sign1 CBOR) */
  tokenBytes: Uint8Array;
  /** Token type identifier (default: 0x63346d = C4M) */
  tokenType?: number;
}

/**
 * Options for subscribing to a track
 */
export interface SubscribeOptions {
  /** Subscriber priority (0-255, default 128) */
  priority?: number;
  /** Group ordering preference */
  groupOrder?: GroupOrder;
  /**
   * SUBSCRIPTION_FILTER variant (§10.2.9 on draft-18, per-message field on draft-16).
   *
   * - `'latest'`         — live edge; maps to `NEXT_GROUP_START` on draft-18, `LATEST_GROUP` on draft-16 (default).
   * - `'absolute'`       — legacy alias for `'absolute-start'`.
   * - `'next-group'`     — draft-18 `NEXT_GROUP_START` (0x01), explicit.
   * - `'largest-object'` — draft-18 `LARGEST_OBJECT` (0x02); resume from the largest object seen.
   * - `'absolute-start'` — `ABSOLUTE_START` (0x03); requires `startGroup`+`startObject`.
   * - `'absolute-range'` — draft-18 `ABSOLUTE_RANGE` (0x04); requires `startGroup`+`startObject` and `endGroup` (delta from start).
   */
  filterType?: 'latest' | 'absolute' | 'next-group' | 'largest-object' | 'absolute-start' | 'absolute-range';
  /** Start group ID for absolute-start / absolute-range (default: 0). */
  startGroup?: number;
  /** Start object ID for absolute-start / absolute-range (default: 0). */
  startObject?: number;
  /** End group ID for absolute-range. Delta from startGroup: `endGroup - startGroup`. */
  endGroup?: number;
  /** Per-request authorization token */
  authToken?: RequestAuthToken;
  /**
   * Draft-18/22 subscriber-side timeouts (ms) a SUBSCRIBE may carry.
   *
   * - subgroupDeliveryTimeout — max time to fully deliver a subgroup
   * - objectDeliveryTimeout   — max time to deliver a single object
   * - rendezvousTimeout       — max time to wait before a new-subscriber cutover
   *
   * A value of 0 or `undefined` omits the parameter. Draft-16 ignores these.
   * The wait for a fill is `fill.fillTimeout`; SUBSCRIBE has no FILL_TIMEOUT.
   */
  subgroupDeliveryTimeout?: number;
  objectDeliveryTimeout?: number;
  rendezvousTimeout?: number;
  /**
   * Fill the subscription with past objects (draft-22 §3.4). Draft-22 sends
   * FILL_PARAMETERS in SUBSCRIBE; draft-18 follows SUBSCRIBE with a Joining
   * FETCH (§10.12.2). Ignored on draft-14/16, which have no fill.
   */
  fill?: FillOptions;
  /**
   * Draft-22 Range Filters (§3.3.2): only Objects matching them are sent.
   * Needs a peer MAX_FILTER_RANGES large enough for every Range (§9.1.6);
   * `subscribe()` throws before sending otherwise, and on any other draft.
   * TRACK_PROPERTY_FILTER is for SUBSCRIBE_TRACKS and is refused.
   */
  rangeFilters?: RangeFilterDraft22[];
}

/**
 * What to fill an existing subscription with (draft-22 §3.4, §9.20.15).
 *
 * Fill objects arrive in the subscription's object callback, the same one
 * live objects use. The library does not dedupe them: when the fill range
 * overlaps the live range an object can arrive twice (§3.4).
 *
 * Draft-22 sends only the fields set here; the rest follow the subscription.
 * Draft-18 sends a Joining FETCH (§10.12.2): it needs `lastGroups` or
 * `startGroup`, and rejects `startObject`, `endGroup`.
 */
export interface FillOptions {
  /**
   * Last N groups up to Largest Object; 1 is the current group.
   * Mutually exclusive with `startGroup`.
   */
  lastGroups?: number;
  /** Absolute start group */
  startGroup?: number;
  /** Absolute start object within `startGroup` (default 0) */
  startObject?: number;
  /** Absolute end group, inclusive; requires `startGroup` */
  endGroup?: number;
  /** FILL_TIMEOUT in ms (§9.20.5). 0 asks for only what is available now; draft-18 omits 0. */
  fillTimeout?: number;
  /** Subscriber priority of the fill stream (0-255) */
  priority?: number;
  /** Group order of the fill stream */
  groupOrder?: GroupOrder;
  /** Draft-22 Range Filters of the fill stream (§3.3.2); see [[SubscribeOptions.rangeFilters]] */
  rangeFilters?: RangeFilterDraft22[];
}

/**
 * Options for publishing to a track
 */
export interface PublishOptions {
  /** Publisher priority (0-255, default 128) */
  priority?: number;
  /** Group ordering */
  groupOrder?: GroupOrder;
  /** Delivery timeout in milliseconds */
  deliveryTimeout?: number;
  /** Max cache duration in ms — relay evicts objects after this time (default: no limit) */
  maxCacheDuration?: number;
  /** Delivery mode: 'stream' for reliable, 'datagram' for low-latency */
  deliveryMode?: 'stream' | 'datagram';
  /** Audio delivery mode when main mode is 'stream' (default: 'datagram' for low latency) */
  audioDeliveryMode?: 'datagram' | 'stream';
  /** Skip waiting for forward=1 (for fire-and-forget feedback tracks) */
  skipForwardWait?: boolean;
  /** Per-request authorization token */
  authToken?: RequestAuthToken;
  /**
   * Draft-18 §10.2.10 EXPIRES (ms) advertised on the REQUEST_OK reply we
   * emit when a subscriber lands on this track. `0` means "no expiration",
   * `undefined` omits the parameter.
   */
  expires?: number;
  /**
   * Advertise DYNAMIC_GROUPS=1 on the PUBLISH (draft-18 §12.6, draft-22 §10.5):
   * this publisher starts a new Group when a subscriber sends NEW_GROUP_REQUEST
   * (`new-group-request` event). Subscribers may only send it for such tracks.
   */
  dynamicGroups?: boolean;
  /**
   * Draft-23 §9.19.21: the Request ID of the peer's SUBSCRIBE_TRACKS this
   * PUBLISH answers (from `incoming-subscribe-tracks`). A Track that matches
   * several SUBSCRIBE_TRACKS is published once for each. Ignored before
   * draft-23.
   */
  subscribeTracksId?: bigint;
  /**
   * Serve Standalone FETCH for this live track (draft-18 §10.12.1, §10.12.3).
   * The session keeps no objects, so without it a valid FETCH is refused with
   * NOT_SUPPORTED. Called with the requested range clamped to the Largest
   * Object; returns the objects that exist in it. Draft-18 only.
   */
  fetchHandler?: PublicationFetchHandler;
}

/**
 * A Standalone FETCH for a track this session publishes, with an inclusive
 * range already clamped to the Largest Object (draft-18 §10.13).
 */
export interface PublicationFetchRequest {
  /** 62-bit varint Request ID of the FETCH */
  requestId: bigint;
  namespace: string[];
  trackName: string;
  /** First Location requested */
  start: { group: number; object: number };
  /** Last Location to return; `object` undefined means the whole group */
  end: { group: number; object?: number };
}

/** An object returned by a {@link PublicationFetchHandler} */
export interface FetchedObject {
  groupId: number;
  objectId: number;
  data: Uint8Array;
}

/**
 * Returns the objects of a FETCH range that exist. Objects outside the range
 * are dropped and the rest are sent in ascending Location order; gaps mean
 * the objects do not exist (draft-18 §10.12.3).
 */
export type PublicationFetchHandler = (request: PublicationFetchRequest) => FetchedObject[] | Promise<FetchedObject[]>;

/**
 * Metadata for sending objects
 */
export interface ObjectMetadata {
  /** Group ID */
  groupId: number;
  /** Object ID within the group */
  objectId: number;
  /** Signals the start of a new group (closes previous group's stream, opens new one) */
  newGroup?: boolean;
  /** Whether this object is a keyframe */
  isKeyframe?: boolean;
  /** Object type hint (for logging) */
  type?: string;
  /** Max cache duration in milliseconds - tells relay how long to cache this object */
  maxCacheDuration?: number;
  /**
   * Object Properties to send on a stream (draft-22 §11.1): a number for an
   * even type, the bytes for an odd one. MAX_CACHE_DURATION comes from
   * `maxCacheDuration`.
   */
  properties?: ReadonlyMap<number, number | Uint8Array>;
}

/**
 * Received object event data
 */
export interface ReceivedObjectEvent {
  /** Subscription ID */
  subscriptionId: number;
  /** Track alias — 62-bit varint */
  trackAlias: bigint;
  /** Object payload */
  data: Uint8Array;
  /**
   * Group ID (62-bit varint on the wire).
   *
   * NOTE: kept as `number` throughout the object plane because the
   * delta-encoded stream/fetch codecs, media pipeline, and JSON logging paths
   * perform arithmetic in `number`. The codec asserts the wire value fits in
   * `number` via `readVarIntNumber()`.
   */
  groupId: number;
  /** Object ID (see note on `groupId` for `number` rationale). */
  objectId: number;
  /** Timestamp (microseconds) */
  timestamp: number;
}

/**
 * Active subscription info
 */
export interface SubscriptionInfo {
  subscriptionId: number;
  /** 62-bit varint request ID */
  requestId: bigint;
  namespace: string[];
  trackName: string;
  trackAlias?: bigint;
  paused: boolean;
}

/**
 * Result of a draft-18 §10.14 TRACK_STATUS query.
 *
 * `latestGroup` / `latestObject` come from the peer's LARGEST_OBJECT parameter
 * (§10.2.9). Both are `undefined` when the peer has not produced any objects
 * yet (or has chosen to omit the parameter). `expiresMs` is the optional
 * EXPIRES parameter (§10.2.10).
 */
export interface TrackStatusResult {
  /** 62-bit varint request ID */
  requestId: bigint;
  expiresMs?: number;
  latestGroup?: bigint;
  latestObject?: bigint;
  /** The Track Properties of the TRACK_STATUS_OK (draft-22 §9.13) */
  trackProperties?: TrackProperties;
}

/**
 * Active publication info
 */
export interface PublicationInfo {
  trackAlias: bigint;
  namespace: string[];
  trackName: string;
  priority: number;
  deliveryMode: 'stream' | 'datagram';
  /** Audio delivery mode when main delivery mode is 'stream' */
  audioDeliveryMode?: 'datagram' | 'stream';
}

/**
 * Publish stats event data
 */
export interface PublishStatsEvent {
  trackAlias: string;
  type?: string;
  groupId: number;
  objectId: number;
  bytes: number;
}

/**
 * Subscribe stats event data
 */
export interface SubscribeStatsEvent {
  subscriptionId: number;
  groupId: number;
  objectId: number;
  bytes: number;
}

/**
 * Track properties advertised by a publisher in SUBSCRIBE_OK / PUBLISH /
 * FETCH_OK (draft-18 §12). Keys omitted from the map were not sent.
 */
export interface TrackProperties {
  /** §12.1 — per-subgroup delivery timeout (ms) */
  subgroupDeliveryTimeoutMs?: number;
  /** §12.2 — per-object delivery timeout (ms) */
  objectDeliveryTimeoutMs?: number;
  /** §12.3 — how long a relay may cache an object (ms) */
  maxCacheDurationMs?: number;
  /** §12.4 — default publisher priority when object omits its own */
  defaultPublisherPriority?: number;
  /** §12.5 — default publisher group order */
  defaultPublisherGroupOrder?: GroupOrder;
  /** §12.6 — dynamic-groups flag (false = static, true = dynamic) */
  dynamicGroups?: boolean;
}

/**
 * Subscribe OK event data - emitted when SUBSCRIBE_OK is received
 */
export interface SubscribeOkEvent {
  /** Subscription ID */
  subscriptionId: number;
  /** 62-bit varint request ID from the subscribe */
  requestId: bigint;
  /** Track alias assigned by relay */
  trackAlias: bigint;
  /** Whether content exists for this track */
  contentExists: boolean;
  /** 62-bit varint largest group ID available (if content exists) */
  largestGroupId?: bigint;
  /** 62-bit varint largest object ID in largest group (if content exists) */
  largestObjectId?: bigint;
  /** Draft-18 track properties (§12) — undefined on draft-16 sessions */
  trackProperties?: TrackProperties;
}

/**
 * Subscribe error event - emitted when SUBSCRIBE_ERROR is received.
 *
 * SUBSCRIBE_ERROR is a per-subscription failure; it is not a fatal session
 * error. Listeners handle their own subscription lifecycle; the session itself
 * only cleans up the request bookkeeping and continues serving other tracks.
 */
export interface SubscribeErrorEvent {
  /** 62-bit varint request ID from the failed SUBSCRIBE (matches subscriptionId on draft-16). */
  requestId: bigint;
  /** Local subscription ID that was cleaned up (if we still tracked it). */
  subscriptionId?: number;
  /** Wire error code from the peer. */
  errorCode: number;
  /** Human-readable reason phrase from the peer. */
  reasonPhrase: string;
  /** Track alias the peer echoed back (draft-16 only; 0n on draft-18). 62-bit varint. */
  trackAlias?: bigint;
}

/**
 * Namespace-scoped error event — emitted when the peer rejects a
 * PUBLISH_NAMESPACE (announce) or SUBSCRIBE_NAMESPACE (announce interest).
 *
 * These failures are per-request; the session itself keeps running.
 */
export interface NamespaceErrorEvent {
  /** Which namespace request failed. */
  kind: 'publish-namespace' | 'subscribe-namespace';
  /** Namespace (or prefix, for SUBSCRIBE_NAMESPACE) the peer rejected. */
  namespace: string[];
  /** Wire error code. */
  errorCode: number;
  /** Reason phrase from the peer. */
  reasonPhrase: string;
  /** Draft-16 request id (62-bit varint), when available. */
  requestId?: bigint;
  /** Minimum wait before retrying, in ms; undefined when the peer says not to retry (draft-22 §9.4.2) */
  retryAfterMs?: number;
  /** Where to retry, for a REDIRECT error (draft-22 §9.4.1) */
  redirect?: RequestRedirect;
  /**
   * Stream Reset code, when the peer ended the request by resetting its stream
   * (draft-18 and later); EXPIRED_AUTH_TOKEN means the token authorizing it expired.
   */
  resetCode?: number;
}

/**
 * Draft-18 PUBLISH_DONE event (§10.11). Fired on the subscriber side
 * when the publisher signals no more objects will arrive on a subscribed
 * track. Includes the final location and optional status/reason phrase
 * from `PublishDoneErrorCodeDraft18`.
 */
export interface PublishDoneEvent {
  /** 62-bit varint request ID the publisher was serving */
  requestId: bigint;
  /** Local subscription ID if we still know it */
  subscriptionId?: number;
  /**
   * §10.11 final Location — last group/object the publisher intends to emit.
   *
   * NOTE: Wire type is 62-bit varint. Kept as `number` throughout the object
   * plane because the delta-encoded stream/fetch codecs, media pipeline, and
   * JSON logging paths perform arithmetic in `number`. Codec asserts the wire
   * value fits in `number` via `readVarIntNumber()`.
   */
  finalGroupId: number;
  finalObjectId: number;
  /** Optional `PublishDoneErrorCodeDraft18` status */
  statusCode?: number;
  /** Optional human-readable reason */
  reasonPhrase?: string;
  /** Number of subgroup/fetch streams the publisher opened for this request */
  streamCount?: number;
}

/**
 * Draft-18 PUBLISH_BLOCKED event (§10.20). Fired when the publisher of a
 * SUBSCRIBE_TRACKS cannot PUBLISH a track for lack of streams. The
 * subscriber can SUBSCRIBE to the track instead.
 */
export interface PublishBlockedEvent {
  /** Request ID of the SUBSCRIBE_TRACKS whose response stream carried it */
  requestId: bigint;
  /** Track Namespace Suffix, relative to the SUBSCRIBE_TRACKS prefix */
  trackNamespaceSuffix: string[];
  /** Name of the track that could not be published */
  trackName: string;
}

/**
 * A subscriber cancelled a subscription we publish, by resetting or
 * STOP_SENDING its request stream (draft-22 §3.1.2). The publication is gone
 * and its open streams are reset; stop producing objects for `trackAlias`.
 */
export interface SubscriptionCancelledEvent {
  /** Request ID of the cancelled SUBSCRIBE or PUBLISH */
  requestId: bigint;
  /** Track alias that was being published */
  trackAlias: bigint;
}

/**
 * Draft-18 §8 delivery-timeout event. Fired when a publisher-side delivery
 * deadline elapses. The peer receives a
 * `DELIVERY_TIMEOUT` (§15.10.4) stream reset; consumers can use this
 * event to surface the drop in the UI or reset an application decoder.
 */
export interface DeliveryTimeoutEvent {
  /** Which side of the pipeline observed the timeout (always the publisher). */
  side: 'publisher';
  /** Which class of deadline expired. */
  reason: 'subgroup' | 'object' | 'fill' | 'rendezvous';
  /** §15.10.4 stream reset code conveyed to the peer. */
  resetCode: number;
  /** Track alias whose stream was affected. */
  trackAlias?: bigint;
  /** Group / subgroup / object that missed its deadline. */
  groupId?: number;
  subgroupId?: number;
  objectId?: number;
}

/**
 * Draft-18 §10.2.13 NEW_GROUP_REQUEST — fired on the publisher side when the
 * subscriber's REQUEST_UPDATE carries NEW_GROUP_REQUEST. The app is expected
 * to decide whether to cut a fresh group (typically by publishing a keyframe
 * with `metadata.newGroup: true`). `value` is the raw varint payload — non-zero
 * means "please cut a new group"; some peers use it as a monotonic counter.
 */
export interface NewGroupRequestEvent {
  /** 62-bit varint request ID of the subscription being updated. */
  requestId: bigint;
  /** Raw §10.2.13 parameter value (62-bit varint). Non-zero = request active. */
  value: bigint;
  /** Whether forward=1 accompanied the request (resume + new group is common). */
  forwardState: boolean;
  /** Track alias of the local publication targeted by this request, when known. */
  trackAlias?: bigint;
}

/**
 * Draft-18 §11.4.3 subgroup-stream reset event. Fired when a subgroup stream
 * is torn down abnormally — either locally (publisher aborts its writer via
 * `session.resetPublicationStream`) or remotely (peer's RESET_STREAM surfaces
 * as a WebTransportError with `streamErrorCode` on the subscriber's reader).
 * §8 delivery-timeout resets are surfaced through `delivery-timeout` instead
 * so consumers can distinguish deadline-driven from application-driven drops.
 */
export interface StreamResetEvent {
  /** Which side of the pipeline observed the reset. */
  side: 'publisher' | 'subscriber';
  /** §15.10.4 stream-reset code (StreamResetErrorCodeDraft18 numeric value). */
  code: number;
  /** Human-readable reason string, when available. */
  reason?: string;
  /** Track alias whose stream was affected. */
  trackAlias?: bigint;
  /** Subscription that owned the stream (subscriber-side only). */
  subscriptionId?: number;
  /** Group / subgroup identifiers, when known at reset time. */
  groupId?: number;
  subgroupId?: number;
}

/**
 * Draft-18 REQUEST_OK event - emitted for every accepted request that
 * responds with REQUEST_OK (PUBLISH, PUBLISH_NAMESPACE, FETCH,
 * SUBSCRIBE_NAMESPACE, TRACK_STATUS). `expires` is the optional §10.2.10
 * lifetime hint in milliseconds; 0 means "no expiration" and undefined
 * means the responder did not send the parameter.
 */
export interface RequestOkEvent {
  /** 62-bit varint request ID from the request stream */
  requestId: bigint;
  /**
   * Kind of request that was accepted, so consumers can filter without
   * having to correlate requestId ↔ request kind themselves.
   */
  requestKind: 'publish' | 'publish-namespace' | 'fetch' | 'subscribe-namespace' | 'track-status';
  /**
   * §10.2.10 EXPIRES parameter (ms). Undefined when the responder omitted
   * the parameter, 0 when the responder explicitly signals no expiration.
   */
  expiresMs?: number;
}

/**
 * Message log event - emitted when control messages are sent or received
 */
export interface MessageLogEvent {
  /** Message type name (e.g., 'SUBSCRIBE', 'PUBLISH_OK') */
  messageType: string;
  /** Timestamp when message was processed */
  timestamp: number;
  /** Message size in bytes */
  bytes: number;
  /** Summary of message content for display */
  summary: string;
  /** Additional details (optional) */
  details?: Record<string, unknown>;
}

/**
 * Options for announcing a namespace (announce flow)
 */
export interface AnnounceOptions {
  /** Publisher priority (0-255, default 128) */
  priority?: number;
  /** Group ordering */
  groupOrder?: GroupOrder;
  /** Delivery timeout in milliseconds */
  deliveryTimeout?: number;
  /** Delivery mode: 'stream' for reliable, 'datagram' for low-latency */
  deliveryMode?: 'stream' | 'datagram';
  /** Audio delivery mode when main mode is 'stream' (default: 'datagram' for low latency) */
  audioDeliveryMode?: 'datagram' | 'stream';
  /**
   * Draft-18 §10.2.10 EXPIRES (ms) — advertised on outbound REQUEST_OK /
   * SUBSCRIBE_OK when a subscriber lands on a track we announced. `0` means
   * "no expiration"; `undefined` omits the parameter entirely.
   */
  expires?: number;
  /** Per-request authorization token, sent on PUBLISH_NAMESPACE (draft-18 and later) */
  authToken?: RequestAuthToken;
}

/**
 * Announced namespace info
 */
export interface AnnouncedNamespaceInfo {
  /** Namespace tuple */
  namespace: string[];
  /** Namespace as string for display */
  namespaceStr: string;
  /** Active subscribers to this namespace (keyed by 62-bit varint request ID) */
  subscribers: Map<bigint, IncomingSubscriber>;
  /** Announce options */
  options: AnnounceOptions;
  /** Whether announce was acknowledged by relay */
  acknowledged: boolean;
  /** Request ID of the PUBLISH_NAMESPACE request stream (draft-18/22) */
  requestId?: bigint;
}

/**
 * Incoming subscriber info (for announce flow)
 */
export interface IncomingSubscriber {
  /** 62-bit varint request ID from the subscriber */
  requestId: bigint;
  /** Full track name requested */
  fullTrackName: { namespace: string[]; trackName: string };
  /** Track alias assigned by publisher */
  trackAlias: bigint;
  /** Subscriber priority */
  subscriberPriority: number;
  /** Group order preference */
  groupOrder: GroupOrder;
  /** Whether subscription is active */
  active: boolean;
}

/**
 * Event fired when a subscriber requests a track (announce flow)
 */
export interface IncomingSubscribeEvent {
  /** 62-bit varint request ID */
  requestId: bigint;
  /** Namespace */
  namespace: string[];
  /** Track name */
  trackName: string;
  /** Track alias to use for publishing */
  trackAlias: bigint;
}

/**
 * Event fired when the peer's SUBSCRIBE_TRACKS was accepted (draft-22 §3.6,
 * draft-18 §10.19). The application answers it by publishing the tracks
 * under the prefix with `publish()`, or by sending PUBLISH_SKIPPED.
 */
export interface IncomingSubscribeTracksEvent {
  /** Request ID of the SUBSCRIBE_TRACKS, to address PUBLISH_SKIPPED to */
  requestId: bigint;
  /** Tracks under this namespace prefix are wanted */
  namespacePrefix: string[];
  /** Forward State the resulting PUBLISH messages should carry */
  forwardState: boolean;
}

/**
 * Options for subscribing to a namespace
 */
/**
 * An Object's Properties as received (draft-22 §11.1): each value as its
 * wire bytes, a varint for an even type and the raw bytes for an odd one
 */
export type ObjectProperties = ReadonlyMap<number, Uint8Array>;

/** Receives each Object of a subscription; `properties` when the Object carries any */
export type SubscriptionObjectCallback = (
  data: Uint8Array,
  groupId: number,
  objectId: number,
  timestamp: number,
  properties?: ObjectProperties,
) => void;

export interface SubscribeNamespaceOptions {
  /** Subscriber priority (0-255, default 128) */
  priority?: number;
  /** Callback for received objects from tracks under this namespace */
  onObject?: SubscriptionObjectCallback;
  /**
   * Draft-18 §10.2.10 EXPIRES (ms) advertised on the REQUEST_OK we send when
   * accepting an incoming PUBLISH under this namespace. `0` = no expiration,
   * `undefined` omits the parameter.
   */
  expires?: number;
}

/**
 * Namespace subscription info
 */
export interface NamespaceSubscriptionInfo {
  /** Subscription ID */
  subscriptionId: number;
  /** 62-bit varint request ID */
  requestId: bigint;
  /** Namespace prefix */
  namespacePrefix: string[];
  /** Tracks discovered under this namespace */
  tracks: Map<string, IncomingPublishInfo>;
  /** Callback for received objects from tracks under this namespace */
  onObject?: SubscriptionObjectCallback;
  /** §10.2.10 EXPIRES (ms) to advertise on REQUEST_OK for incoming PUBLISH matches. */
  expires?: number;
}

/**
 * Incoming publish info (from PUBLISH message)
 */
export interface IncomingPublishInfo {
  /** 62-bit varint request ID from publisher */
  requestId: bigint;
  /** Full namespace */
  namespace: string[];
  /** Track name */
  trackName: string;
  /** Track alias assigned by publisher */
  trackAlias: bigint;
  /** Group order */
  groupOrder: GroupOrder;
  /** Whether we've sent PUBLISH_OK */
  acknowledged: boolean;
}

/**
 * Fired when the peer sends a NAMESPACE message on a SUBSCRIBE_NAMESPACE
 * response stream (draft-18 §7.4). The peer is announcing that `namespace`
 * matches the prefix we subscribed to; individual tracks under it still need
 * to be resolved via SUBSCRIBE (or arrive as PUBLISH bidi streams).
 */
export interface NamespaceAnnouncedEvent {
  namespaceSubscriptionId: number;
  namespace: string[];
}

/**
 * Fired when the peer sends NAMESPACE_DONE, signalling that the previously
 * announced namespace is no longer available under the subscribed prefix.
 */
export interface NamespaceDoneEvent {
  namespaceSubscriptionId: number;
  namespace: string[];
}

/**
 * Event fired when a publisher announces a track (subscribe namespace flow)
 */
export interface IncomingPublishEvent {
  /** Namespace subscription ID that matched this publish */
  namespaceSubscriptionId: number;
  /** Internal subscription ID for this track (for object routing) */
  subscriptionId: number;
  /** 62-bit varint request ID from publisher */
  requestId: bigint;
  /** Namespace */
  namespace: string[];
  /** Track name */
  trackName: string;
  /** Track alias to use for receiving objects */
  trackAlias: bigint;
  /** Group order */
  groupOrder: GroupOrder;
  /** Draft-23 §9.19.21: Request ID of the SUBSCRIBE_TRACKS this PUBLISH answers, when the publisher sent one */
  subscribeTracksId?: bigint;
}

// ============================================================================
// FETCH / DVR Types
// ============================================================================

/**
 * Options for fetching historical objects
 */
export interface FetchOptions {
  /** Subscriber priority (0-255, default 128) */
  priority?: number;
  /** Group ordering preference */
  groupOrder?: GroupOrder;
  /**
   * Draft-18 §10.12: FETCH type discriminator.
   *
   * - STANDALONE (0x1): default; fetch a range within a namespace/trackName
   * - JOINING_RELATIVE (0x2): join an existing subscription; groups relative to current
   * - JOINING_ABSOLUTE (0x3): join an existing subscription; groups absolute
   *
   * For joining fetches, `subscribeRequestId` MUST be provided and identifies
   * the target subscription. `joiningStart` is the group offset (relative) or
   * group id (absolute). namespace/trackName/range are ignored on the wire.
   */
  fetchType?: FetchTypeDraft18;
  /** Draft-18 joining fetch: target subscribe request id */
  subscribeRequestId?: bigint;
  /** Draft-18 joining fetch: group offset (relative) or group id (absolute) */
  joiningStart?: bigint;
  /**
   * Draft-18/22 FILL_TIMEOUT (ms): how long a relay may wait for objects it
   * does not have. 0 asks for only what is available now. Ignored for
   * draft-16. A FETCH carries no delivery or rendezvous timeouts.
   */
  fillTimeout?: number;
  /** Per-request authorization token (draft-18 §10.2.2). */
  authToken?: RequestAuthToken;
  /** Draft-22 Range Filters (§3.3.2); see [[SubscribeOptions.rangeFilters]] */
  rangeFilters?: RangeFilterDraft22[];
}

/**
 * Range specification for FETCH request
 *
 * NOTE: startGroup/startObject/endGroup/endObject are 62-bit varints on the
 * wire. Kept as `number` throughout the FETCH plane because the delta-encoded
 * fetch stream codec, media pipeline, and range comparisons perform arithmetic
 * in `number`. Codec sites assert wire values fit in `number` via
 * `readVarIntNumber()`.
 */
export interface FetchRange {
  /** Start group ID (62-bit varint on wire; bounded to number). */
  startGroup: number;
  /** Start object ID within start group. */
  startObject: number;
  /** End group ID. */
  endGroup: number;
  /** End object ID within end group (0 = end of group). */
  endObject: number;
}

/**
 * Active fetch info
 */
export interface FetchInfo {
  /** 62-bit varint fetch request ID */
  requestId: bigint;
  /** Namespace */
  namespace: string[];
  /** Track name */
  trackName: string;
  /** Requested range */
  range: FetchRange;
  /** Whether fetch completed */
  completed: boolean;
  /** 62-bit varint largest group ID available (from FETCH_OK) */
  largestGroupId?: bigint;
  /** 62-bit varint largest object ID in largest group (from FETCH_OK) */
  largestObjectId?: bigint;
  /** Whether end of track is known */
  endOfTrack?: boolean;
}

/**
 * Event fired when fetch receives objects
 */
export interface FetchObjectEvent {
  /** 62-bit varint fetch request ID */
  requestId: bigint;
  /** Object payload */
  data: Uint8Array;
  /** Group ID (62-bit varint on wire; bounded to number for object plane). */
  groupId: number;
  /** Object ID (see FetchRange note on bounded-number rationale). */
  objectId: number;
}

/**
 * Event fired when fetch completes successfully
 */
export interface FetchCompleteEvent {
  /** 62-bit varint fetch request ID */
  requestId: bigint;
  /** 62-bit varint largest group ID available */
  largestGroupId: bigint;
  /**
   * 62-bit varint last object ID FETCH_OK covers in `largestGroupId`, inclusive;
   * absent when it covers the whole group (draft-18 End Location object 0)
   */
  largestObjectId?: bigint;
  /**
   * Whether this is the end of the track. Always false in draft-23, whose
   * FETCH response has no End Of Track: see `FetchStreamCompleteEvent.endOfTrack`.
   */
  endOfTrack: boolean;
}

/**
 * Event fired when FETCH data stream completes (all objects received)
 * This fires after all data has been received, unlike fetch-complete which
 * fires on FETCH_OK (before data arrives).
 */
/**
 * Objects a FETCH stream says it does not carry (draft-22 §11.4.1, draft-23
 * §11.4.2). For an End of Range, every Location from after the previous
 * entry up to and including `end` is absent for `kind`'s reason; `gone`
 * (draft-23) means it once existed and no longer does. For `end-of-group`
 * (draft-23), the previous Object was the last in `end.group`.
 */
export interface FetchGapEvent {
  /** 62-bit varint fetch request ID */
  requestId: bigint;
  kind: 'non-existent' | 'unknown' | 'timed-out' | 'gone' | 'end-of-group';
  /** The last Location covered; `object` is absent for `end-of-group` */
  end: { group: bigint; object?: bigint };
}

/** A subscription's fill stream (draft-22 §3.4) ended, by FIN or reset; the subscription goes on */
export interface FillStreamEndedEvent {
  /** The subscription the fill was for */
  subscriptionId: number;
  /** Request ID of the fill */
  requestId: bigint;
  /** Last group ID received on the fill stream; absent when it carried no objects */
  lastGroupId?: number;
  /** The fill stream ended with End of Track */
  endOfTrack?: boolean;
}

export interface FetchStreamCompleteEvent {
  /** 62-bit varint fetch request ID */
  requestId: bigint;
  /**
   * Last group ID received on this stream (bounded to number; see FetchRange).
   * Absent when the stream carried no objects.
   */
  lastGroupId?: number;
  /**
   * Draft-23 §11.4.2.2: the stream ended with End of Track, so the last
   * Object received is the last in the Track. Draft-23 carries this here, not
   * in the FETCH response (FETCH_OK's End Of Track field is gone, #2009).
   */
  endOfTrack?: boolean;
}

/**
 * Event fired when fetch fails
 */
export interface FetchErrorEvent {
  /** 62-bit varint fetch request ID */
  requestId: bigint;
  /** Error code */
  errorCode: number;
  /** Error reason */
  reason: string;
  /** Minimum wait before retrying, in ms; undefined when the peer says not to retry (draft-22 §9.4.2) */
  retryAfterMs?: number;
  /** Where to retry, for a REDIRECT error (draft-22 §9.4.1) */
  redirect?: RequestRedirect;
}

// ============================================================================
// VOD Publishing Types
// ============================================================================

/**
 * VOD (Video on Demand) content metadata
 */
export interface VODMetadata {
  /** Total duration in milliseconds */
  duration: number;
  /** Total number of groups */
  totalGroups: number;
  /** Frames per second (for time-to-group mapping) */
  framerate?: number;
  /** GOP duration in milliseconds (for time-to-group mapping) */
  gopDuration?: number;
  /** Timescale (ticks per second, default 1000) */
  timescale?: number;
}

/**
 * Options for publishing VOD content
 */
export interface VODPublishOptions extends PublishOptions {
  /** VOD metadata */
  metadata: VODMetadata;
  /** Callback to fetch object data by group/object ID */
  getObject: (groupId: number, objectId: number) => Promise<Uint8Array | null>;
  /** Callback to check if object is a keyframe */
  isKeyframe?: (groupId: number, objectId: number) => boolean;
  /** Number of objects per group (if uniform) */
  objectsPerGroup?: number;
  /** Max cache duration in milliseconds - tells relay how long to cache content (default: 60000ms = 1 minute) */
  maxCacheDuration?: number;
  /**
   * Fetch-only mode: if true, don't auto-stream via SUBSCRIBE.
   * Content will only be delivered in response to FETCH requests.
   * This provides smoother VOD playback as subscriber controls pacing.
   * Default: false (auto-stream enabled for backward compatibility)
   */
  fetchOnly?: boolean;
}

/**
 * VOD track info
 */
export interface VODTrackInfo {
  /** Track alias */
  trackAlias: bigint;
  /** Namespace */
  namespace: string[];
  /** Track name */
  trackName: string;
  /** VOD metadata */
  metadata: VODMetadata;
  /** Active fetch requests being served */
  activeFetches: Map<number, FetchRange>;
}

/**
 * Event fired when a subscriber sends a FETCH request (VOD publisher receives this)
 */
export interface IncomingFetchEvent {
  /** 62-bit varint request ID from the fetch */
  requestId: bigint;
  /** Namespace */
  namespace: string[];
  /** Track name */
  trackName: string;
  /** Requested range */
  range: FetchRange;
  /** Subscriber priority */
  priority: number;
  /** Group order preference */
  groupOrder: GroupOrder;
}

// ============================================================================
// Forward State Types
// ============================================================================

/**
 * Event fired when forward state changes for a publication
 *
 * Forward state indicates whether subscribers exist:
 * - forward=0: No subscribers, should pause sending
 * - forward=1: Subscribers exist, can send objects
 *
 * This is used for both live/interactive and VOD flows:
 * - Live: Pause/resume capture devices
 * - VOD: Pause/resume auto-streaming with position tracking
 */
export interface ForwardStateChangeEvent {
  /** Track alias */
  trackAlias: bigint;
  /** New forward state (0 = paused/no subscribers, 1 = active/can send) */
  forward: number;
}

/**
 * Draft-18 REQUEST_UPDATE variants (§10.9). REQUEST_UPDATE reuses the same
 * wire format for both subscription-scoped (§10.9.1) and namespace-scoped
 * (§10.9.2) updates; the variant is determined by looking up the target
 * requestId's original request kind.
 */
export type RequestUpdateVariant =
  | 'subscribe'
  | 'subscribe-namespace'
  | 'publish'
  | 'publish-namespace'
  | 'subscribe-tracks'
  | 'fetch'
  | 'unknown';

/**
 * Fired when the peer sends REQUEST_UPDATE targeting a namespace subscription
 * (§10.9.2). Consumers can pause/resume forwarding for a whole namespace
 * subscription rather than a single track.
 */
export interface NamespaceForwardEvent {
  /** 62-bit varint request ID of the original SUBSCRIBE_NAMESPACE (§10.9.2) */
  namespaceRequestId: bigint;
}
