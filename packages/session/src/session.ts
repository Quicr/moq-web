// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Generic MOQT Session (Draft 14/16)
 *
 * Protocol-level MOQT session implementation without media-specific dependencies.
 * Handles session setup, subscribing, publishing, and object routing.
 *
 * Supports two modes:
 * - Main thread: Pass a MOQTransport instance (existing behavior)
 * - Worker mode: Pass a config with worker for off-main-thread transport
 *
 * Draft-16 changes:
 * - Request IDs: Client uses even (0, 2, 4, ...), server uses odd (1, 3, 5, ...)
 * - Version negotiation via ALPN (no version list in CLIENT_SETUP)
 */

import {
  MOQTransport,
  MessageCodec,
  AUTH_TOKEN_CACHE_OVERFLOW_ERROR,
  AUTH_TOKEN_FORMAT_ERROR,
  AUTH_TOKEN_UNKNOWN_ALIAS_ERROR,
  AuthTokenAliasType,
  Draft18BufferReader,
  Draft18BufferWriter,
  decodeTrackNamespace,
  encodeTrackNamespace,
  encodeDraft18AuthToken,
  MessageType,
  MessageTypeDraft18,
  Version,
  GroupOrder,
  FetchTypeDraft18,
  FilterType,
  ObjectStatus,
  RequestParameter,
  RequestParameterDraft18,
  RequestErrorCode,
  RequestErrorCodeDraft18,
  TrackStatusCode,
  PublishDoneErrorCodeDraft18,
  SessionErrorCodeDraft18,
  Draft18CodecError,
  isIncompleteDecode,
  INVALID_FILTER_CODE,
  StreamResetErrorCodeDraft18,
  normalizeStreamResetErrorCode,
  normalizeSessionErrorCode,
  normalizeSessionErrorCodeDraft22,
  normalizeSessionErrorCodeDraft23,
  StreamTypeDraft18,
  DatagramTypeDraft18,
  MOQTVarInt,
  SendOrder,
  SetupParameter,
  SubscriptionFilterDraft18,
  ObjectExtension,
  BufferWriter,
  Logger,
  ConnectionStateMachine,
  type ConnectionState,
  InMemoryMetricsSink,
  type MetricsSink,
  alpnProtocolFor,
  DEFAULT_DRAFT,
  versionEnumFor,
  type DraftVersion,
  DataStreamType,
  type ClientSetupMessage,
  type ServerSetupMessage,
  type ClientSetupMessageDraft18,
  type ServerSetupMessageDraft18,
  type PublishMessage,
  type PublishMessageDraft18,
  type PublishOkMessage,
  type PublishErrorMessage,
  type SubscribeMessage,
  type SubscribeMessageDraft18,
  type SubscribeOkMessage,
  type SubscribeErrorMessage,
  type SubscribeUpdateMessage,
  type SubscribeOkMessageDraft18,
  type RequestErrorMessageDraft18,
  type RequestOkMessageDraft18,
  type RequestUpdateMessageDraft18,
  type FetchMessageDraft18,
  type FetchOkMessageDraft18 as _FetchOkMessageDraft18,
  type GoAwayEvent,
  type GoAwayMessageDraft18,
  type TrackStatusMessageDraft18,
  type PublishDoneMessageDraft18,
  type PublishNamespaceMessageDraft18,
  type SubscribeNamespaceMessageDraft18,
  type SubscribeTracksMessageDraft18,
  type PublishBlockedMessageDraft18,
  type NamespaceMessageDraft18,
  type NamespaceDoneMessageDraft18,
  type PublishNamespaceMessage,
  type PublishNamespaceOkMessage,
  type SubscribeNamespaceOkMessage,
  type SubscribeNamespaceErrorMessage,
  type PublishDoneMessage,
  type MOQTMessage,
  type ControlMessage,
  type ControlMessageDraft18,
  type ObjectHeader,
  type IProtocolCodec,
  type FetchMessage,
  type FetchOkMessage,
  type FetchErrorMessage,
  type FetchCancelMessage,
  type TrackStatusMessage,
  type TrackStatusOkMessage,
  type TrackStatusErrorMessage,
  MessageTypeDraft22,
  LocationFilterTypeDraft22,
  RequestParameterDraft22,
  RequestErrorCodeDraft22,
  countRanges,
  validateRangeFilters,
  type FetchMessageDraft22,
  type FillParametersDraft22,
  type Location,
  type RangeFilterDraft22,
  type SubscribeMessageDraft22,
  type PublishMessageDraft22,
  type RequestUpdateMessageDraft22,
  type SubscribeTracksMessageDraft22,
  type TrackStatusMessageDraft22,
  type PublishSkippedMessageDraft22,
  type PublishStateNotifyMessageDraft22,
  isDraftAtLeast,
  createProtocolCodec,
  terminationCodeFor,
  violationOf,
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  Draft18StreamCodec,
  type Violation,
} from '@moq-web/core';
import {
  encodeFetchedObject,
  fetchEndDraft22,
  fetchEndLocation,
  fetchRequest,
  inclusiveEnd,
  inclusiveEndLocation,
  orderFetchedObjects,
  type FetchEnd,
} from './fetch-responder.js';
import { C4M_TOKEN_TYPE } from '@moq-web/cat';
import {
  Draft18RequestStream,
  RequestStreamEnded,
  addFetchTimeoutParams,
  addSubscribeTimeoutParams,
  parseDeliveryTimeoutParams,
  assertNoAliasReference,
  assertNoTokenAlias,
  applyRangeFilters,
  assertNotReservedNamespace,
  buildTrackProperties,
  disallowedUpdateParameter,
  encodeDraft18AuthBytes,
  encodeRequestAuthTokenBytes,
  encodeTokenBytes,
  generateSessionId,
  isUnservedNamespace,
  mapFillParameters,
  mapJoiningFetch,
  mapLocationFilter,
  mapSubscribeFilter,
  namespaceKey,
  namespacePrefixMatches,
  narrowBigIntToNumber,
  sessionStateToConnectionState,
  webTransportUri,
} from './session-helpers.js';
import { RequestRejectedError } from './request-rejected-error.js';
import { streamResetCode, streamResetReason } from './stream-reset-reason.js';
import { SubscriptionManager, type InternalSubscription } from './subscription-manager.js';
import { PublicationManager, type InternalPublication } from './publication-manager.js';
import { ObjectRouter, type MalformedTrackTarget } from './object-router.js';
import { DeliveryTimeoutTracker, type DeliveryTimeoutReason } from './delivery-timeout.js';
import { IdleActivityTracker } from './idle-activity-tracker.js';
import {
  admits,
  compareLocations,
  endsBefore,
  resolveLocationFilter,
  resolveSubscriptionFilter,
  WHOLE_TRACK,
  type LocationRange,
} from './location-filter.js';
import { PeerRequestIds } from './peer-request-ids.js';
import { IncomingNamespaceSubscriptions, NamespaceChange } from './incoming-namespace-subscriptions.js';
import { TransportWorkerClient } from './workers/index.js';
import {
  JitteredExponentialBackoff,
  type ReconnectPolicy,
} from './reconnect-policy.js';
import { parseTrackProperties, TrackPropertyFault, trackPropertyFault } from './track-properties.js';
import { parseSubscriberSchedulingParams, computeSendOrder } from './priority.js';
import type {
  SessionState,
  SessionEventType,
  SubscribeOptions,
  FillOptions,
  PublishOptions,
  AnnounceOptions,
  RequestAuthToken,
  ObjectMetadata,
  ReceivedObjectEvent,
  PublishStatsEvent,
  SubscribeStatsEvent,
  SubscribeOkEvent,
  SubscribeErrorEvent,
  NamespaceErrorEvent,
  RequestOkEvent,
  PublishDoneEvent,
  PublishBlockedEvent,
  SubscriptionCancelledEvent,
  DeliveryTimeoutEvent,
  StreamResetEvent,
  NewGroupRequestEvent,
  MessageLogEvent,
  SubscriptionInfo,
  PublicationInfo,
  AnnouncedNamespaceInfo,
  IncomingSubscriber,
  IncomingSubscribeEvent,
  IncomingSubscribeTracksEvent,
  SubscribeNamespaceOptions,
  NamespaceSubscriptionInfo,
  IncomingPublishInfo,
  IncomingPublishEvent,
  NamespaceAnnouncedEvent,
  NamespaceDoneEvent,
  FetchOptions,
  FetchRange,
  FetchInfo,
  FetchObjectEvent,
  FetchCompleteEvent,
  FetchStreamCompleteEvent,
  FillStreamEndedEvent,
  FetchGapEvent,
  FetchErrorEvent,
  VODPublishOptions,
  VODTrackInfo,
  IncomingFetchEvent,
  ForwardStateChangeEvent,
  NamespaceForwardEvent,
  RequestUpdateVariant,
  SessionTerminatedEvent,
  SessionMigrationEvent,
  TrackStatusResult,
  SubscriptionObjectCallback,
  FetchedObject,
} from './types.js';

const log = Logger.create('moqt:session');

/** Codec error tags that end the session, and the session error each one maps to */
const FATAL_DECODE_CODES: ReadonlyMap<string | undefined, SessionErrorCodeDraft18> = new Map([
  [AUTH_TOKEN_FORMAT_ERROR, SessionErrorCodeDraft18.KEY_VALUE_FORMATTING_ERROR],
  [AUTH_TOKEN_CACHE_OVERFLOW_ERROR, SessionErrorCodeDraft18.AUTH_TOKEN_CACHE_OVERFLOW],
  [AUTH_TOKEN_UNKNOWN_ALIAS_ERROR, SessionErrorCodeDraft18.UNKNOWN_AUTH_TOKEN_ALIAS],
]);

/** PUBLISH_DONE Stream Count meaning "publisher cannot give the exact number": 2^62-1 in draft-18 §10.11 */
const STREAM_COUNT_UNKNOWN_DRAFT18 = (1n << 62n) - 1n;
/** ... and 2^64-1 in draft-22 §9.9 */
const STREAM_COUNT_UNKNOWN_DRAFT22 = (1n << 64n) - 1n;

/**
 * Draft-22 §9.1.6 MAX_FILTER_RANGES we accept. This endpoint applies no Range
 * Filters, so it never advertises the option and keeps the default, 0.
 */
const OWN_MAX_FILTER_RANGES = 0;

/** MOQT_IMPLEMENTATION we send unless the app replaces or removes it (draft-22 §9.1.5) */
const DEFAULT_IMPLEMENTATION_STRING = 'moq-web';

/** Delivery timeout the draft-14/16 PUBLISH advertised when the app set none */
const LEGACY_DELIVERY_TIMEOUT_MS = 5000;

/**
 * How long a peer that ended its control stream has to close the session
 * itself. A peer closing for an error often resets its streams just before
 * CLOSE_WEBTRANSPORT_SESSION; closing first would lose its error code.
 */
const CONTROL_STREAM_END_GRACE_MS = 1000;

/** The parts of an incoming draft-22 request that carry Range Filters (§3.3.2) */
interface RangeFilteredRequest {
  requestId: bigint;
  rangeFilters?: readonly RangeFilterDraft22[];
  fill?: FillParametersDraft22;
}

/** Messages that open a request stream (draft-22 §6.3) */
const PEER_REQUEST_TYPES: ReadonlySet<number> = new Set([
  MessageTypeDraft18.SUBSCRIBE,
  MessageTypeDraft18.PUBLISH,
  MessageTypeDraft18.FETCH,
  MessageTypeDraft18.TRACK_STATUS,
  MessageTypeDraft18.SUBSCRIBE_NAMESPACE,
  MessageTypeDraft18.PUBLISH_NAMESPACE,
  MessageTypeDraft18.SUBSCRIBE_TRACKS,
]);

/** Request types that stay open once accepted (draft-22 §6.4.2). */
const ACCEPTED_REQUEST_TYPES: ReadonlySet<number> = new Set([
  MessageTypeDraft18.SUBSCRIBE,
  MessageTypeDraft18.PUBLISH,
  MessageTypeDraft18.SUBSCRIBE_NAMESPACE,
  MessageTypeDraft18.PUBLISH_NAMESPACE,
  MessageTypeDraft18.SUBSCRIBE_TRACKS,
]);

/** The requests we send, each on its own bidi stream (draft-22 §6.3). */
type OutgoingRequestKind =
  | 'subscribe'
  | 'publish'
  | 'fetch'
  | 'track-status'
  | 'publish-namespace'
  | 'subscribe-namespace'
  | 'subscribe-tracks';

/** What a request we sent has seen so far, keyed by its Request ID. */
interface OutgoingRequest {
  kind: OutgoingRequestKind;
  /** The first response arrived (draft-22 §3.1, §3.6, §4.2) */
  answered: boolean;
  /** SUBSCRIBE_NAMESPACE: suffixes announced by NAMESPACE and not yet ended by NAMESPACE_DONE (§4.2) */
  announced: Set<string>;
}

/** The response that answers each kind of request, besides REQUEST_ERROR (draft-22 §3.1, §3.2, §9.3). */
function successResponseType(kind: OutgoingRequestKind, draft: DraftVersion): MessageTypeDraft18 {
  switch (kind) {
    case 'subscribe':
      return MessageTypeDraft18.SUBSCRIBE_OK;
    case 'fetch':
      // Draft-23 §9.3: FETCH_OK is a REQUEST_OK (#2009)
      return isDraftAtLeast(draft, 23) ? MessageTypeDraft18.REQUEST_OK : MessageTypeDraft18.FETCH_OK;
    default:
      return MessageTypeDraft18.REQUEST_OK;
  }
}

const GOAWAY = MessageTypeDraft18.GOAWAY;
/** The error for a track refused over its Track Properties (draft-22 §3.7, draft-23 §12.1) */
function trackRefusal(fault: TrackPropertyFault): { code: number; reason: string } {
  return fault === TrackPropertyFault.MALFORMED
    ? { code: RequestErrorCodeDraft18.MALFORMED_TRACK, reason: 'Malformed Track Properties' }
    : { code: RequestErrorCodeDraft18.UNSUPPORTED_EXTENSION, reason: 'Mandatory Track Property not understood' };
}

const REQUEST_UPDATE = MessageTypeDraft18.REQUEST_UPDATE;
const REQUEST_OK = MessageTypeDraft18.REQUEST_OK;
const REQUEST_ERROR = MessageTypeDraft18.REQUEST_ERROR;

/**
 * What the peer may send on a request stream we opened, after its response,
 * by kind of request (draft-22 Table 5, §3.6, §4.2, §9.5, §9.10). REQUEST_OK
 * and REQUEST_ERROR answer our REQUEST_UPDATEs; the sender of a request may
 * also update it, so the subscriber of a PUBLISH of ours can.
 */
const INBOUND_ON_OUR_REQUEST: ReadonlyMap<OutgoingRequestKind, ReadonlySet<number>> = new Map([
  ['subscribe', new Set<number>([
    MessageTypeDraft18.PUBLISH_DONE, MessageTypeDraft22.PUBLISH_STATE_NOTIFY, REQUEST_OK, REQUEST_ERROR, GOAWAY,
  ])],
  ['publish', new Set<number>([REQUEST_UPDATE, REQUEST_OK, REQUEST_ERROR, GOAWAY])],
  ['fetch', new Set<number>([REQUEST_OK, REQUEST_ERROR, GOAWAY])],
  ['track-status', new Set<number>([GOAWAY])],
  ['publish-namespace', new Set<number>([REQUEST_OK, REQUEST_ERROR, GOAWAY])],
  ['subscribe-namespace', new Set<number>([
    MessageTypeDraft18.NAMESPACE, MessageTypeDraft18.NAMESPACE_DONE, REQUEST_OK, REQUEST_ERROR, GOAWAY,
  ])],
  ['subscribe-tracks', new Set<number>([MessageTypeDraft18.PUBLISH_BLOCKED, REQUEST_OK, REQUEST_ERROR, GOAWAY])],
]);

/**
 * What the peer may send on a request stream it opened and we accepted. A
 * peer that PUBLISHed to us is the publisher: it ends the subscription and
 * answers our REQUEST_UPDATEs. Everyone else only updates its own request.
 */
const INBOUND_ON_PEER_REQUEST: ReadonlyMap<RequestUpdateVariant, ReadonlySet<number>> = new Map([
  ['publish', new Set<number>([
    MessageTypeDraft18.PUBLISH_DONE, MessageTypeDraft22.PUBLISH_STATE_NOTIFY,
    REQUEST_UPDATE, REQUEST_OK, REQUEST_ERROR, GOAWAY,
  ])],
  ['subscribe', new Set<number>([REQUEST_UPDATE, GOAWAY])],
  ['subscribe-namespace', new Set<number>([REQUEST_UPDATE, GOAWAY])],
  ['subscribe-tracks', new Set<number>([REQUEST_UPDATE, GOAWAY])],
  ['publish-namespace', new Set<number>([REQUEST_UPDATE, GOAWAY])],
]);

/** A REQUEST_UPDATE waiting for its REQUEST_OK / REQUEST_ERROR (draft-22 §9.5, draft-18 §10.9). */
interface PendingRequestUpdate {
  resolve: () => void;
  reject: (err: Error) => void;
  /** Applied as the REQUEST_UPDATE_OK is read, before anything after it on the stream */
  onOk?: () => void;
}

/**
 * Configuration for MOQTSession when using worker mode
 */
/** Session options that change what goes on the wire; usable with a transport or a config */
export type SessionWireOptions = Pick<MOQTSessionConfig, 'maxControlMessageSize' | 'grease'>;

export interface MOQTSessionConfig {
  /** Worker instance for transport operations */
  worker: Worker;
  /**
   * MOQT draft version this session will speak. Defaults to
   * `DEFAULT_DRAFT` (draft-16 unless overridden at build time). Pass
   * explicitly whenever your relay fleet mixes drafts.
   */
  draft?: DraftVersion;
  /** Server certificate hashes for self-signed certs */
  serverCertificateHashes?: ArrayBuffer[];
  /** Connection timeout in ms */
  connectionTimeout?: number;
  /** Maximum datagram size in bytes (default: 1200) */
  maxDatagramSize?: number;
  /** Enable debug logging in worker */
  debug?: boolean;
  /**
   * When true, and the peer sends GOAWAY with a non-empty `newSessionUri`
   * (draft-18 §3.6), the session will automatically close the current
   * transport and reconnect to that URI, replaying CLIENT_SETUP with the
   * same auth token. Only applicable to worker mode where the session owns
   * the transport lifecycle. Defaults to false.
   */
  autoMigrate?: boolean;
  /**
   * Optional metrics sink. When omitted the session uses an
   * `InMemoryMetricsSink` so `getDiagnostics()` still returns useful
   * counter totals. Pass `NoopMetricsSink` to disable metrics entirely, or
   * pass a custom implementation to forward to OpenTelemetry / Prometheus
   * / etc.
   */
  metrics?: MetricsSink;
  /**
   * Optional {@link ReconnectPolicy} used by the auto-migrate loop when
   * `autoMigrate` is enabled. When omitted the session constructs a
   * `JitteredExponentialBackoff` (500ms base, 2× growth, 30s cap, ±25%
   * jitter, 8 attempts). Callers can inject a deterministic policy for
   * tests or a tuned policy for edge deployments.
   */
  reconnectPolicy?: ReconnectPolicy;
  /**
   * Optional pre-assigned session ID. If omitted the session generates a
   * random 16-hex-char identifier at construct time. Useful for propagating
   * a request-scoped correlation ID from an outer application.
   */
  sessionId?: string;
  /**
   * Draft-14/16 §6.3 MAX_REQUEST_ID advertised in SETUP (removed in draft-17; ignored by draft-18 and later). Also acts
   * as a client-side hard cap on how many outbound requests the session
   * will originate before it refuses to allocate a new request ID.
   * Defaults to 1000.
   */
  maxRequestId?: number;
  /**
   * Draft-23 §9.1.8 MAX_CONTROL_MESSAGE_SIZE: the largest control message
   * this endpoint accepts, advertised in SETUP when above the 65535 default.
   * Every request stream may buffer up to this much (§15.5), so raise it only
   * as far as large Parameters (e.g. Authorization Tokens) need. Ignored
   * before draft-23.
   */
  maxControlMessageSize?: number;
  /**
   * Draft-23 §13: add a grease Error Detail to the REQUEST_ERRORs we send, to
   * check that peers ignore unknown types. Off by default. Ignored before
   * draft-23.
   */
  grease?: boolean;
}

/**
 * Snapshot returned by `session.getDiagnostics()`. Intentionally
 * JSON-serializable so consumers can post it to a debug endpoint or dump it
 * into a bug report without further coercion.
 */
export interface SessionDiagnostics {
  /** Per-instance identifier assigned at construct time. */
  sessionId: string;
  /** Coarse-grained session state (`none`, `setup`, `ready`, ...). */
  state: SessionState;
  /**
   * `ConnectionStateMachine` state, updated in lockstep with `state`. Split
   * out because the state machine tracks a slightly different vocabulary
   * (`connecting`, `setup_sent`, `connected`, ...).
   */
  connectionState: ConnectionState;
  /** Milliseconds since the session was constructed. */
  uptimeMs: number;
  /**
   * Number of successful `migrate()` invocations (proxy for reconnects
   * until Track B wires the shared `ReconnectPolicy`).
   */
  reconnectAttempts: number;
  /** Counter totals from the `MetricsSink` (empty when a Noop sink is in use). */
  metrics: Record<string, number>;
  /**
   * Reason string from the most recent session close, if any. Cleared on
   * successful migration/reconnect.
   */
  lastCloseReason?: string;
  /**
   * Numeric session termination code from the most recent peer close
   * (undefined for local closes).
   */
  lastCloseCode?: number;
  /** URL currently connected to (worker mode only). */
  currentUrl?: string;
  /** URI cached from the most recent GOAWAY, if not yet migrated. */
  pendingMigrationUri?: string;
}

/**
 * Generic MOQT Session
 *
 * Provides protocol-level MOQT operations without media pipeline dependencies.
 * Use this directly for non-media use cases, or wrap with MediaSession for
 * media streaming.
 *
 * Supports two modes:
 * - Main thread: Pass a MOQTransport instance
 * - Worker mode: Pass a config with worker for off-main-thread transport
 *
 * @example
 * ```typescript
 * // Main thread mode (existing behavior)
 * const transport = new MOQTransport();
 * await transport.connect('https://relay.example.com/moq');
 * const session = new MOQTSession(transport);
 *
 * // Worker mode (new)
 * const worker = new Worker(new URL('@moq-web/session/worker', import.meta.url));
 * const session = new MOQTSession({ worker });
 * await session.connect('https://relay.example.com/moq');
 * ```
 */
/** An Object's Properties for the wire: the caller's, plus the draft-16 MAX_CACHE_DURATION extension when given */
function objectExtensions(
  properties: ObjectMetadata['properties'],
  maxCacheDuration: number | undefined,
): Map<number, number | Uint8Array> | undefined {
  const out = new Map<number, number | Uint8Array>(properties ?? []);
  if (maxCacheDuration !== undefined && maxCacheDuration > 0) {
    out.set(ObjectExtension.MAX_CACHE_DURATION, maxCacheDuration);
  }

  return out.size > 0 ? out : undefined;
}

export class MOQTSession {
  /** Underlying transport (main thread mode) */
  private transport?: MOQTransport;
  /** Transport worker client (worker mode) */
  private transportWorker?: TransportWorkerClient;
  /** Worker mode config */
  private workerConfig?: MOQTSessionConfig;
  /** Whether using worker mode */
  private readonly useWorker: boolean;
  /**
   * Per-instance identifier. Bound to every logger created from
   * `this.sessionLog`, propagated to metrics attributes, and surfaced via
   * `getDiagnostics()`. Generated at construct time when the caller did not
   * pass one via `MOQTSessionConfig`.
   */
  readonly sessionId: string;
  /**
   * Session-scoped logger with `sessionId` bound. Prefer this over the
   * module-level `log` inside new code paths so operators can correlate
   * multi-session workloads via a single field.
   */
  private readonly sessionLog: Logger;
  /**
   * §15.10.1 connection state machine, kept in lockstep with `_state`. Every
   * transition to a new session state routes through this so illegal state
   * transitions are caught centrally and counted via
   * `moq.session.illegal_state_transition`.
   */
  private readonly stateMachine = new ConnectionStateMachine();
  /**
   * Metrics sink. Defaults to `InMemoryMetricsSink` so
   * `getDiagnostics().metrics` remains useful without external wiring.
   * Consumers pass `metrics: new NoopMetricsSink()` to disable.
   */
  private readonly metrics: MetricsSink;
  /**
   * Reconnect policy consumed by {@link autoMigrateWithBackoff}. Optional;
   * when unset the auto-migrate loop constructs a
   * `JitteredExponentialBackoff` with the historical defaults (500 ms base,
   * 2× growth, 30 s cap, ±25 % jitter, 8 attempts). Wave 2 Track E.
   */
  private readonly _reconnectPolicy?: ReconnectPolicy;
  /** `performance.now()` (or `Date.now()`) at construction, for uptimeMs. */
  private readonly _createdAtMs: number;
  /** Number of times `migrate()` completed a full close+setup cycle. */
  private _reconnectAttempts = 0;
  /** Reason phrase from the most recent close (peer or local). */
  private _lastCloseReason?: string;
  /** Session termination code from the most recent peer close. */
  private _lastCloseCode?: number;
  /** Current session state */
  private _state: SessionState = 'none';
  /** Event handlers */
  private handlers = new Map<SessionEventType, Set<(data: unknown) => void>>();
  /** Subscription manager */
  private subscriptionManager = new SubscriptionManager();
  /** Publication manager */
  private publicationManager = new PublicationManager();
  /** Object router */
  private objectRouter: ObjectRouter;
  /**
   * §8 publisher-side delivery-timeout tracker. Arms per-subgroup deadlines
   * when a stream opens (via `sendObjectViaStream` / `sendObjectWithGOP`);
   * on expiry the stream is aborted with §15.10.4 DELIVERY_TIMEOUT and the
   * session emits a `delivery-timeout` event.
   */
  private publisherDeliveryTimeouts = new DeliveryTimeoutTracker((key, reason, resetCode) => {
    this.handlePublisherTimeoutExpiry(key, reason, resetCode);
  });
  /**
   * Per-alias delivery-timeout config captured at publish() time so
   * `sendObjectViaStream` / `sendObjectWithGOP` know when to arm timers.
   */
  private publisherTimeoutConfig = new Map<string, { subgroupDeliveryTimeoutMs?: number }>();
  /** Draft-18/22 subgroup streams with a FIN pending commit, by timer key */
  private finishingStreams = new Map<string, { writer?: WritableStreamDefaultWriter<Uint8Array>; streamId?: number }>();
  /** Transport event cleanup handlers */
  private transportCleanup: Array<() => void> = [];

  /**
   * Draft-18 §13.6.1 idle-connection state.
   *
   * §13.6.1 defers idle handling to the underlying QUIC transport, but a
   * client "with long-lived subscriptions might want to send periodic PING
   * frames to keep the QUIC connection alive". WebTransport doesn't expose
   * PING, so we approximate it by sending a §11.5 padding datagram, and we
   * offer a mirror-image application-idle timer that closes the session
   * with NO_ERROR if neither side has spoken for
   * `idleTimeoutMs`.
   *
   * Both cadences are opt-in via `configureIdle()`. When disabled the
   * whole subsystem is dormant (no interval timer running). The tracker
   * owns all timer state and calls back into the session for the two side
   * effects it can't perform locally (send padding datagram / close).
   */
  private readonly idleTracker: IdleActivityTracker;
  /** Message buffer for incomplete control messages */
  private controlBuffer = new Uint8Array(0);
  /** Offset into controlBuffer where unprocessed data starts */
  private controlBufferOffset = 0;
  /**
   * MOQT draft version this session is speaking. Derived from the passed
   * transport (main-thread mode) or explicitly from config (worker mode);
   * falls back to `DEFAULT_DRAFT`.
   */
  private readonly _draft: DraftVersion;
  /**
   * Next request ID for subscribing/publishing
   * Draft-14: Start at 1, increment by 1
   * Draft-16+: Clients use even IDs (0, 2, 4, ...), servers use odd (1, 3, 5, ...)
   */
  private nextRequestId: number;
  /**
   * Advertised MAX_REQUEST_ID (draft-14/16 SETUP §6.3) and client-side hard cap.
   * Also enforced by {@link getNextRequestId} so runaway callers surface as
   * a typed error rather than silently overflowing.
   */
  private readonly maxRequestId: number;
  /** Protocol codec for version-specific encoding/decoding */
  private readonly codec: IProtocolCodec;
  /** Draft-23 §9.1.8: our MAX_CONTROL_MESSAGE_SIZE, when raised above the default */
  private maxControlMessageSize?: number;
  /** Temporary message handler for setup */
  private onMessage?: (message: MOQTMessage) => void;
  /** Active video GOP streams by track alias (for GOP batching) */
  private activeVideoStreams = new Map<string, {
    writer?: WritableStreamDefaultWriter<Uint8Array>;
    streamId?: number;
    groupId: number;
    objectCount: number;
    previousObjectId: number; // For delta encoding in draft-16
    hasExtensions: boolean; // Whether subgroup header has extensions bit set
    maxCacheDuration?: number; // Max cache duration in ms (from first keyframe)
  }>();
  /** Announced namespaces (for announce flow) */
  private announcedNamespaces = new Map<string, AnnouncedNamespaceInfo>();
  /** Request ID to namespace mapping (for draft-16 PUBLISH_NAMESPACE_OK) */
  private announceRequestIdToNamespace = new Map<bigint, string[]>();
  /** Next track alias for incoming subscriptions (announce flow, draft-14/16) */
  private nextIncomingTrackAlias = BigInt(1000);
  /**
   * Next Track Alias for a track we publish on draft-18/22. SUBSCRIBE_OK and
   * PUBLISH aliases both come from this counter, so two of our tracks never
   * share one (draft-22 §3.1.3).
   */
  private nextPublicationAlias = 0n;
  /**
   * Draft-18 §10.9: map from a peer-initiated requestId to the kind of request
   * we accepted, so we can route a later REQUEST_UPDATE on the same request to
   * the correct variant (§10.9.1 subscription vs §10.9.2 namespace-scoped).
   * Populated when we send REQUEST_OK / SUBSCRIBE_OK on the incoming bidi
   * stream; drained when the request ends (unsubscribe, PUBLISH_DONE, etc.).
   */
  /** Peer-supplied request IDs are 62-bit varints; key by bigint to preserve precision. */
  private incomingRequestKinds = new Map<bigint, RequestUpdateVariant>();
  /** SUBSCRIBE_TRACKS requests the peer made to us: a separate overlap space (draft-22 §3.6) */
  private incomingTrackSubs = new IncomingNamespaceSubscriptions();
  /** SUBSCRIBE_NAMESPACE requests the peer made to us, kept current as our announced set changes (draft-22 §4.2) */
  private incomingNamespaces = new IncomingNamespaceSubscriptions();
  /** Request IDs the peer has used on its request streams: odd, from 1 (bounded, draft-23 #1993) */
  private seenPeerRequestIds = new PeerRequestIds(1n);
  /** We sent GOAWAY: requests that arrive from now on are refused (draft-18 §10.4) */
  private goAwaySent = false;
  /** close() has begun, so the transport ending beneath it is expected */
  private closeStarted = false;
  /** Closes the session when our GOAWAY's Timeout ends with requests open */
  private goAwayTimer?: ReturnType<typeof setTimeout>;
  /** Subscriptions waiting out their drain time after PUBLISH_DONE, by subscription ID */
  private retireTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** The peer sent its GOAWAY on the control stream (one is allowed, draft-22 §9.2) */
  private goAwayReceived = false;
  /** Request streams that already carried the peer's GOAWAY (one each) */
  private goAwayStreams = new Set<bigint>();
  /** Namespace subscriptions (for subscribe namespace flow) */
  private namespaceSubscriptions = new Map<number, NamespaceSubscriptionInfo>();
  /** Request ID to namespace subscription mapping */
  /** Maps 62-bit varint request IDs to locally-generated subscription IDs. */
  private namespaceSubscriptionByRequestId = new Map<bigint, number>();
  /** Stream ID to subscription ID mapping for worker mode bidi streams */
  private namespaceSubscriptionStreams = new Map<number, number>();
  /** Our own namespace prefix for filtering out self-publishes */
  private ownNamespacePrefix: string | null = null;
  /** Authorization token for CLIENT_SETUP */
  private authToken: string | null = null;
  /** Token type for AUTHORIZATION_TOKEN parameter (default: C4M = 0x63346d) */
  private authTokenType: number = C4M_TOKEN_TYPE;
  /**
   * Last URL passed to `connect()` (worker mode) — used as the fallback
   * `oldSessionUri` on migration, and as the target of `migrate()` when no
   * explicit `newSessionUri` is provided.
   */
  private _lastConnectUrl?: string;
  /**
   * Last `newSessionUri` we observed on an incoming GOAWAY. Cached so callers
   * that don't set `autoMigrate` can still call `session.migrate()` with no
   * argument after handling the `goaway` event.
   */
  private _pendingMigrationUri?: string;
  /** True while a §3.6 migration is in-flight; suppresses redundant terminate events. */
  private _migrating = false;
  /**
   * Draft-18 §3.2 extensions to advertise on outgoing CLIENT_SETUP. Callers
   * populate this via `setClientExtensions()` before `setup()`; the map is
   * passed through to the codec verbatim, which enforces key-parity and
   * rejects collisions with reserved SetupOption values.
   */
  private _clientExtensions?: Map<number, import('@moq-web/core').SetupExtensionValue>;
  /**
   * Draft-18 §3.2 extensions the peer advertised in SERVER_SETUP. Populated
   * once by `handleSetupMessage()` after the peer's SETUP is decoded; callers
   * inspect via the `peerExtensions` getter.
   */
  private _peerExtensions?: Map<number, import('@moq-web/core').SetupExtensionValue>;
  /**
   * Implementation identifier the client advertises in the MOQT_IMPLEMENTATION
   * SetupOption (draft-22 §9.1.5: an endpoint SHOULD send it unless configured
   * not to). `undefined` means it was switched off with
   * `setImplementationString(undefined)` before `setup()`.
   */
  private _implementationString: string | undefined = DEFAULT_IMPLEMENTATION_STRING;
  /** Peer's MAX_REQUEST_UPDATES from SETUP (draft-22 §9.1.7). 0 = unlimited. */
  private peerMaxRequestUpdates = 0;
  /** Peer's MAX_FILTER_RANGES from SETUP (draft-22 §9.1.6). Default 0: no Range Filters. */
  private peerMaxFilterRanges = 0;
  /**
   * REQUEST_UPDATEs awaiting their REQUEST_OK / REQUEST_ERROR, oldest first,
   * keyed by the request stream's Request ID (draft-22 §9.5, draft-18 §10.9).
   * The queue length is the outstanding count for §9.1.7.
   */
  private pendingRequestUpdates = new Map<bigint, PendingRequestUpdate[]>();
  // @ts-expect-error Reserved for token alias caching support (aliasType 1/2)
  private tokenAliasCache = new Map<number, { tokenType: number; tokenValue: Uint8Array }>();
  // @ts-expect-error Reserved for token alias caching support
  private nextTokenAlias = 0;
  // @ts-expect-error Reserved for token alias caching support
  private maxAuthTokenCacheSize = 0;

  // ============================================================================
  // B3 SEC: Per-session Resource Limits
  // ============================================================================
  // Bound how much state a single peer can force us to hold. Every entry point
  // that would allocate a new subscription, publication (track), or transport
  // stream first calls `enforceResourceLimit()`. Excess throws; on draft-18/22
  // a peer request over the cap is refused with EXCESSIVE_LOAD.
  /** Max concurrent subscriptions (client-initiated + peer-initiated). */
  private readonly maxSubscriptions = 4096;
  /** Max concurrent tracks we publish. */
  private readonly maxTracks = 4096;
  /**
   * Max concurrent open transport streams tracked at the session layer
   * (outbound uni streams we opened for object delivery + active per-request
   * bidi streams). Approximates "streams a peer can force us to hold open".
   */
  private readonly maxOpenStreams = 8192;
  /**
   * Running count of streams we've opened via `doCreateStream` that have not
   * yet been observed as closed/aborted. Peer-initiated inbound streams are
   * accepted by the transport layer directly and are subject to the QUIC-level
   * cap (see MAX_STREAMS); we don't double-count them here.
   */
  private openStreamCount = 0;
  /**
   * Latched once a resource cap has fired so we don't try to close twice or
   * report the same violation to the app N times.
   */
  private resourceCapTripped = false;

  // ============================================================================
  // FETCH / DVR State
  // ============================================================================

  /** Active fetch requests (we are the fetcher/subscriber). Keyed by 62-bit varint request ID. */
  private activeFetches = new Map<bigint, FetchInfo>();
  /** Request ID to fetch stream mapping for receiving fetch data. Keyed by 62-bit varint request ID. */
  private fetchStreamBuffers = new Map<bigint, Uint8Array[]>();
  /**
   * Fill fetch streams (draft-22 §3.4; draft-18 Joining FETCHes) that may still
   * arrive, keyed by the Request ID in their FETCH_HEADER, to the owning
   * subscription. Entries go when the stream ends or the subscription is
   * cancelled.
   */
  private fillStreams = new Map<bigint, number>();

  // ============================================================================
  // Track Status State (for live edge tracking)
  // ============================================================================

  /** Pending TRACK_STATUS request callbacks. Keyed by 62-bit varint request ID. */
  private trackStatusCallbacks = new Map<bigint, {
    resolve: (status: TrackStatusOkMessage) => void;
    reject: (error: Error) => void;
  }>();

  // ============================================================================
  // VOD Publishing State
  // ============================================================================

  /** VOD tracks we are publishing */
  private vodTracks = new Map<string, VODTrackInfo>();
  /** Pending fetch responses we need to send (VOD publisher serving fetches). Keyed by 62-bit varint request ID. */
  private pendingFetchResponses = new Map<bigint, {
    trackAlias: bigint;
    range: FetchRange;
    getObject: (groupId: number, objectId: number) => Promise<Uint8Array | null>;
    isKeyframe?: (groupId: number, objectId: number) => boolean;
    objectsPerGroup?: number;
  }>();

  /**
   * Create a new MOQTSession
   *
   * @param transportOrConfig - Either a connected MOQTransport instance or a config with worker
   *
   * @example
   * ```typescript
   * // Main thread mode
   * const session = new MOQTSession(transport);
   *
   * // Worker mode
   * const session = new MOQTSession({ worker: myWorker });
   *
   * // Main thread mode with wire options (draft-23)
   * const session = new MOQTSession(transport, { grease: true });
   * ```
   *
   * @param transportOrConfig - A connected transport, or a worker-mode config
   * @param options - With a transport: the wire options a config would carry
   */
  constructor(transportOrConfig: MOQTransport | MOQTSessionConfig, options?: SessionWireOptions) {
    // Assign identifiers, metrics, and observability plumbing first so any
    // downstream initialization can already emit against them.
    const configSessionId =
      transportOrConfig instanceof MOQTransport ? undefined : transportOrConfig.sessionId;
    this.sessionId = configSessionId ?? generateSessionId();
    this.metrics =
      transportOrConfig instanceof MOQTransport
        ? new InMemoryMetricsSink()
        : (transportOrConfig.metrics ?? new InMemoryMetricsSink());
    this._reconnectPolicy =
      transportOrConfig instanceof MOQTransport
        ? undefined
        : transportOrConfig.reconnectPolicy;
    this.sessionLog = Logger.create('moqt:session', { sessionId: this.sessionId });
    this._createdAtMs = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();

    // Draft-18 §13.6.1 idle / §11.5 keepalive tracker. Owns all timer state;
    // the callbacks below expose the two side effects it can't do locally
    // (send a padding datagram, close the session).
    this.idleTracker = new IdleActivityTracker({
      isReady: () => this._state === 'ready',
      sendPaddingDatagram: (bytes) => this.sendPaddingDatagram(bytes),
      onIdleTimeout: (sinceMs) => {
        log.warn('Draft-18 §13.6.1 idle timeout — closing session', {
          sinceLastActivityMs: sinceMs,
        });
        // Surface it as a local session-terminated event so UIs can react —
        // handleTransportClosed suppresses events for local closes, but the
        // idle path is a policy decision by *this* endpoint that consumers
        // should see explicitly.
        this.emit('session-terminated', {
          code: SessionErrorCodeDraft18.NO_ERROR,
          reason: `idle timeout (${sinceMs}ms)`,
          remote: false,
        } as SessionTerminatedEvent);
        // Going idle is an ordinary end, not a violation. CONTROL_MESSAGE_TIMEOUT means
        // the peer took too long to answer a control message (d22 §12.2).
        this.close({
          code: SessionErrorCodeDraft18.NO_ERROR,
          reason: 'idle timeout',
        }).catch(() => {/* best effort */});
      },
      logWarn: (msg, err) => { log.warn(msg, { err: String(err) }); },
    });

    if (transportOrConfig instanceof MOQTransport) {
      // Main thread mode - existing behavior
      this.transport = transportOrConfig;
      this.useWorker = false;
      this._draft = transportOrConfig.draft;
      // Capture the URL the caller connected the transport to, so migration
      // (§3.6) can surface it as `oldSessionUri` on migration events.
      this._lastConnectUrl = transportOrConfig.url;
      // Register the transport `'closed'` handler up-front (not from within
      // `setup()`), so a peer-close can surface a typed session-terminated
      // event even if it arrives after our own teardown started.
      const closedCleanup = transportOrConfig.on('closed', (info) => {
        this.handleTransportClosed(info);
      });
      this.transportCleanup.push(closedCleanup);
    } else {
      // Worker mode - transport runs in worker. Pass the session's metrics
      // sink through so worker-side `moq.transport.*` counters land in
      // `getDiagnostics().metrics`.
      this.workerConfig = transportOrConfig;
      this.transportWorker = new TransportWorkerClient(transportOrConfig.worker, this.metrics);
      this.useWorker = true;
      this._draft = transportOrConfig.draft ?? DEFAULT_DRAFT;
    }

    // Bind codec and request-ID scheme to the resolved draft.
    // Draft-23 codecs hold this session's MAX_CONTROL_MESSAGE_SIZE limits
    this.codec = createProtocolCodec(versionEnumFor(this._draft) as Version);
    // Wire options come from the config, or from `options` beside a transport
    const wire: SessionWireOptions = (transportOrConfig instanceof MOQTransport ? options : transportOrConfig) ?? {};
    const ownMaxControlMessageSize = wire.maxControlMessageSize;
    if (ownMaxControlMessageSize !== undefined && ownMaxControlMessageSize > DEFAULT_MAX_CONTROL_MESSAGE_SIZE) {
      this.maxControlMessageSize = ownMaxControlMessageSize;
      this.codec.setControlMessageLimits({ maxReceiveLength: ownMaxControlMessageSize });
    }
    if (wire.grease) {
      this.codec.setGrease?.(true);
    }
    // Draft-14: 1-based. Draft-16+: clients use even IDs starting at 0.
    this.nextRequestId = isDraftAtLeast(this._draft, 16) ? 0 : 1;
    const configuredMax =
      transportOrConfig instanceof MOQTransport ? undefined : transportOrConfig.maxRequestId;
    this.maxRequestId = configuredMax !== undefined && configuredMax > 0 ? configuredMax : 1000;

    this.objectRouter = new ObjectRouter(this.subscriptionManager, (sub, data, groupId, objectId, timestamp) => {
      if (sub.largestGroup === undefined || groupId > sub.largestGroup) {
        sub.largestGroup = groupId;
      }
      this.emit('object', {
        subscriptionId: sub.subscriptionId,
        trackAlias: sub.trackAlias ?? BigInt(0),
        data,
        groupId,
        objectId,
        timestamp,
      } as ReceivedObjectEvent);

      // Emit subscribe stats for UI updates
      this.emit('subscribe-stats', {
        subscriptionId: sub.subscriptionId,
        groupId,
        objectId,
        bytes: data.byteLength,
      } as SubscribeStatsEvent);
    }, this._draft, this.metrics);

    // Data-plane violations (unknown stream types, malformed headers and
    // objects) MUST close the session (d22 §6.4.1, §11).
    this.objectRouter.setViolationCallback((reason, violation) => {
      void this.close({ code: terminationCodeFor(violation, this._draft), reason }).catch(() => {});
    });

    // A Track with a malformed Object is cancelled; the session stays (d22 §12.1)
    this.objectRouter.setMalformedTrackCallback((target, reason) => {
      void this.cancelMalformedTrack(target, reason).catch(() => {});
    });

    // Draft-18 §11.4.3: surface peer-initiated subgroup stream resets. We
    // only fire this for aborts where WebTransport gave us a numeric
    // streamErrorCode; §8 delivery-timeouts flow through the callback above.
    this.objectRouter.setStreamResetCallback((sub, code, reason, detail) => {
      log.warn('Incoming subgroup stream reset by peer', {
        subscriptionId: sub?.subscriptionId,
        trackAlias: sub?.trackAlias?.toString() ?? detail.trackAlias?.toString(),
        code,
        reason,
        ...detail,
      });
      const evt: StreamResetEvent = {
        side: 'subscriber',
        code,
        reason,
      };
      if (sub?.trackAlias !== undefined) evt.trackAlias = sub.trackAlias;
      else if (detail.trackAlias !== undefined) evt.trackAlias = detail.trackAlias;
      if (sub?.subscriptionId !== undefined) evt.subscriptionId = sub.subscriptionId;
      if (detail.groupId !== undefined) evt.groupId = detail.groupId;
      if (detail.subgroupId !== undefined) evt.subgroupId = detail.subgroupId;
      this.emit('stream-reset', evt);
    });

    // Set up FETCH object callback to emit fetch-object events
    this.objectRouter.setFetchObjectCallback((requestId, data, groupId, objectId) => {
      // OPS-hi 1: per-object hot-path — demoted from .info to .trace.
      log.trace('FETCH object received', { requestId, groupId, objectId, dataSize: data.length });

      // A fill stream's objects belong to its subscription (draft-22 §3.4),
      // not to a fetch-object listener.
      const fillOwner = this.fillStreams.get(requestId);
      if (fillOwner !== undefined) {
        this.subscriptionManager.get(fillOwner)?.onObject?.(data, groupId, objectId, performance.now() * 1000);
        return;
      }

      this.emit('fetch-object', {
        requestId,
        data,
        groupId,
        objectId,
      } as FetchObjectEvent);
    });

    // A reset or cancelled fill stream leaves its subscription alone (draft-22 §3.4.1).
    // Any other FETCH stream ending, by FIN or reset, completes the fetch (§3.2.4).
    this.objectRouter.setFetchStreamCloseCallback((requestId, lastGroupId, endOfTrack) => {
      const fillOwner = this.fillStreams.get(requestId);
      if (fillOwner !== undefined) {
        this.fillStreams.delete(requestId);
        log.info('Fill stream ended', { requestId, subscriptionId: fillOwner, lastGroupId, endOfTrack });
        this.emit('fill-stream-ended', { subscriptionId: fillOwner, requestId, lastGroupId, endOfTrack } as FillStreamEndedEvent);
        return;
      }

      log.info('FETCH stream ended', { requestId, lastGroupId, endOfTrack });
      this.emit('fetch-stream-complete', { requestId, lastGroupId, endOfTrack });
    });

    // A fill stream's indicators belong to its subscription, which has no such event
    this.objectRouter.setFetchGapCallback((requestId, kind, end) => {
      if (!this.fillStreams.has(requestId)) {
        this.emit('fetch-gap', { requestId, kind, end } as FetchGapEvent);
      }
    });

    // Set up forward state change listener to emit events for MediaSession
    this.publicationManager.onForwardStateChange((trackAlias, forward) => {
      // Objects omitted while paused still exist, so the open subgroup stream
      // must be reset, not FINed (d22 §11.3.2, d18 §11.4.3).
      if (this.isDraft18 && forward === 0) {
        void this.resetPublicationStream(
          trackAlias.toString(),
          StreamResetErrorCodeDraft18.CANCELLED,
          'subscription paused',
        ).catch(() => {});
      }
      this.emit('forward-state-change', { trackAlias, forward });
    });

    log.debug('MOQTSession created', {
      isDraft18: this.isDraft18,
      isDraft16: this.isDraft16,
      version: Version[this.codec.version],
      useWorker: this.useWorker,
    });
  }

  /**
   * Set authorization token to include in CLIENT_SETUP.
   * Must be called before setup().
   */
  setAuthToken(token: string, tokenType?: number): void {
    this.authToken = token;
    if (tokenType !== undefined) this.authTokenType = tokenType;
  }

  /**
   * Connect to relay (worker mode only)
   *
   * In main thread mode, the transport is already connected.
   * In worker mode, this establishes the WebTransport connection via the worker.
   *
   * @param url - WebTransport URL (required for worker mode)
   */
  async connect(url: string): Promise<void> {
    if (!this.useWorker) {
      throw new Error('connect() is only for worker mode. For main thread mode, connect the transport before creating the session.');
    }

    if (!this.transportWorker || !this.workerConfig) {
      throw new Error('Worker not initialized');
    }

    log.info('Connecting via worker', { url });

    await this.transportWorker.connect({
      url,
      draft: this._draft,
      serverCertificateHashes: this.workerConfig.serverCertificateHashes,
      connectionTimeout: this.workerConfig.connectionTimeout,
      debug: this.workerConfig.debug,
    });

    // Remember the URL so §3.6 migration can fall back to the previous URI
    // and so `migrate()` can find its target when GOAWAY.newSessionUri is empty.
    this._lastConnectUrl = url;

    log.info('Connected via worker');
  }

  /**
   * Get next request ID (handles draft-14/16/18 parity rules)
   * Draft-14: Increment by 1 (1, 2, 3, ...)
   * Draft-16+: Clients use even, increment by 2 (0, 2, 4, ...)
   */
  private getNextRequestId(): number {
    const id = this.nextRequestId;
    // MAX_REQUEST_ID was removed in draft-17: the draft-18 family has no cap.
    if (!this.isDraft18 && id >= this.maxRequestId) {
      throw new Error(
        `Session request-id cap reached (${this.maxRequestId}); peer has not raised MAX_REQUEST_ID`,
      );
    }
    this.nextRequestId += (this.isDraft16 || this.isDraft18) ? 2 : 1;
    return id;
  }

  /**
   * Advertised MAX_REQUEST_ID (draft-14/16 §6.3). Callers can read
   * this to size their own request queues.
   */
  get maxAdvertisedRequestId(): number {
    return this.maxRequestId;
  }

  // ===== Transport Abstraction Methods =====
  // These methods abstract transport operations for both main thread and worker modes

  /**
   * Send data on control stream (works in both modes)
   */
  private async doSendControl(data: Uint8Array): Promise<void> {
    this.idleTracker.markOutbound();
    if (this.useWorker) {
      this.transportWorker!.sendControl(data);
    } else {
      await this.transport!.sendControl(data);
    }
  }

  /**
   * Send datagram (works in both modes)
   */
  private async doSendDatagram(data: Uint8Array): Promise<void> {
    this.idleTracker.markOutbound();
    if (this.useWorker) {
      this.transportWorker!.sendDatagram(data);
    } else {
      await this.transport!.sendDatagram(data);
    }
  }

  /**
   * Create unidirectional stream (works in both modes)
   * @returns Writer for main thread mode, streamId for worker mode
   */
  /**
   * Draft-18 §7 — derive a WebTransport `sendOrder` for outgoing subgroup
   * streams by combining the publisher priority with the subscriber-side
   * hints cached on the publication (from SUBSCRIBE §10.2 or REQUEST_UPDATE
   * §10.9.1). Returns `undefined` when the session is not running draft-18
   * so callers can skip the option entirely on older sessions.
   */
  private deriveSendOrder(
    trackAlias: bigint,
    publisherPriority: number | undefined,
    groupId: number,
  ): number | undefined {
    if (!this.isDraft18) return undefined;
    const pub = this.publicationManager.get(trackAlias);
    const subP = pub?.subscriberPriority ?? 128;
    const go = pub?.subscriberGroupOrder ?? GroupOrder.ASCENDING;
    const pubP = publisherPriority ?? pub?.priority ?? 128;
    return computeSendOrder(subP, pubP, go, groupId);
  }

  /**
   * Open a subgroup data stream for `trackAlias` and count it toward the
   * publication's PUBLISH_DONE Stream Count (§9.9).
   */
  private async openSubgroupStream(
    trackAlias: bigint,
    opts?: { sendOrder?: number }
  ): Promise<{ writer?: WritableStreamDefaultWriter<Uint8Array>; streamId?: number }> {
    const streamInfo = await this.doCreateStream(opts);
    const pub = this.publicationManager.get(trackAlias);
    if (pub) {
      pub.streamsOpened = (pub.streamsOpened ?? 0) + 1;
    }
    return streamInfo;
  }

  private async doCreateStream(
    opts?: { sendOrder?: number }
  ): Promise<{ writer?: WritableStreamDefaultWriter<Uint8Array>; streamId?: number }> {
    // B3 SEC: gate outbound stream creation. Prevents unbounded stream
    // allocation from a runaway loop (or a peer that induces us to open one
    // publisher stream per SUBSCRIBE).
    this.enforceResourceLimit('streams', this.openStreamCount, this.maxOpenStreams);
    this.openStreamCount++;
    try {
      if (this.useWorker) {
        const streamId = await this.transportWorker!.createStream(opts);
        return { streamId };
      } else {
        const stream = await this.transport!.createUnidirectionalStream(opts);
        const writer = stream.getWriter();
        return { writer };
      }
    } catch (err) {
      // Rollback the counter increment if the underlying transport rejected
      // the create — we never actually held a stream open.
      this.openStreamCount = Math.max(0, this.openStreamCount - 1);
      throw err;
    }
  }

  /** B3 SEC: decrement the open-stream counter. Called from doCloseStream and
   * from close paths (video GOP close, publication cleanup) that end a stream
   * without going through doCloseStream. Idempotent-ish: floors at zero. */
  private decrementOpenStreamCount(): void {
    this.openStreamCount = Math.max(0, this.openStreamCount - 1);
  }

  /**
   * Write to stream (works in both modes)
   */
  private async doWriteStream(
    streamInfo: { writer?: WritableStreamDefaultWriter<Uint8Array>; streamId?: number },
    data: Uint8Array,
    close = false
  ): Promise<void> {
    if (this.useWorker && streamInfo.streamId !== undefined) {
      this.transportWorker!.writeStream(streamInfo.streamId, data, close);
    } else if (streamInfo.writer) {
      await streamInfo.writer.write(data);
      if (close) {
        await streamInfo.writer.close();
      }
    }
  }

  /**
   * Close stream (works in both modes)
   */
  private async doCloseStream(
    streamInfo: { writer?: WritableStreamDefaultWriter<Uint8Array>; streamId?: number }
  ): Promise<void> {
    try {
      if (this.useWorker && streamInfo.streamId !== undefined) {
        this.transportWorker!.closeStream(streamInfo.streamId);
      } else if (streamInfo.writer) {
        await streamInfo.writer.close();
      }
    } finally {
      // B3 SEC: pair with doCreateStream increment.
      this.decrementOpenStreamCount();
    }
  }

  /**
   * Set up handlers for main thread transport mode
   */
  private setupTransportHandlers(): void {
    if (!this.transport) return;

    if (this.isDraft18) {
      // Draft-18: Setup messages come on separate setup stream event
      const setupCleanup = this.transport.on('setup-message', (data) => {
        this.handleSetupMessage(data);
      });
      this.transportCleanup.push(setupCleanup);
      this.transportCleanup.push(this.transport.on('setup-stream-ended', () => {
        this.handleControlStreamEnded();
      }));

      // Incoming bidi streams for server-initiated requests
      const bidiCleanup = this.transport.on('incoming-bidi-stream', (stream) => {
        log.info('Received incoming-bidi-stream event from transport');
        this.handleIncomingBidiStream(stream);
      });
      this.transportCleanup.push(bidiCleanup);
    } else {
      // Draft-14/16: Control messages come on control stream
      const controlCleanup = this.transport.on('control-message', (data) => {
        this.handleControlMessage(data);
      });
      this.transportCleanup.push(controlCleanup);
    }

    // Set up datagram handler
    const datagramCleanup = this.transport.on('datagram', (data) => {
      this.idleTracker.markInbound();
      this.objectRouter.handleDatagram(data);
    });
    this.transportCleanup.push(datagramCleanup);

    // Set up unidirectional stream handler
    const streamCleanup = this.transport.on('unidirectional-stream', (stream) => {
      log.info('Received unidirectional-stream event from transport');
      this.objectRouter.handleIncomingStream(stream);
    });
    this.transportCleanup.push(streamCleanup);
    log.info('Unidirectional stream handler registered');

    // Set up error handler
    const errorCleanup = this.transport.on('error', (err) => {
      log.error('Transport error', err);
      this.handleError(err);
    });
    this.transportCleanup.push(errorCleanup);
    // NOTE: the `'closed'` handler is registered in the constructor so that
    // peer-close events are surfaced even before `setup()` runs.
  }

  /**
   * Set up handlers for worker transport mode
   */
  private setupWorkerHandlers(): void {
    if (!this.transportWorker) return;

    if (this.isDraft18) {
      // Draft-18: Setup messages come on dedicated setup stream
      this.transportWorker.on('setup-message', ({ data }) => {
        this.handleSetupMessage(data);
      });
      this.transportWorker.on('setup-stream-ended', () => {
        this.handleControlStreamEnded();
      });

      // Draft-18: Incoming bidi streams for server-initiated requests
      this.transportWorker.on('incoming-bidi-stream', ({ streamId }) => {
        log.info('Received incoming-bidi-stream from worker', { streamId });
        this.handleWorkerIncomingBidiStream(streamId);
      });
    } else {
      // Draft-14/16: Control messages from worker
      this.transportWorker.on('control-message', ({ data }) => {
        this.handleControlMessage(data);
      });
    }

    // Datagrams from worker
    this.transportWorker.on('datagram', ({ data }) => {
      this.idleTracker.markInbound();
      this.objectRouter.handleDatagram(data);
    });

    // Incoming streams from worker - need to handle differently
    // Worker sends stream data as events, not as ReadableStream
    this.transportWorker.on('incoming-stream', ({ streamId }) => {
      log.info('Received incoming-stream event from worker', { streamId });
      this.handleWorkerIncomingStream(streamId);
    });

    // Stream data from worker
    this.transportWorker.on('stream-data', ({ streamId, data }) => {
      this.handleWorkerStreamData(streamId, data);
    });

    // Bidi stream data (for SUBSCRIBE_NAMESPACE responses)
    this.transportWorker.on('bidi-stream-data', ({ streamId, data }) => {
      this.handleWorkerBidiStreamData(streamId, data);
    });

    // Peer STOP_SENDING on one of our request streams
    this.transportWorker.on('stream-send-stopped', ({ streamId }) => {
      this.handleWorkerSendStopped(streamId);
    });

    // Stream closed
    this.transportWorker.on('stream-closed', ({ streamId }) => {
      this.handleWorkerStreamClosed(streamId);
    });

    // Peer RESET_STREAM on an incoming data stream
    this.transportWorker.on('stream-reset', ({ streamId, code, message }) => {
      this.handleWorkerStreamReset(streamId, code, message);
    });

    // Error handler
    this.transportWorker.on('error', ({ message }) => {
      console.error('[MOQT] Worker transport error:', message);
      log.error('Worker transport error', { message });
      this.handleError(new Error(message));
    });

    // Disconnection handler.
    // Worker surfaces the WebTransport close info (closeCode, reason, remote)
    // so we can emit a draft-18 §15.10.1 typed session-terminated event when
    // the peer initiated the close. We only escalate to `handleError` when the
    // close was remote AND carried a non-zero SessionErrorCode.
    this.transportWorker.on('disconnected', ({ reason, closeCode, remote }) => {
      console.warn('[MOQT] Worker transport disconnected:', reason, 'code:', closeCode, 'remote:', remote);
      log.warn('Worker transport disconnected', { reason, closeCode, remote });
      this.handleTransportClosed({
        closeCode: closeCode ?? 0,
        reason: reason ?? '',
        remote: remote ?? false,
      });
    });

    log.info('Worker event handlers registered');
  }

  // Worker stream handling - accumulates stream data and processes when complete
  private workerStreamBuffers = new Map<number, Uint8Array[]>();

  /**
   * Handle new incoming stream from worker
   */
  private handleWorkerIncomingStream(streamId: number): void {
    // Initialize buffer for this stream
    this.workerStreamBuffers.set(streamId, []);
  }

  /**
   * Handle stream data chunk from worker
   */
  private handleWorkerStreamData(streamId: number, data: Uint8Array): void {
    const buffer = this.workerStreamBuffers.get(streamId);
    if (buffer) {
      buffer.push(data);
      // Process incrementally - create a ReadableStream-like interface for objectRouter
      this.processWorkerStreamData(streamId);
    }
  }

  /**
   * Handle stream closed from worker
   */
  private handleWorkerStreamClosed(streamId: number): void {
    this.workerStreamBuffers.delete(streamId);
    // Close the ReadableStream controller so object-router gets done=true
    const reader = this.workerStreamReaders.get(streamId);
    if (reader) {
      try { reader.controller.close(); } catch { /* already closed */ }
    }
    this.workerStreamReaders.delete(streamId);
    this.bidiStreamChunks.delete(streamId);
    // Close any pending incoming bidi stream readable controller
    const controller = this.incomingBidiControllers.get(streamId);
    if (controller) {
      try { controller.close(); } catch { /* already closed */ }
      this.incomingBidiControllers.delete(streamId);
    }
  }

  /**
   * Handle a peer reset of an incoming data stream: fail the router's read the
   * way WebTransport does, with the reset code on the error.
   */
  private handleWorkerStreamReset(streamId: number, code?: number, message?: string): void {
    this.workerStreamBuffers.delete(streamId);
    const reader = this.workerStreamReaders.get(streamId);
    this.workerStreamReaders.delete(streamId);
    reader?.controller.error(Object.assign(new Error(message ?? 'Received RESET_STREAM'), { streamErrorCode: code }));
  }

  /** Controllers for bidi streams (incoming and outgoing request streams) */
  private incomingBidiControllers = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
  /** Worker mode: what to do when the worker reports STOP_SENDING on a request stream. */
  private sendStoppedHandlers = new Map<number, () => void>();

  /**
   * Long-lived per-request bidi stream (draft-18 §3.3, §10.9). Keys are the
   * 62-bit varint request ID; kept as bigint so peer-supplied values above
   * `Number.MAX_SAFE_INTEGER` (2^53-1) index correctly.
   */
  private activeRequestStreams = new Map<bigint, Draft18RequestStream>();

  /** The requests we sent that still have a stream, by Request ID. */
  private outgoingRequests = new Map<bigint, OutgoingRequest>();

  /**
   * Open a new per-request bidi stream, write the initial request bytes, and
   * return a handle that supports sending more messages (e.g. REQUEST_UPDATE)
   * and reading successive response messages on the same stream.
   */
  private async openRequestStream(
    requestId: bigint,
    initialEncoded: Uint8Array,
    kind: OutgoingRequestKind,
  ): Promise<Draft18RequestStream> {
    const existing = this.activeRequestStreams.get(requestId);
    if (existing) {
      throw new Error(`Request stream already open for requestId=${requestId.toString()}`);
    }

    let stream: Draft18RequestStream;
    if (this.useWorker && this.transportWorker) {
      const streamId = await this.transportWorker.createBidiStream();
      const readable = new ReadableStream<Uint8Array>({
        start: (controller) => {
          this.incomingBidiControllers.set(streamId, controller);
        },
      });
      const worker = this.transportWorker;
      stream = new Draft18RequestStream(
        this.codec,
        readable,
        (data, closeAfter) => {
          worker.writeStream(streamId, data, closeAfter);
        },
        () => {
          try { worker.closeStream(streamId); } catch { /* ignore */ }
          this.incomingBidiControllers.delete(streamId);
          this.sendStoppedHandlers.delete(streamId);
        },
        (code) => {
          try { worker.abortStream(streamId, code); } catch { /* ignore */ }
          this.incomingBidiControllers.delete(streamId);
          this.sendStoppedHandlers.delete(streamId);
        }
      );
      this.sendStoppedHandlers.set(streamId, () => {
        void this.handlePeerCancel(requestId, stream);
      });
    } else if (this.transport) {
      const { readable, writable } = await this.transport.createRequestStream();
      const writer = writable.getWriter();
      stream = new Draft18RequestStream(
        this.codec,
        readable,
        async (data, closeAfter) => {
          await writer.write(data);
          if (closeAfter) {
            await writer.close();
          }
        },
        async () => {
          try { await writer.close(); } catch { /* already closed */ }
          try { writer.releaseLock(); } catch { /* ignore */ }
        },
        async (code) => {
          try { await writer.abort(streamResetReason(code)); } catch { /* already closed */ }
        }
      );
      // The peer's STOP_SENDING rejects `closed` (draft-22 §3.1).
      writer.closed.catch(() => this.handlePeerCancel(requestId, stream));
    } else {
      throw new Error('No transport available');
    }

    this.activeRequestStreams.set(requestId, stream);
    this.outgoingRequests.set(requestId, { kind, answered: false, announced: new Set() });
    await stream.write(initialEncoded);
    return stream;
  }

  /**
   * Close and forget a per-request bidi stream.
   */
  private async closeRequestStream(requestId: bigint): Promise<void> {
    const stream = this.activeRequestStreams.get(requestId);
    if (!stream) return;
    this.activeRequestStreams.delete(requestId);
    this.outgoingRequests.delete(requestId);
    // Nothing more can arrive for the request once its stream is gone
    this.incomingRequestKinds.delete(requestId);
    this.goAwayStreams.delete(requestId);
    this.failPendingUpdates(requestId);
    await stream.close();
  }

  /**
   * The peer sent STOP_SENDING on our send side: it cancelled the request
   * (draft-22 §3.1, §6.4.2.3). End it like a reset, and cancel the receive
   * side too. Ignored for a stream we already closed or aborted ourselves.
   */
  private async handlePeerCancel(requestId: bigint, stream: Draft18RequestStream): Promise<void> {
    if (this.activeRequestStreams.get(requestId) !== stream) {
      return;
    }
    log.info('Peer sent STOP_SENDING', { requestId: requestId.toString() });
    this.endRequest(requestId);
    await this.abortRequestStream(requestId);
  }

  /**
   * Cancel and forget a per-request bidi stream: RESET_STREAM the send side
   * and STOP_SENDING the receive side (draft-22 §6.4.2.3, draft-18 §3.3.2).
   */
  private async abortRequestStream(requestId: bigint): Promise<void> {
    const stream = this.activeRequestStreams.get(requestId);
    if (!stream) return;
    this.activeRequestStreams.delete(requestId);
    this.outgoingRequests.delete(requestId);
    // Nothing more can arrive for the request once its stream is gone
    this.incomingRequestKinds.delete(requestId);
    this.goAwayStreams.delete(requestId);
    this.failPendingUpdates(requestId);
    await stream.abort(StreamResetErrorCodeDraft18.CANCELLED);
  }

  /** Reject every REQUEST_UPDATE still waiting on a request stream that is gone. */
  private failPendingUpdates(requestId: bigint): void {
    const pending = this.pendingRequestUpdates.get(requestId);
    this.pendingRequestUpdates.delete(requestId);
    for (const update of pending ?? []) {
      update.reject(new Error(`Request stream closed for requestId=${requestId.toString()}`));
    }
  }

  /**
   * Send an initial request on a new bidi stream and wait for its first
   * response message. The stream is registered under `requestId` and stays
   * open so REQUEST_UPDATE can be sent on it later, and a reader keeps
   * dispatching its later messages; call `closeRequestStream(requestId)` when
   * the request is terminated.
   */
  private async sendRequestAndWaitResponse(
    encoded: Uint8Array,
    requestId: bigint,
    kind: OutgoingRequestKind,
  ): Promise<ControlMessageDraft18> {
    const stream = await this.openRequestStream(requestId, encoded, kind);
    try {
      const response = await stream.readMessage();
      if (!this.acceptFirstResponse(requestId, response)) {
        throw new Error(`Unexpected first response, message type ${response.type}`);
      }
      // §6.4.2.3: a REQUEST_ERROR ends the request; anything else may be
      // followed by more messages (PUBLISH_DONE, REQUEST_OK, ...).
      if (response.type !== MessageTypeDraft18.REQUEST_ERROR) {
        void this.readRequestStream(requestId, stream);
      }
      return response;
    } catch (err) {
      // Failed to read the first response — the stream is unusable, drop it.
      this.closeOnFatalDecode(err);
      await this.closeRequestStream(requestId);
      throw err;
    }
  }

  /**
   * Check the first message on the stream of a request we sent. Only the
   * request's own response or a REQUEST_ERROR may come first; anything else
   * closes the session (draft-22 §3.6, §4.2; draft-18 §10.18, §10.19).
   * Returns whether the message was acceptable.
   */
  private acceptFirstResponse(requestId: bigint, response: ControlMessageDraft18): boolean {
    const request = this.outgoingRequests.get(requestId);
    if (!request) {
      return true;
    }

    request.answered = true;
    if (response.type === MessageTypeDraft18.REQUEST_ERROR) {
      return this.acceptRedirect(response as RequestErrorMessageDraft18, request.kind);
    }
    if (!this.acceptOkProperties(response, request.kind)) {
      return false;
    }
    if (response.type === successResponseType(request.kind, this._draft)) {
      return true;
    }

    const reason = `Message type ${response.type} cannot answer a ${request.kind} request`;
    void this.close({ code: terminationCodeFor('unexpected-message', this._draft), reason }).catch(() => {});

    return false;
  }

  /**
   * The single reader of a request stream after its first message
   * (draft-22 §6.4.2, draft-18 §3.3), for requests we sent and requests we
   * accepted. Decodes every later message and dispatches it.
   *
   * A reset from the peer cancels the request. A FIN only means the peer
   * sends no more (draft-22 §6.4.2.2): we answer it with our own FIN, unless
   * we still owe PUBLISH_DONE on this stream.
   */
  private async readRequestStream(requestId: bigint, stream: Draft18RequestStream): Promise<void> {
    while (this.activeRequestStreams.get(requestId) === stream) {
      let message: ControlMessageDraft18;
      try {
        message = await stream.readMessage();
      } catch (err) {
        // A local close or abort removed the stream first; nothing to tear down.
        if (this.activeRequestStreams.get(requestId) !== stream) {
          return;
        }
        log.info('Request stream ended', { requestId: requestId.toString(), reason: (err as Error).message });
        if (this.closeOnFatalDecode(err)) {
          return;
        }
        if (!(err instanceof RequestStreamEnded)) {
          // §14 grease: an unknown Stream Reset code reads as INTERNAL_ERROR
          const code = (err as { streamErrorCode?: number } | null)?.streamErrorCode;
          this.endRequest(requestId, 'Request stream reset',
            typeof code === 'number' ? normalizeStreamResetErrorCode(code) : undefined);
          await this.closeRequestStream(requestId);
          return;
        }
        this.endNamespaceSubscription(requestId);
        this.failSubscription(requestId, 'Request stream closed before PUBLISH_DONE');
        if (this.publicationManager.getByRequestId(requestId) === undefined) {
          await this.closeRequestStream(requestId);
        }
        return;
      }

      // The request ended while the read was pending (e.g. the peer's
      // STOP_SENDING aborted it): a message the peer sent before that, such
      // as a PUBLISH_DONE, is no longer for any request. Dispatching it would
      // fail the allow-list and close the whole session.
      if (this.activeRequestStreams.get(requestId) !== stream) {
        log.debug('Dropping message on an ended request', { requestId: requestId.toString(), type: message.type });
        return;
      }

      try {
        await this.dispatchStreamMessage(requestId, message);
      } catch (err) {
        log.error('Error handling request stream message', { requestId: requestId.toString(), error: (err as Error).message });
      }
    }
  }

  /**
   * A message that breaks the framing or syntax rules is a protocol violation
   * (draft-22 §9, draft-18 §10); a malformed or unusable Authorization Token
   * has its own session error (§8.9). Close the session and return whether
   * `err` was one. A Range Filter the receiver refuses is answered per request
   * (INVALID_FILTER), not fatal.
   */
  private closeOnFatalDecode(err: unknown): boolean {
    if (!(err instanceof Draft18CodecError) || isIncompleteDecode(err) || err.code === INVALID_FILTER_CODE) {
      return false;
    }
    // Draft-23 §12.2 closes with the code for the rule broken; earlier drafts
    // with PROTOCOL_VIOLATION (see violation.ts)
    const code = FATAL_DECODE_CODES.get(err.code)
      ?? terminationCodeFor(violationOf(err) ?? 'protocol-violation', this._draft);
    void this.close({ code, reason: err.message }).catch(() => {});

    return true;
  }

  /**
   * Drop the publisher-side state of a request the peer cancelled, so
   * delivery for it stops: its publication and, for an accepted PUBLISH,
   * the subscription it created.
   */
  private endRequest(requestId: bigint, reason = 'Request stream cancelled', resetCode?: number): void {
    const publication = this.publicationManager.getByRequestId(requestId);
    if (publication) {
      // The publisher resets every open stream of a cancelled subscription (d22 §3.1.2, §11.3.2)
      void this.resetPublicationStream(
        publication.trackAlias.toString(),
        StreamResetErrorCodeDraft18.CANCELLED,
        'subscription cancelled',
      ).catch(() => {});
      this.publicationManager.remove(publication.trackAlias);
      this.emit('subscription-cancelled', { requestId, trackAlias: publication.trackAlias } as SubscriptionCancelledEvent);
    }
    for (const info of this.announcedNamespaces.values()) {
      info.subscribers.delete(requestId);
    }
    this.failSubscription(requestId, reason);
    this.failFetch(requestId, reason);
    this.incomingRequestKinds.delete(requestId);
    this.goAwayStreams.delete(requestId);
    this.endNamespaceSubscription(requestId, resetCode);
  }

  /**
   * The peer cancelled a FETCH we sent by resetting its request stream
   * (draft-22 §3.2.4, §6.4.2.3): stop its data stream, forget it and report
   * it as failed. A FIN is not a cancel; the data stream ends the FETCH.
   */
  private failFetch(requestId: bigint, reason: string): void {
    if (this.outgoingRequests.get(requestId)?.kind !== 'fetch' || !this.activeFetches.delete(requestId)) {
      return;
    }

    this.objectRouter.cancelFetchStream(requestId);
    this.fetchStreamBuffers.delete(requestId);
    this.objectRouter.clearFetchGroupOrder(requestId);
    this.emit('fetch-error', {
      requestId,
      errorCode: RequestErrorCodeDraft18.INTERNAL_ERROR,
      reason,
    } as FetchErrorEvent);
  }

  /**
   * The peer ended the stream of a namespace we announced, by FIN or reset,
   * so the announcement is withdrawn (draft-22 §4.1, draft-18 §6.2). Forget
   * it, as `cancelAnnounce` does, and report it as ended.
   */
  private endAnnouncement(requestId: bigint, resetCode?: number): void {
    const info = [...this.announcedNamespaces.values()].find((announced) => announced.requestId === requestId);
    if (!info) {
      return;
    }

    this.announcedNamespaces.delete(namespaceKey(info.namespace));
    this.publicationManager.forgetUnder(info.namespace);
    void this.notifyNamespace(info.namespace, NamespaceChange.WITHDRAWN).catch(() => {});
    const expired = resetCode === StreamResetErrorCodeDraft18.EXPIRED_AUTH_TOKEN;
    this.emit('namespace-error', {
      kind: 'publish-namespace',
      namespace: info.namespace,
      errorCode: RequestErrorCodeDraft18.INTERNAL_ERROR,
      reasonPhrase: expired ? 'The authorization token expired' : 'Announcement ended by the peer',
      requestId,
      resetCode,
    });
  }

  /**
   * Track Properties are only populated in a TRACK_STATUS_OK (and, from
   * draft-23, the REQUEST_OK answering a FETCH); in any other REQUEST_OK they
   * close the session (draft-23 §9.3 with INVALID_FIELD, draft-22 §9.3,
   * draft-18 §10.5). Returns whether the message was fine.
   */
  private acceptOkProperties(response: ControlMessageDraft18, kind: OutgoingRequestKind | 'update'): boolean {
    const hasProperties = response.type === MessageTypeDraft18.REQUEST_OK
      && (response as RequestOkMessageDraft18).trackProperties !== undefined;
    if (!hasProperties || kind === 'track-status' || (kind === 'fetch' && this.isDraft23)) {
      return true;
    }

    const reason = `REQUEST_OK for a ${kind} request has Track Properties`;
    void this.close({ code: terminationCodeFor('invalid-field', this._draft), reason }).catch(() => {});

    return false;
  }

  /**
   * A Redirect for a namespace-scoped request names no Track, so a Track Name
   * in it closes the session (draft-22 §9.4.1). Returns whether it was fine.
   */
  private acceptRedirect(error: RequestErrorMessageDraft18, kind: OutgoingRequestKind): boolean {
    const isNamespaceScoped = kind === 'subscribe-namespace' || kind === 'publish-namespace' || kind === 'subscribe-tracks';
    if (!isNamespaceScoped || !error.redirect?.trackName) {
      return true;
    }

    // Draft-23 §9.4.2.1: INVALID_FIELD
    const reason = `Redirect for a ${kind} request names Track ${error.redirect.trackName}`;
    void this.close({ code: terminationCodeFor('invalid-field', this._draft), reason }).catch(() => {});

    return false;
  }

  /**
   * The stream of a subscription we hold ended, by FIN before PUBLISH_DONE or
   * by reset, so the request failed (draft-22 §3.1.2, §6.4.2.2). Drop the
   * subscription and report it as ended.
   */
  private failSubscription(
    requestId: bigint,
    reason: string,
    statusCode: PublishDoneErrorCodeDraft18 = PublishDoneErrorCodeDraft18.INTERNAL_ERROR,
  ): void {
    const subscription = this.subscriptionManager.findByRequestId(requestId);
    if (!subscription) {
      return;
    }

    this.deleteSubscriptionState(subscription);
    log.warn('Subscription failed', { requestId: requestId.toString(), reason });
    this.emit('publish-done', {
      requestId,
      subscriptionId: subscription.subscriptionId,
      finalGroupId: 0,
      finalObjectId: 0,
      statusCode,
      reasonPhrase: reason,
    } as PublishDoneEvent);
  }

  /**
   * Cancel the subscription or fetch whose Track a received Object made
   * malformed (draft-22 §12.1): cancel its request stream and tell the
   * application, as PUBLISH_DONE or a FETCH error with MALFORMED_TRACK.
   */
  private async cancelMalformedTrack(target: MalformedTrackTarget, reason = 'Malformed Track'): Promise<void> {
    if (target.fetchRequestId !== undefined) {
      const requestId = target.fetchRequestId;
      this.activeFetches.delete(requestId);
      this.objectRouter.clearFetchGroupOrder(requestId);
      await this.abortRequestStream(requestId);
      this.emit('fetch-error', {
        requestId,
        errorCode: RequestErrorCodeDraft18.MALFORMED_TRACK,
        reason,
      } as FetchErrorEvent);
      return;
    }

    const subscription = target.trackAlias === undefined ? undefined : this.subscriptionManager.getByAlias(target.trackAlias);
    if (!subscription) {
      return;
    }

    await this.abortRequestStream(subscription.requestId);
    this.failSubscription(subscription.requestId, reason, PublishDoneErrorCodeDraft18.MALFORMED_TRACK);
  }

  /**
   * A publisher's Track Alias must not already name a different Track with an
   * Established subscription; if it does the session closes with
   * DUPLICATE_TRACK_ALIAS (draft-22 §3.1.3, draft-18 §11.1). Subscriptions to
   * the same Track may share one. Returns whether the alias is acceptable.
   */
  private acceptTrackAlias(
    trackAlias: bigint,
    namespace: string[],
    trackName: string,
    ownSubscriptionId?: number,
  ): boolean {
    const fullName = JSON.stringify([...namespace, trackName]);
    const clash = this.subscriptionManager.getAllByAlias(trackAlias).find((other) => (
      other.subscriptionId !== ownSubscriptionId
      && JSON.stringify([...other.namespace, other.trackName]) !== fullName
    ));
    if (!clash) {
      return true;
    }

    const reason = `Track Alias ${trackAlias.toString()} already names another track`;
    log.error(reason);
    void this.close({ code: SessionErrorCodeDraft18.DUPLICATE_TRACK_ALIAS, reason }).catch(() => {});

    return false;
  }

  /**
   * A SUBSCRIBE_NAMESPACE or SUBSCRIBE_TRACKS response stream ended by FIN or
   * reset: treat each active namespace as done and forget the subscription
   * (draft-22 §4.2.2, draft-18 §10.18). A stream that never got a response
   * failed the request. The stream of a PUBLISH_NAMESPACE withdraws it.
   */
  private endNamespaceSubscription(requestId: bigint, resetCode?: number): void {
    this.incomingNamespaces.remove(requestId);
    this.incomingTrackSubs.remove(requestId);
    const request = this.outgoingRequests.get(requestId);
    if (request?.kind === 'publish-namespace') {
      this.endAnnouncement(requestId, resetCode);
      return;
    }
    const subscriptionId = this.namespaceSubscriptionByRequestId.get(requestId);
    const isNamespaceSubscription = request?.kind === 'subscribe-namespace' || request?.kind === 'subscribe-tracks';
    if (!isNamespaceSubscription || subscriptionId === undefined) {
      return;
    }

    const subscription = this.namespaceSubscriptions.get(subscriptionId);
    this.namespaceSubscriptionByRequestId.delete(requestId);
    this.namespaceSubscriptions.delete(subscriptionId);
    if (!request.answered) {
      this.emit('namespace-error', {
        kind: 'subscribe-namespace',
        namespace: subscription?.namespacePrefix ?? [],
        errorCode: RequestErrorCodeDraft18.INTERNAL_ERROR,
        reasonPhrase: 'Stream ended before a response',
        requestId: Number(requestId),
      });
      return;
    }

    for (const key of request.announced) {
      this.emit('namespace-done', {
        namespaceSubscriptionId: subscriptionId,
        namespace: [...(subscription?.namespacePrefix ?? []), ...(JSON.parse(key) as string[])],
      });
    }
    request.announced.clear();
  }

  /**
   * Route a message that follows the first message on a request stream. The
   * stream's Request ID stands in for any ID the message lacks or, for a
   * REQUEST_UPDATE, for its own new ID.
   */
  private async dispatchStreamMessage(requestId: bigint, message: ControlMessageDraft18): Promise<void> {
    // Only the messages this request and our role allow (draft-22 Table 5, §9.5, §9.10)
    const request = this.outgoingRequests.get(requestId);
    const allowed = request
      ? INBOUND_ON_OUR_REQUEST.get(request.kind)
      : INBOUND_ON_PEER_REQUEST.get(this.incomingRequestKinds.get(requestId) ?? 'unknown');
    // Draft-23 §9.2 (#1966): only the receiver of a request sends GOAWAY on its stream
    if (!request && message.type === GOAWAY && this.isDraft23) {
      this.closeForViolation('protocol-violation', `GOAWAY from the sender of request ${requestId.toString()}`);
      return;
    }
    if (!allowed?.has(message.type)) {
      // Draft-23 §9.10: a publisher that receives PUBLISH_STATE_NOTIFY closes with ROLE_VIOLATION
      const weArePublisher = request ? request.kind === 'publish' : this.incomingRequestKinds.get(requestId) === 'subscribe';
      if ((message.type as number) === MessageTypeDraft22.PUBLISH_STATE_NOTIFY && weArePublisher) {
        this.closeForViolation('role-violation', `PUBLISH_STATE_NOTIFY sent to the publisher of request ${requestId.toString()}`);
        return;
      }
      this.closeForUnexpectedMessage(message, `request ${requestId.toString()}`);
      return;
    }

    // A SUBSCRIBE_NAMESPACE stream is read from the start, so its first
    // message is checked here (draft-22 §4.2).
    const isFirstResponse = request !== undefined && !request.answered;
    if (isFirstResponse && !this.acceptFirstResponse(requestId, message)) {
      return;
    }

    switch (message.type) {
      case MessageTypeDraft18.REQUEST_UPDATE: {
        if (!this.acceptPeerRequestId(message.requestId)) {
          break;
        }
        try {
          assertNoTokenAlias(message);
        } catch (err) {
          this.closeOnFatalDecode(err);
          break;
        }
        const target = request?.kind ?? this.incomingRequestKinds.get(requestId) ?? 'unknown';
        const disallowed = disallowedUpdateParameter(message, target, this.isDraft22 ? 'draft-22' : 'draft-18');
        if (disallowed !== undefined) {
          const reason = `Parameter 0x${disallowed.toString(16)} cannot update a ${target} request`;
          log.error(reason);
          this.closeForViolation('invalid-parameter', reason);
          break;
        }

        // Draft-22 §9.5: exactly one REQUEST_OK or REQUEST_ERROR per update.
        // Ranges are over our MAX_FILTER_RANGES (§9.1.6), so the update is refused unapplied.
        if (this.exceedsOwnFilterRanges(message as RangeFilteredRequest)) {
          await this.refuseUpdate(requestId, RequestErrorCodeDraft22.INVALID_FILTER, 'Range filters not supported (MAX_FILTER_RANGES 0)');
          break;
        }

        // Draft-22 §9.5.2: the new prefix must not overlap another request of the same type
        const newPrefix = this.updatedPrefix(message as RequestUpdateMessageDraft18 | RequestUpdateMessageDraft22);
        if (newPrefix && this.prefixOverlaps(requestId, newPrefix)) {
          await this.refuseUpdate(requestId, RequestErrorCodeDraft18.PREFIX_OVERLAP, 'Prefix overlaps another request');
          break;
        }

        // Draft-18 §5.1.2: a range whose End Group is published has nothing to deliver
        const range = this.updatedRange(message as RequestUpdateMessageDraft18 | RequestUpdateMessageDraft22, requestId);
        if (!this.isDraft22 && range && endsBefore(range, this.largestOfRequest(requestId))) {
          await this.refuseUpdate(requestId, RequestErrorCodeDraft18.INVALID_RANGE, 'End Group is already published');
          break;
        }

        this.dispatchRequestUpdateDraft18(message as RequestUpdateMessageDraft18 | RequestUpdateMessageDraft22, requestId);
        await this.activeRequestStreams.get(requestId)?.write(this.codec.encodeControlMessage(this.updateOk(requestId)));
        await this.fillForUpdate(requestId, message as unknown as RequestUpdateMessageDraft22);
        if (newPrefix) {
          await this.applyPrefixUpdate(requestId, newPrefix);
        }
        break;
      }

      case MessageTypeDraft18.REQUEST_OK:
      case MessageTypeDraft18.REQUEST_ERROR:
        if (isFirstResponse) {
          this.settleNamespaceSubscription(requestId, message);
          break;
        }
        this.settleRequestUpdate(requestId, message);
        break;

      case MessageTypeDraft18.NAMESPACE:
        this.handleNamespaceMessage(requestId, message as NamespaceMessageDraft18);
        break;

      case MessageTypeDraft18.NAMESPACE_DONE:
        this.handleNamespaceDone(requestId, message as NamespaceDoneMessageDraft18);
        break;

      case MessageTypeDraft18.PUBLISH_DONE:
        this.handleIncomingPublishDoneDraft18({ ...(message as PublishDoneMessageDraft18), requestId });
        break;

      case MessageTypeDraft18.GOAWAY:
        this.handleIncomingGoAwayDraft18(message as GoAwayMessageDraft18, requestId);
        break;

      case MessageTypeDraft18.PUBLISH_BLOCKED:
        if (this.isDraft22) {
          this.handleIncomingPublishSkippedDraft22(message as unknown as PublishSkippedMessageDraft22, requestId);
        } else {
          this.handleIncomingPublishBlockedDraft18(message as PublishBlockedMessageDraft18, requestId);
        }
        break;

      case MessageTypeDraft22.PUBLISH_STATE_NOTIFY as unknown as MessageTypeDraft18:
        this.handleIncomingPublishStateNotifyDraft22(message as unknown as PublishStateNotifyMessageDraft22, requestId);
        break;

      default:
        log.warn('Unhandled message on request stream', { requestId: requestId.toString(), type: message.type });
    }
  }

  /** The Track Namespace Prefix a REQUEST_UPDATE sets (draft-22 §9.20.20), if it sets one */
  private updatedPrefix(update: RequestUpdateMessageDraft18 | RequestUpdateMessageDraft22): string[] | undefined {
    const bytes = update.parameters?.get(RequestParameterDraft18.TRACK_NAMESPACE_PREFIX);

    return bytes && decodeTrackNamespace(new Draft18BufferReader(bytes, 0));
  }

  /**
   * Draft-23 §9.19.21: a PUBLISH answering a SUBSCRIBE_TRACKS names it, for
   * a Track under its prefix that was not yet published for it (§9.5.2).
   */
  private claimSubscribeTracks(requestId: bigint | undefined, namespace: string[], trackName: string): bigint | undefined {
    if (requestId === undefined) {
      return undefined;
    }
    const claim = this.incomingTrackSubs.claimTrack(requestId, namespace, trackName);
    if (claim !== 'ok') {
      throw new Error(`Cannot PUBLISH ${namespace.join('/')}/${trackName} for SUBSCRIBE_TRACKS ${requestId}: ${claim}`);
    }

    return requestId;
  }

  /** The overlap space of the namespace request `requestId`: its own type's (draft-22 §9.5.2) */
  private subscriptionsOfKind(requestId: bigint): IncomingNamespaceSubscriptions | undefined {
    switch (this.incomingRequestKinds.get(requestId)) {
      case 'subscribe-namespace':
        return this.incomingNamespaces;
      case 'subscribe-tracks':
        return this.incomingTrackSubs;
      default:
        return undefined;
    }
  }

  /** Draft-23 allows overlapping namespace subscriptions (#2018): PREFIX_OVERLAP is gone */
  private prefixOverlaps(requestId: bigint, prefix: string[]): boolean {
    return !this.isDraft23 && this.subscriptionsOfKind(requestId)?.overlaps(prefix, requestId) === true;
  }

  /**
   * Switch a SUBSCRIBE_NAMESPACE or SUBSCRIBE_TRACKS to its updated prefix.
   * A SUBSCRIBE_NAMESPACE is told the namespaces the new prefix adds, as
   * suffixes relative to it (draft-22 §9.5.2). A SUBSCRIBE_TRACKS keeps the
   * subscriptions it already made.
   */
  private async applyPrefixUpdate(requestId: bigint, prefix: string[]): Promise<void> {
    const subscriptions = this.subscriptionsOfKind(requestId);
    subscriptions?.update(requestId, prefix);
    if (subscriptions !== this.incomingNamespaces) {
      return;
    }

    for (const info of this.announcedNamespaces.values()) {
      await this.notifyNamespace(info.namespace, NamespaceChange.ANNOUNCED);
    }
  }

  /** Refuse a REQUEST_UPDATE: REQUEST_ERROR, then the request ends (draft-22 §9.5.1, draft-18 §10.9.1) */
  private async refuseUpdate(requestId: bigint, errorCode: number, reasonPhrase: string): Promise<void> {
    const refusal: RequestErrorMessageDraft18 = { type: MessageTypeDraft18.REQUEST_ERROR, requestId, errorCode, reasonPhrase };
    await this.activeRequestStreams.get(requestId)?.write(this.codec.encodeControlMessage(refusal));
    await this.endRefusedRequest(requestId);
  }

  /** The Largest Object of the track the subscription `requestId` publishes */
  private largestOfRequest(requestId: bigint): Location | undefined {
    const publication = this.publicationManager.getByRequestId(requestId);

    return publication && this.publicationManager.largestOf(publication.namespace, publication.trackName);
  }

  /** The Locations a REQUEST_UPDATE selects, or undefined when it carries no filter (d22 §9.20.9, d18 §10.2.9) */
  private updatedRange(
    update: RequestUpdateMessageDraft18 | RequestUpdateMessageDraft22,
    requestId: bigint,
  ): LocationRange | undefined {
    const largest = this.largestOfRequest(requestId);
    if (this.isDraft22) {
      const { locationFilter } = update as RequestUpdateMessageDraft22;

      return locationFilter && resolveLocationFilter(locationFilter, largest);
    }

    const { filter, startLocation, endGroupDelta } = update as RequestUpdateMessageDraft18;

    return filter === undefined ? undefined : resolveSubscriptionFilter(filter, startLocation, endGroupDelta, largest);
  }

  /** FILL_PARAMETERS in a REQUEST_UPDATE of a subscription we publish (draft-22 §3.4.1) */
  private async fillForUpdate(requestId: bigint, update: RequestUpdateMessageDraft22): Promise<void> {
    const publication = this.publicationManager.getByRequestId(requestId);
    if (!this.isDraft22 || !update.fill || !publication || this.incomingRequestKinds.get(requestId) !== 'subscribe') {
      return;
    }

    await this.openFillStream(update.requestId, publication, update.fill);
  }

  /**
   * The REQUEST_OK for a REQUEST_UPDATE of the request on stream `requestId`.
   * It carries LARGEST_OBJECT for a subscription once Objects were published
   * (draft-22 §9.20.17).
   */
  private updateOk(requestId: bigint): RequestOkMessageDraft18 {
    const publication = this.publicationManager.getByRequestId(requestId);

    return {
      type: MessageTypeDraft18.REQUEST_OK,
      requestId,
      largestLocation: publication && this.publicationManager.largestOf(publication.namespace, publication.trackName),
    };
  }

  /**
   * A REQUEST_UPDATE we refused also ends the request it updates: a
   * subscription we publish ends with PUBLISH_DONE UPDATE_FAILED, and a
   * namespace request's stream is closed (draft-22 §9.5.1).
   */
  private async endRefusedRequest(requestId: bigint): Promise<void> {
    const publication = this.publicationManager.getByRequestId(requestId);
    if (this.incomingRequestKinds.get(requestId) === 'subscribe') {
      await this.sendPublishDone(
        requestId,
        Number(publication?.latestGroup ?? 0n),
        Number(publication?.latestObject ?? 0n),
        'REQUEST_UPDATE refused',
        PublishDoneErrorCodeDraft18.UPDATE_FAILED,
      );
    } else if (this.incomingRequestKinds.has(requestId)) {
      await this.closeRequestStream(requestId);
    }
    this.endRequest(requestId);
  }

  /** The response to our SUBSCRIBE_NAMESPACE (draft-22 §4.2). */
  private settleNamespaceSubscription(requestId: bigint, response: ControlMessageDraft18): void {
    const subscriptionId = this.namespaceSubscriptionByRequestId.get(requestId);
    const subscription = subscriptionId !== undefined ? this.namespaceSubscriptions.get(subscriptionId) : undefined;
    if (response.type !== MessageTypeDraft18.REQUEST_ERROR) {
      const expires = (response as RequestOkMessageDraft18).expires;
      log.info('Namespace subscription accepted', { subscriptionId, requestId: requestId.toString() });
      this.emit('request-ok', {
        requestId,
        requestKind: 'subscribe-namespace',
        expiresMs: expires !== undefined ? Number(expires) : undefined,
      } as RequestOkEvent);
      return;
    }

    const error = response as RequestErrorMessageDraft18;
    log.error('Namespace subscription rejected', { errorCode: error.errorCode, reasonPhrase: error.reasonPhrase });
    this.namespaceSubscriptionByRequestId.delete(requestId);
    if (subscriptionId !== undefined) {
      this.namespaceSubscriptions.delete(subscriptionId);
    }
    const rejected = this.rejection('SUBSCRIBE_NAMESPACE', error);
    this.emit('namespace-error', {
      kind: 'subscribe-namespace',
      namespace: subscription?.namespacePrefix ?? [],
      errorCode: error.errorCode,
      reasonPhrase: error.reasonPhrase,
      requestId: Number(requestId),
      retryAfterMs: rejected.retryAfterMs,
      redirect: rejected.redirect,
    });
  }

  /**
   * Turn a REQUEST_ERROR into the error to throw or report. The Retry Interval
   * is the wait plus one, and 0 means do not retry (draft-22 §9.4.2).
   */
  private rejection(what: string, error: RequestErrorMessageDraft18, detail = ''): RequestRejectedError {
    const interval = error.retryInterval ?? 0n;

    return new RequestRejectedError(
      `${what} failed${detail}: ${error.reasonPhrase} (code ${error.errorCode})`,
      error.errorCode,
      error.reasonPhrase,
      interval > 0n ? Number(interval - 1n) : undefined,
      error.redirect,
    );
  }

  /** A NAMESPACE on our SUBSCRIBE_NAMESPACE stream; the wire carries the suffix after our prefix (draft-22 §9.16). */
  private handleNamespaceMessage(requestId: bigint, message: NamespaceMessageDraft18): void {
    const subscriptionId = this.namespaceSubscriptionByRequestId.get(requestId);
    const request = this.outgoingRequests.get(requestId);
    if (request?.kind !== 'subscribe-namespace' || subscriptionId === undefined) {
      this.closeForUnexpectedMessage(message, `request ${requestId.toString()}`);
      return;
    }

    request.announced.add(JSON.stringify(message.trackNamespace));
    const prefix = this.namespaceSubscriptions.get(subscriptionId)?.namespacePrefix ?? [];
    const namespace = [...prefix, ...message.trackNamespace];
    log.info('Received NAMESPACE announcement', { namespace: namespace.join('/'), subscriptionId });
    this.emit('namespace-announced', { namespaceSubscriptionId: subscriptionId, namespace });
  }

  /** A NAMESPACE_DONE before its NAMESPACE closes the session (draft-22 §4.2). */
  private handleNamespaceDone(requestId: bigint, message: NamespaceDoneMessageDraft18): void {
    const subscriptionId = this.namespaceSubscriptionByRequestId.get(requestId);
    const request = this.outgoingRequests.get(requestId);
    if (request?.kind !== 'subscribe-namespace' || subscriptionId === undefined) {
      this.closeForUnexpectedMessage(message, `request ${requestId.toString()}`);
      return;
    }

    if (!request.announced.delete(JSON.stringify(message.finalNamespace))) {
      this.closeForUnexpectedMessage(message, `request ${requestId.toString()}`);
      return;
    }

    const prefix = this.namespaceSubscriptions.get(subscriptionId)?.namespacePrefix ?? [];
    const namespace = [...prefix, ...message.finalNamespace];
    log.info('Received NAMESPACE_DONE', { namespace: namespace.join('/'), subscriptionId });
    this.emit('namespace-done', { namespaceSubscriptionId: subscriptionId, namespace });
  }

  /**
   * Check the Track Properties of a PUBLISH, SUBSCRIBE_OK or FETCH_OK. A value out of
   * range closes the session (draft-22 §10.5, §10.6, §10.7); the caller refuses the
   * track for a Mandatory Track Property we do not understand (§3.7).
   */
  private checkTrackProperties(raw: Map<number, Uint8Array> | undefined, where: string): TrackPropertyFault | undefined {
    const fault = trackPropertyFault(raw, this.isDraft23);
    if (fault === TrackPropertyFault.INVALID) {
      const reason = `Invalid Track Properties in ${where}`;
      log.error(reason);
      // Draft-23 §10: a Property value that does not match its Type is MALFORMED_KEY_VALUE
      this.closeForViolation('malformed-key-value', reason, SessionErrorCodeDraft18.PROTOCOL_VIOLATION);
    } else if (fault === TrackPropertyFault.MALFORMED) {
      log.warn(`Malformed Track: Track Properties in ${where} break a Property's scope or instance rules (draft-23 §8.4)`);
    }

    return fault;
  }

  /** Cancel a fetch whose Track Properties make its track unusable (draft-22 §3.7, draft-23 §12.1) */
  private async cancelFetchForProperties(requestId: bigint, fault: TrackPropertyFault): Promise<void> {
    this.activeFetches.delete(requestId);
    this.objectRouter.clearFetchGroupOrder(requestId);
    await this.abortRequestStream(requestId);
    const { code, reason } = trackRefusal(fault);
    this.emit('fetch-error', { requestId, errorCode: code, reason } as FetchErrorEvent);
  }

  /** The peer sent a message its role or the request's kind does not allow (draft-22 Table 5). */
  private closeForUnexpectedMessage(message: ControlMessageDraft18, where: string): void {
    const reason = `Message type ${message.type} is not allowed on ${where}`;
    log.error(reason);
    this.closeForViolation('unexpected-message', reason);
  }

  /**
   * Close the session for a protocol violation with its draft's code (see
   * violation.ts). `beforeDraft23` overrides that code where an earlier draft
   * closed differently than the kind implies.
   */
  private closeForViolation(violation: Violation, reason: string, beforeDraft23?: number): void {
    const code = !this.isDraft23 && beforeDraft23 !== undefined ? beforeDraft23 : terminationCodeFor(violation, this._draft);
    void this.close({ code, reason }).catch(() => {});
  }

  /**
   * Answer the oldest REQUEST_UPDATE on a request stream: the receiver sends
   * exactly one REQUEST_OK or REQUEST_ERROR per update (draft-22 §9.5,
   * draft-18 §10.9). A REQUEST_ERROR can stand for several coalesced updates
   * and the sender cannot tell which failed (draft-22 §9.5, draft-18 §10.9.1),
   * so it fails every update still pending on the stream.
   */
  private settleRequestUpdate(requestId: bigint, response: ControlMessageDraft18): void {
    const pending = this.pendingRequestUpdates.get(requestId);
    if (!pending || pending.length === 0) {
      // A second response to a request, or one to no update, breaks "exactly one" (d22 §3.1, §9.5)
      this.closeForUnexpectedMessage(response, `request ${requestId.toString()}, which has no REQUEST_UPDATE pending`);
      return;
    }

    if (!this.acceptOkProperties(response, 'update')) {
      return;
    }

    if (response.type !== MessageTypeDraft18.REQUEST_ERROR) {
      const settled = pending.shift()!;
      settled.onOk?.();
      settled.resolve();
      if (pending.length === 0) {
        this.pendingRequestUpdates.delete(requestId);
      }
      log.info('REQUEST_UPDATE acknowledged', { subscriptionRequestId: requestId.toString() });
      return;
    }

    const err = response as RequestErrorMessageDraft18;
    this.pendingRequestUpdates.delete(requestId);
    for (const update of pending) {
      update.reject(this.rejection('REQUEST_UPDATE', err, ` for requestId=${requestId.toString()}`));
    }
  }

  /**
   * Handle incoming bidi stream from worker (draft-18 server-initiated requests)
   */
  private handleWorkerIncomingBidiStream(streamId: number): void {
    // Create a ReadableStream that receives data from bidi-stream-data events
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.incomingBidiControllers.set(streamId, controller);
      },
      // STOP_SENDING / RESET_STREAM for the peer (d22 §6.4.2.3), done in the worker
      cancel: (reason) => {
        this.incomingBidiControllers.delete(streamId);
        this.transportWorker?.abortStream(streamId, streamResetCode(reason));
      },
    });

    // Create a WritableStream that sends data back via worker
    const writable = new WritableStream<Uint8Array>({
      start: (controller) => {
        // STOP_SENDING errors the send side, and cancels the receive side in the worker.
        this.sendStoppedHandlers.set(streamId, () => {
          controller.error(new Error('STOP_SENDING'));
          this.transportWorker?.abortStream(streamId, StreamResetErrorCodeDraft18.CANCELLED);
        });
      },
      write: (chunk) => {
        this.transportWorker!.writeStream(streamId, chunk);
      },
      close: () => {
        this.transportWorker!.writeStream(streamId, new Uint8Array(0), true);
      },
      abort: (reason) => {
        this.transportWorker?.abortStream(streamId, streamResetCode(reason));
      },
    });

    this.handleIncomingBidiStream({ readable, writable });
  }

  private handleWorkerSendStopped(streamId: number): void {
    const handler = this.sendStoppedHandlers.get(streamId);
    this.sendStoppedHandlers.delete(streamId);
    handler?.();
  }

  /** Chunked buffers for bidi stream data - avoids copying on each receive */
  private bidiStreamChunks = new Map<number, { chunks: Uint8Array[]; totalLength: number; offset: number }>();

  /**
   * Handle bidi stream data from worker (SUBSCRIBE_NAMESPACE responses)
   * Optimized to minimize buffer copies
   */
  private handleWorkerBidiStreamData(streamId: number, data: Uint8Array): void {
    // Find which subscription this stream belongs to
    let subscriptionId: number | undefined;
    for (const [subId, sId] of this.namespaceSubscriptionStreams) {
      if (sId === streamId) {
        subscriptionId = subId;
        break;
      }
    }

    if (subscriptionId === undefined) {
      // Check if it's an incoming bidi stream (draft-18 server-initiated)
      const controller = this.incomingBidiControllers.get(streamId);
      if (controller) {
        try { controller.enqueue(data); } catch { /* stream closed */ }
        return;
      }
      log.warn('Received bidi stream data for unknown stream', { streamId });
      return;
    }

    // Get or create chunk buffer - accumulate chunks without copying
    let state = this.bidiStreamChunks.get(streamId);
    if (!state) {
      state = { chunks: [], totalLength: 0, offset: 0 };
      this.bidiStreamChunks.set(streamId, state);
    }

    state.chunks.push(data);
    state.totalLength += data.length;

    // Try to decode messages
    this.processBidiStreamChunks(streamId, subscriptionId, state);
  }

  /**
   * Process accumulated chunks - only concatenates when needed for decoding
   */
  private processBidiStreamChunks(
    streamId: number,
    subscriptionId: number,
    state: { chunks: Uint8Array[]; totalLength: number; offset: number }
  ): void {
    const availableBytes = state.totalLength - state.offset;
    if (availableBytes === 0) return;

    // Concatenate chunks only when we need to decode (lazy concatenation)
    let buffer: Uint8Array;
    if (state.chunks.length === 1 && state.offset === 0) {
      // Single chunk, no offset - use directly without copy
      buffer = state.chunks[0];
    } else {
      // Multiple chunks or partial consumption - concatenate remaining
      buffer = new Uint8Array(availableBytes);
      let writeOffset = 0;
      let skipBytes = state.offset;

      for (const chunk of state.chunks) {
        if (skipBytes >= chunk.length) {
          skipBytes -= chunk.length;
          continue;
        }
        const source = skipBytes > 0 ? chunk.subarray(skipBytes) : chunk;
        buffer.set(source, writeOffset);
        writeOffset += source.length;
        skipBytes = 0;
      }
    }

    // Try to decode messages
    let consumed = 0;
    while (consumed < buffer.length) {
      try {
        const view = buffer.subarray(consumed);
        const [message, bytesRead] = this.codec.decodeControlMessage(view, 0, this.metrics);
        consumed += bytesRead;

        const msgTypeName = MessageType[message.type] ?? `unknown(${message.type})`;
        console.warn('[MOQT-DIAG] Bidi stream message (worker)', { type: msgTypeName, subscriptionId, streamId });
        log.info('Received message on namespace subscription stream (worker)', {
          type: msgTypeName,
          subscriptionId,
          streamId,
        });

        this.routeMessage(message as ControlMessage);
      } catch (err) {
        const msg = (err as Error).message ?? '';
        if (/incomplete|buffer|underflow/i.test(msg)) {
          break;
        }
        log.error('Error decoding bidi stream message', { error: msg });
        break;
      }
    }

    // Update offset - compact if we've consumed significant data
    state.offset += consumed;
    if (state.offset > 4096) {
      // Compact: remove fully consumed chunks
      const remaining = state.totalLength - state.offset;
      if (remaining === 0) {
        state.chunks = [];
        state.totalLength = 0;
        state.offset = 0;
      } else {
        // Keep only unconsumed data
        const newBuffer = buffer.subarray(consumed);
        state.chunks = [new Uint8Array(newBuffer)];
        state.totalLength = newBuffer.length;
        state.offset = 0;
      }
    }
  }

  // Track readable streams created for worker streams
  private workerStreamReaders = new Map<number, {
    controller: ReadableStreamDefaultController<Uint8Array>;
    stream: ReadableStream<Uint8Array>;
  }>();

  /**
   * Process worker stream data - creates a ReadableStream for the objectRouter
   */
  private processWorkerStreamData(streamId: number): void {
    // If we haven't created a stream yet, create one
    if (!this.workerStreamReaders.has(streamId)) {
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        // STOP_SENDING for the peer (d22 §3.4.1), done in the worker
        cancel: (reason) => {
          this.workerStreamReaders.delete(streamId);
          this.workerStreamBuffers.delete(streamId);
          this.transportWorker?.abortStream(streamId, streamResetCode(reason));
        },
      });
      this.workerStreamReaders.set(streamId, { controller: controller!, stream });

      // Pass to objectRouter
      this.objectRouter.handleIncomingStream(stream);
    }

    // Enqueue buffered data
    const buffer = this.workerStreamBuffers.get(streamId);
    const reader = this.workerStreamReaders.get(streamId);
    if (buffer && reader) {
      while (buffer.length > 0) {
        const chunk = buffer.shift()!;
        reader.controller.enqueue(chunk);
      }
    }
  }

  /**
   * MOQT draft version this session is speaking.
   */
  get draft(): DraftVersion {
    return this._draft;
  }

  /** True when this session is speaking a modern draft (18+): per-request bidi streams, MOQT varints, etc. */
  private get isDraft18(): boolean {
    return isDraftAtLeast(this._draft, 18);
  }

  /** True when this session is speaking draft-22 or later (draft-23 inherits draft-22 behaviour). */
  private get isDraft22(): boolean {
    return isDraftAtLeast(this._draft, 22);
  }

  /** True when this session is speaking draft-23 or later. */
  private get isDraft23(): boolean {
    return isDraftAtLeast(this._draft, 23);
  }

  /** True when this session is speaking draft-16 or draft-17. */
  private get isDraft16(): boolean {
    return this._draft === 'draft-16' || this._draft === 'draft-17';
  }

  /**
   * Get current session state
   */
  get state(): SessionState {
    return this._state;
  }

  /**
   * Check if session is ready
   */
  get isReady(): boolean {
    return this._state === 'ready';
  }

  /**
   * Get maximum datagram size
   * In worker mode, defaults to 1200 (can be configured)
   */
  get maxDatagramSize(): number {
    if (this.useWorker) {
      return this.workerConfig?.maxDatagramSize ?? 1200;
    }
    return this.transport?.maxDatagramSize ?? 1200;
  }

  /**
   * Draft-18 §3.2: register extension KVPs to advertise in CLIENT_SETUP.
   *
   * Must be called before `setup()`. Keys must not collide with the reserved
   * SetupOption values (PATH, AUTHORIZATION_TOKEN, MAX_AUTH_TOKEN_CACHE_SIZE,
   * AUTHORITY, MOQT_IMPLEMENTATION) — the codec rejects those. Even keys carry
   * `{ varint }`; odd keys carry `{ bytes }`. Pass `undefined` to clear.
   */
  setClientExtensions(
    extensions: Map<number, import('@moq-web/core').SetupExtensionValue> | undefined,
  ): void {
    if (this._state !== 'none') {
      throw new Error(`Cannot set client extensions after setup() (state=${this._state})`);
    }
    this._clientExtensions = extensions;
  }

  /**
   * Draft-18 §3.2: extensions the peer advertised in SERVER_SETUP.
   *
   * `undefined` until SERVER_SETUP has been received; empty map is normalized
   * to `undefined` by the codec when no unknown KVPs were present.
   */
  get peerExtensions(): ReadonlyMap<number, import('@moq-web/core').SetupExtensionValue> | undefined {
    return this._peerExtensions;
  }

  /**
   * Set the MOQT_IMPLEMENTATION SetupOption (draft-22 §9.1.5, draft-18
   * §10.3.1.5). The client sends `moq-web` by default, since an endpoint
   * SHOULD send one unless configured not to; the value should stay minimal
   * because it enables passive fingerprinting (§15.8). Pass a string to
   * replace it, or `undefined` to send none. Must be called before `setup()`:
   * the value is read once when CLIENT_SETUP is encoded.
   */
  setImplementationString(value: string | undefined): void {
    if (this._state !== 'none') {
      throw new Error(`Cannot set implementation string after setup() (state=${this._state})`);
    }
    if (value !== undefined && value.length === 0) {
      throw new Error('Implementation string must be non-empty (or undefined to disable)');
    }
    this._implementationString = value;
  }

  /**
   * Draft-18 §13.6.1 — configure application-level idle handling.
   *
   * MOQT itself defers idle timeouts to QUIC's `max_idle_timeout` (RFC 9000
   * §10.2), which WebTransport doesn't expose. This client offers two knobs
   * that approximate the spec's recommendation ("might want to send periodic
   * PING frames to keep the QUIC connection alive"):
   *
   *   - `keepaliveIntervalMs` — if the outbound side has been silent for
   *     this many ms while the session is in `ready`, emit a §11.5 padding
   *     datagram to reset the peer's idle timer. Omit or set to 0 to
   *     disable.
   *   - `idleTimeoutMs` — if *no* activity in either direction has been
   *     seen for this many ms, close the session with `NO_ERROR`. Omit or set to
   *     0 to disable.
   *
   * May be called before or after `setup()`. Calling it while `ready` will
   * reconfigure the running timer.
   */
  configureIdle(config: { idleTimeoutMs?: number; keepaliveIntervalMs?: number }): void {
    this.idleTracker.configure(config);
    if (this._state === 'ready') {
      // Reset baselines so a reconfigure doesn't accidentally trip
      // thresholds against a very old activity timestamp, then restart.
      this.idleTracker.resetActivityBaseline();
      this.idleTracker.stop();
      this.idleTracker.start();
    }
  }

  /**
   * Set up the MOQT session
   *
   * Sends CLIENT_SETUP and waits for SERVER_SETUP
   */
  async setup(): Promise<void> {
    if (this._state !== 'none') {
      throw new Error(`Cannot setup: session is ${this._state}`);
    }

    log.info('Setting up MOQT session', { useWorker: this.useWorker, draft: this._draft });
    this.setState('setup');

    // A new connection starts a new control stream (migrate() runs setup() again).
    // Request IDs restart at 0 on a new connection (draft-22 §6.4.2.1)
    if (this.isDraft18) {
      this.nextRequestId = 0;
    }
    this.peerSetupSeen = false;
    this.seenPeerRequestIds.clear();
    this.goAwaySent = false;
    this.goAwayReceived = false;
    this.goAwayStreams.clear();
    this.closeStarted = false;
    this.setupBuffer = new Uint8Array(0);
    this.setupBufferOffset = 0;
    this.pendingSetupMessages = [];
    this.onSetupMessage = undefined;

    // Set up event handlers based on mode
    if (this.useWorker) {
      this.setupWorkerHandlers();
    } else {
      this.setupTransportHandlers();
    }

    if (this.isDraft18) {
      // Draft-18: Single SETUP message with no version/role (negotiated via ALPN)
      // On the setup stream, message type is implicit (stream type = 0x2F00)
      // Wire format: Length (16-bit) | Setup Options
      let setupAuthToken: Uint8Array | undefined;
      if (this.authToken) {
        const tokenBytes = encodeTokenBytes(this.authToken, this.authTokenType);
        setupAuthToken = encodeDraft18AuthToken({
          aliasType: AuthTokenAliasType.USE_VALUE, // inline, no caching
          tokenType: this.authTokenType,
          tokenValue: tokenBytes,
        });
      }
      const clientSetup: ClientSetupMessageDraft18 = {
        type: MessageTypeDraft18.CLIENT_SETUP,
        moqtImplementation: this._implementationString,
        extensions: this._clientExtensions,
        authToken: setupAuthToken,
        maxControlMessageSize: this.isDraft23 ? this.maxControlMessageSize : undefined,
      };

      const setupBytes = this.codec.encodeSetupStream(clientSetup);

      const hexBytes = Array.from(setupBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
      log.info('SETUP bytes', {
        length: setupBytes.length,
        hex: hexBytes,
        alpnProtocol: alpnProtocolFor(this._draft),
      });

      await this.doSendControl(setupBytes);
      log.info('Sent SETUP');

      // Draft-18: Setup can happen in parallel, but wait for server's SETUP
      // to confirm session establishment
      await this.waitForServerSetupDraft18();
    } else {
      // Draft-14/16: Use MessageCodec and send on control stream
      const setupParams = new Map<SetupParameter, number | string | Uint8Array>();
      setupParams.set(SetupParameter.MAX_REQUEST_ID, this.maxRequestId);
      if (this.authToken) {
        const tokenBytes = encodeTokenBytes(this.authToken, this.authTokenType);
        const authTokenData = MessageCodec.encodeAuthorizationToken({
          aliasType: 3, // USE_VALUE — inline token, no caching
          tokenType: this.authTokenType,
          tokenValue: tokenBytes,
        });
        setupParams.set(SetupParameter.AUTHORIZATION_TOKEN, authTokenData);
      }

      const clientSetup: ClientSetupMessage = {
        type: MessageType.CLIENT_SETUP,
        supportedVersions: [Version.DRAFT_16],
        parameters: setupParams,
      };

      const setupBytes = this.codec.encodeControlMessage(clientSetup);

      const hexBytes = Array.from(setupBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
      log.info('CLIENT_SETUP bytes', {
        length: setupBytes.length,
        hex: hexBytes,
        isDraft16: this.isDraft16,
        alpnProtocol: alpnProtocolFor(this._draft),
      });

      await this.doSendControl(setupBytes);
      log.info('Sent CLIENT_SETUP');
      this.emitMessageSent('CLIENT_SETUP', setupBytes.length, 'draft-16', { isDraft16: this.isDraft16 });

      // Wait for SERVER_SETUP
      await this.waitForServerSetup();
    }
    log.info('MOQT session ready');
  }

  // ============================================================================
  // Draft-18 Protocol Operations
  // ============================================================================

  /**
   * Send GOAWAY to signal graceful session termination
   *
   * @param newSessionUri Not allowed: a client must send a zero-length URI (draft-22 §9.2); a server closes the session on one
   * @param timeoutMs Grace period in milliseconds before the sender enforces closure (spec §10.4)
   */
  async goAway(newSessionUri?: string, timeoutMs: bigint = 0n): Promise<void> {
    if (!this.isDraft18) {
      log.warn('goAway only supported in draft-18');
      return;
    }
    if (newSessionUri) {
      throw new Error('A client cannot send a GOAWAY New Session URI (draft-22 §9.2)');
    }

    const goAwayMessage: GoAwayMessageDraft18 = {
      type: MessageTypeDraft18.GOAWAY,
      newSessionUri,
      timeout: timeoutMs,
      // Draft-18 §10.4: the smallest peer Request ID that might not have been processed
      requestId: this.isDraft22 ? undefined : this.firstUnprocessedPeerRequestId(),
    };

    const bytes = this.codec.encodeControlMessage(goAwayMessage);
    await this.doSendControl(bytes);
    this.goAwaySent = true;
    this.armGoAwayTimeout(timeoutMs);
    this.setState('closing');
    log.info('Sent GOAWAY', { newSessionUri, timeoutMs: timeoutMs.toString() });
  }

  /**
   * A peer Request ID must have the server's parity (odd, we are the client)
   * and must be new, or the session closes with INVALID_REQUEST_ID
   * (draft-22 §6.4.2.1, draft-18 §10.1). Returns whether it was acceptable.
   */
  private acceptPeerRequestId(requestId: bigint): boolean {
    if (requestId % 2n === 1n && this.seenPeerRequestIds.add(requestId)) {
      return true;
    }

    const reason = `Invalid peer Request ID ${requestId.toString()}`;
    log.error(reason);
    void this.close({ code: SessionErrorCodeDraft18.INVALID_REQUEST_ID, reason }).catch(() => {});

    return false;
  }

  /**
   * After the Timeout of our GOAWAY the session closes with GOAWAY_TIMEOUT if
   * requests are still open; 0 means no timeout (draft-22 §9.2, §6.6.1).
   */
  private armGoAwayTimeout(timeoutMs: bigint): void {
    clearTimeout(this.goAwayTimer);
    if (timeoutMs <= 0n) {
      return;
    }

    this.goAwayTimer = setTimeout(() => {
      if (this.closeStarted || this.activeRequestStreams.size === 0) {
        return;
      }

      void this.close({
        code: SessionErrorCodeDraft18.GOAWAY_TIMEOUT,
        reason: 'Requests were still open when the GOAWAY timeout ended',
      }).catch(() => {});
    }, Number(timeoutMs));
  }

  /**
   * The peer's next Request ID after the ones already seen: 1 when there are none,
   * since the server uses odd IDs from 1 (draft-18 §10.4).
   */
  private firstUnprocessedPeerRequestId(): bigint {
    const highest = this.seenPeerRequestIds.highest;

    return highest === undefined ? 1n : highest + 2n;
  }

  /**
   * Query track status (draft-18 §10.14).
   *
   * Returns the peer's REQUEST_OK response, surfacing the largest (group,
   * object) tuple the publisher has produced when the LARGEST_OBJECT
   * parameter (§10.2.9) is present. `latestGroup` / `latestObject` are
   * `undefined` when the publisher has not sent any objects yet (or omitted
   * the parameter). Throws on REQUEST_ERROR.
   *
   * @param namespace - Track namespace
   * @param trackName - Track name
   * @param timeoutMs - Cancel the request and reject after this long; waits indefinitely when omitted
   */
  async trackStatus(
    namespace: string[],
    trackName: string,
    timeoutMs?: number,
  ): Promise<TrackStatusResult> {
    if (!this.isDraft18) {
      throw new Error('trackStatus() requires draft-18');
    }
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespace, 'request TRACK_STATUS');

    // Widen the locally-generated counter to bigint immediately so it flows
    // through wire encode, state, and response events without truncation.
    const requestId = BigInt(this.getNextRequestId());

    const trackStatusMessage: TrackStatusMessageDraft18 = {
      type: MessageTypeDraft18.TRACK_STATUS,
      requestId,
      trackNamespace: namespace,
      trackName,
    };

    const encoded = this.codec.encodeControlMessage(trackStatusMessage);
    log.info('Sent TRACK_STATUS', {
      requestId: requestId.toString(),
      namespace: namespace.join('/'),
      trackName,
    });

    let timedOut = false;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      void this.abortRequestStream(requestId);
    }, timeoutMs);

    try {
      const response = await this.sendRequestAndWaitResponse(encoded, requestId, 'track-status');

      if (response.type === MessageTypeDraft18.REQUEST_ERROR) {
        const error = response as RequestErrorMessageDraft18;
        throw this.rejection('TRACK_STATUS', error);
      }

      const ok = response as RequestOkMessageDraft18;
      // Draft-23 §3.7 (#2016): a TRACK_STATUS answer is checked like the other OKs that carry Track Properties
      if (this.isDraft23) {
        const fault = this.checkTrackProperties(ok.trackProperties, 'TRACK_STATUS REQUEST_OK');
        if (fault === TrackPropertyFault.INVALID) {
          throw new Error('TRACK_STATUS REQUEST_OK has invalid Track Properties');
        }
        if (fault !== undefined) {
          const { code, reason } = trackRefusal(fault);
          throw new RequestRejectedError(`TRACK_STATUS failed: ${reason}`, code, reason);
        }
      }
      const expiresMs = ok.expires !== undefined ? Number(ok.expires) : undefined;
      this.emit('request-ok', {
        requestId,
        requestKind: 'track-status',
        expiresMs,
      } as RequestOkEvent);
      const result: TrackStatusResult = {
        requestId,
        expiresMs,
        latestGroup: ok.largestLocation?.group,
        latestObject: ok.largestLocation?.object,
        trackProperties: parseTrackProperties(ok.trackProperties),
      };
      log.info('TRACK_STATUS response received', {
        requestId: requestId.toString(),
        expiresMs,
        latestGroup: result.latestGroup?.toString(),
        latestObject: result.latestObject?.toString(),
      });
      return result;
    } catch (err) {
      if (timedOut) {
        throw new Error(`TRACK_STATUS request ${requestId.toString()} timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      await this.closeRequestStream(requestId);
    }
  }

  /**
   * Subscribe to tracks matching a namespace prefix (draft-18 §10.19).
   *
   * @param namespacePrefix - Namespace prefix to match
   * @param onObject        - Callback for objects on matching tracks
   * @param options.forwardState        Whether the peer should forward objects (default `true`).
   * @param options.parameters          Additional raw KVP request parameters (§10.2).
   */
  async subscribeTracks(
    namespacePrefix: string[],
    onObject?: SubscriptionObjectCallback,
    options?: {
      forwardState?: boolean;
      /** @deprecated Not sent: SUBSCRIPTION_FILTER is not allowed in SUBSCRIBE_TRACKS (d18 §10.2.9). */
      filter?: SubscriptionFilterDraft18;
      /** @deprecated Not sent, as `filter`. */
      startLocation?: { group: bigint; object: bigint };
      /** @deprecated Not sent, as `filter`. */
      endGroupDelta?: bigint;
      parameters?: Map<number, Uint8Array>;
    }
  ): Promise<number> {
    if (!this.isDraft18) {
      throw new Error('subscribeTracks() requires draft-18');
    }
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespacePrefix, 'SUBSCRIBE_TRACKS under');

    // Local counter is small; widen for wire encode and state.
    const subscriptionId = this.getNextRequestId();
    const requestId = BigInt(subscriptionId);

    // Draft-22 §9.18 has no SUBSCRIPTION_FILTER; filtering is by range filter parameters
    const subscribeTracksMessage: SubscribeTracksMessageDraft18 | SubscribeTracksMessageDraft22 = this.isDraft22
      ? {
        type: MessageTypeDraft22.SUBSCRIBE_TRACKS,
        requestId,
        trackNamespacePrefix: namespacePrefix,
        forwardState: options?.forwardState ?? true,
        parameters: options?.parameters,
      }
      : {
        type: MessageTypeDraft18.SUBSCRIBE_TRACKS,
        requestId,
        trackNamespacePrefix: namespacePrefix,
        forwardState: options?.forwardState ?? true,
        filter: options?.filter ?? SubscriptionFilterDraft18.NEXT_GROUP_START,
        startLocation: options?.startLocation,
        endGroupDelta: options?.endGroupDelta,
        parameters: options?.parameters,
      };

    const encoded = this.codec.encodeControlMessage(subscribeTracksMessage);
    log.info('Sent SUBSCRIBE_TRACKS', {
      requestId: requestId.toString(),
      prefix: namespacePrefix.join('/'),
    });

    // Registered before sending: the publisher's PUBLISH for an existing track
    // comes on its own stream and can be read before the REQUEST_OK
    const subscription: NamespaceSubscriptionInfo = {
      subscriptionId,
      requestId,
      namespacePrefix,
      tracks: new Map(),
      onObject,
    };
    this.namespaceSubscriptions.set(subscriptionId, subscription);
    this.namespaceSubscriptionByRequestId.set(requestId, subscriptionId);
    const forget = () => {
      this.namespaceSubscriptions.delete(subscriptionId);
      this.namespaceSubscriptionByRequestId.delete(requestId);
    };

    let response: ControlMessageDraft18;
    try {
      response = await this.sendRequestAndWaitResponse(encoded, requestId, 'subscribe-tracks');
    } catch (err) {
      forget();
      throw err;
    }

    if (response.type === MessageTypeDraft18.REQUEST_ERROR) {
      const error = response as RequestErrorMessageDraft18;
      forget();
      await this.closeRequestStream(requestId);
      throw this.rejection('SUBSCRIBE_TRACKS', error);
    }

    log.info('SUBSCRIBE_TRACKS accepted', { requestId: requestId.toString() });
    return subscriptionId;
  }

  /**
   * Send REQUEST_UPDATE to change forward state on a subscription
   *
   * @param existingRequestId - Request ID of the subscription being updated
   * @param forwardState - New forward state (true = send objects, false = pause)
   */
  /**
   * Send REQUEST_UPDATE for an existing request (draft-18 §10.9).
   *
   * MUST be sent on the same bidi stream as the original request, but
   * consumes a new Request ID (draft-22 §6.4.2.1, draft-18 §10.1). The
   * receiver MUST respond with exactly one REQUEST_OK or REQUEST_ERROR, which
   * the request stream reader matches to this update.
   *
   * When `awaitAck` is false, the update is fire-and-forget. Terminal
   * operations (unsubscribe, FETCH cancel) use this because §10.9.1 lets the
   * responder reset the data stream or close the bidi on failure, and in
   * practice some relays close the stream without sending REQUEST_OK for
   * cancels — awaiting the ack would hang.
   *
   * `fill` (draft-22 §9.5.1) requests a fill fetch stream (§3.4) for the
   * subscription; the new Request ID routes that stream's objects to it, and
   * FORWARD is left out (unchanged).
   *
   * `rangeFilters` (draft-22 §3.3.2) replace the subscription's filters of the
   * same type and SetID; a filter with no SetID and no Ranges removes every
   * filter of its type. FORWARD is left out for these too.
   */
  async sendRequestUpdate(
    subscriptionRequestId: bigint | number,
    forwardState: boolean,
    options?: {
      awaitAck?: boolean;
      newGroupRequest?: boolean | number;
      fill?: FillParametersDraft22;
      rangeFilters?: RangeFilterDraft22[];
      /** Move the subscription's start to this Location (draft-22 §9.5.1, draft-18 §10.9.1) */
      seekTo?: { group: bigint; object: bigint };
      /** New prefix of a SUBSCRIBE_NAMESPACE or SUBSCRIBE_TRACKS (TRACK_NAMESPACE_PREFIX, draft-22 §9.20.20) */
      namespacePrefix?: string[];
    },
  ): Promise<void> {
    if (!this.isDraft18) {
      throw new Error('sendRequestUpdate() requires draft-18');
    }
    const rid = typeof subscriptionRequestId === 'bigint' ? subscriptionRequestId : BigInt(subscriptionRequestId);

    const stream = this.activeRequestStreams.get(rid);
    if (!stream) {
      throw new Error(
        `sendRequestUpdate: no active request stream for requestId=${rid.toString()}`,
      );
    }

    // Draft-22 §9.1.7: Check MAX_REQUEST_UPDATES limit
    const pending = this.pendingRequestUpdates.get(rid) ?? [];
    if (this.peerMaxRequestUpdates > 0 && pending.length >= this.peerMaxRequestUpdates) {
      throw new Error(`MAX_REQUEST_UPDATES limit exceeded for request ${rid.toString()}`);
    }

    // Draft-22 §9.1.6: refuse Ranges over the peer's limit before queueing anything.
    const filteredSubscription = this.subscriptionManager.findByRequestId(rid);
    const rangeFilterCounts = this.planRangeFilters(
      filteredSubscription?.rangeFilterCounts ?? new Map(),
      options?.rangeFilters,
      options?.fill?.rangeFilters,
    );

    // §9.20.19 NEW_GROUP_REQUEST — subscriber asks the publisher to cut a new group.
    // The value is the largest Group ID the subscriber knows plus 1, or 0 when it knows none;
    // `true` computes it. Only for a track that has DYNAMIC_GROUPS=1; draft-23 (#2008) also
    // allows it before the track's properties are known.
    const extraParams = new Map<number, Uint8Array>();
    const newGroup = options?.newGroupRequest;
    if (newGroup !== undefined && newGroup !== false) {
      const dynamic = filteredSubscription?.dynamicGroups;
      if (filteredSubscription === undefined || (dynamic !== true && !(this.isDraft23 && dynamic === undefined))) {
        throw new Error(`NEW_GROUP_REQUEST needs a track with DYNAMIC_GROUPS=1 (requestId=${rid.toString()})`);
      }
      const value = typeof newGroup === 'number' ? BigInt(newGroup) : BigInt((filteredSubscription.largestGroup ?? -1) + 1);
      extraParams.set(RequestParameterDraft18.NEW_GROUP_REQUEST, MOQTVarInt.encode(value));
    }
    // A namespace request's update carries no FORWARD (draft-23 §9.5)
    const prefixUpdate = options?.namespacePrefix !== undefined;
    if (prefixUpdate) {
      const writer = new Draft18BufferWriter();
      encodeTrackNamespace(writer, options.namespacePrefix!);
      extraParams.set(RequestParameterDraft18.TRACK_NAMESPACE_PREFIX, writer.toUint8Array());
    }

    // Each REQUEST_UPDATE consumes a Request ID (draft-22 §6.4.2.1, draft-18 §10.1).
    const updateId = BigInt(this.getNextRequestId());
    const updateMessage: RequestUpdateMessageDraft18 | RequestUpdateMessageDraft22 = this.isDraft22
      ? {
        type: MessageTypeDraft22.REQUEST_UPDATE,
        requestId: updateId,
        // Draft-22 §9.5: FORWARD is not allowed when updating a FETCH
        forwardState: this.activeFetches.has(rid) || options?.fill || options?.rangeFilters || prefixUpdate ? undefined : forwardState,
        locationFilter: options?.seekTo && {
          type: LocationFilterTypeDraft22.ABSOLUTE_START,
          startLocation: options.seekTo,
        },
        fill: options?.fill,
        rangeFilters: options?.rangeFilters,
        parameters: extraParams.size > 0 ? extraParams : undefined,
      }
      : {
        type: MessageTypeDraft18.REQUEST_UPDATE,
        requestId: updateId,
        forwardState: prefixUpdate ? undefined : forwardState,
        ...(options?.seekTo && {
          filter: SubscriptionFilterDraft18.ABSOLUTE_START,
          startLocation: options.seekTo,
        }),
        parameters: extraParams.size > 0 ? extraParams : undefined,
      };

    // Queue before writing so the reader can match a fast response.
    const acknowledged = new Promise<void>((resolve, reject) => {
      pending.push({ resolve, reject, onOk: prefixUpdate ? () => this.applyNamespacePrefix(rid, options.namespacePrefix!) : undefined });
    });
    this.pendingRequestUpdates.set(rid, pending);
    // A fire-and-forget update, or one the stream outlives, must not leave an unhandled rejection.
    acknowledged.catch(() => {});

    // Register the fill stream before the write so its objects can't beat us to it.
    const fillSubscription = options?.fill ? this.subscriptionManager.findByRequestId(rid) : undefined;
    if (options?.fill && fillSubscription) {
      this.registerFill(updateId, fillSubscription, options.fill);
    }

    const bytes = this.codec.encodeControlMessage(updateMessage);
    try {
      await stream.write(bytes);
    } catch (err) {
      this.dropFillStream(updateId);
      this.failPendingUpdates(rid);
      throw err;
    }
    if (filteredSubscription) {
      filteredSubscription.rangeFilterCounts = rangeFilterCounts;
    }
    log.info('Sent REQUEST_UPDATE', {
      subscriptionRequestId: rid.toString(),
      updateRequestId: updateId.toString(),
      forwardState,
      newGroupRequest: options?.newGroupRequest ?? false,
    });

    if (options?.awaitAck === false) {
      return;
    }

    await acknowledged;
  }

  /**
   * Fill an existing subscription (ours, or one a relay pushed with PUBLISH)
   * with past objects (draft-22 §3.4). They arrive in the subscription's
   * object callback.
   *
   * Draft-22 sends REQUEST_UPDATE with FILL_PARAMETERS; draft-18 sends a
   * Joining FETCH (§10.12.2). Neither waits for the peer's reply: a failed
   * fill is a reset stream, which leaves the subscription alone (§3.4.1).
   * Rejects while the subscription is paused (§3.4.1).
   *
   * @param subscriptionId - Subscription to fill
   * @param fill - What to fill it with; see [[FillOptions]]
   */
  async requestFill(subscriptionId: number, fill: FillOptions): Promise<void> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    if (!this.isDraft18) {
      throw new Error('requestFill() requires draft-18');
    }
    const subscription = this.subscriptionManager.get(subscriptionId);
    if (!subscription) {
      throw new Error(`requestFill: no subscription ${subscriptionId}`);
    }
    if (subscription.paused) {
      throw new Error(`requestFill: subscription ${subscriptionId} is paused (draft-22 §3.4.1)`);
    }

    if (!this.isDraft22) {
      await this.fillWithJoiningFetch(subscription, fill);
      return;
    }

    await this.sendRequestUpdate(subscription.requestId, true, {
      awaitAck: false,
      fill: mapFillParameters(fill),
    });
  }

  /**
   * Change the Range Filters of a subscription (draft-22 §3.3.2) with a
   * REQUEST_UPDATE. A filter replaces the one with its type and SetID; one
   * with no SetID and no Ranges removes every filter of its type. Rejects
   * with [[RequestRejectedError]] when the peer answers REQUEST_ERROR.
   *
   * @param subscriptionId - Subscription to update
   * @param rangeFilters - Filters to replace or remove
   */
  async updateRangeFilters(subscriptionId: number, rangeFilters: RangeFilterDraft22[]): Promise<void> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    const subscription = this.subscriptionManager.get(subscriptionId);
    if (!subscription) {
      throw new Error(`updateRangeFilters: no subscription ${subscriptionId}`);
    }

    await this.sendRequestUpdate(subscription.requestId, true, { rangeFilters });
  }

  /** Draft-18 §10.12.2: the fill is a Joining FETCH of the subscription. */
  private async fillWithJoiningFetch(subscription: InternalSubscription, fill: FillOptions): Promise<void> {
    const { fetchType, joiningStart } = mapJoiningFetch(fill);
    const requestId = BigInt(this.getNextRequestId());
    this.fillStreams.set(requestId, subscription.subscriptionId);

    // The joining fetch carries no range of its own (§10.12.2.1).
    const range: FetchRange = { startGroup: 0, startObject: 0, endGroup: 0, endObject: 0 };
    await this.sendFetch(requestId, subscription.namespace, subscription.trackName, range, {
      fetchType,
      joiningStart,
      subscribeRequestId: subscription.requestId,
      priority: fill.priority,
      groupOrder: fill.groupOrder ?? subscription.groupOrder,
      fillTimeout: fill.fillTimeout,
    });

    // A rejected FETCH never opens a stream; its entry would linger.
    if (!this.activeFetches.has(requestId)) {
      this.dropFillStream(requestId);
    }
  }

  /**
   * Route a fill fetch stream's objects to `subscription` (draft-22 §3.4),
   * decoding its Group ID Delta in the fill's group order (§11.4.1.1).
   */
  private registerFill(requestId: bigint, subscription: InternalSubscription, fill: FillParametersDraft22): void {
    this.fillStreams.set(requestId, subscription.subscriptionId);
    this.objectRouter.setFetchGroupOrder(
      requestId,
      fill.groupOrder ?? subscription.groupOrder ?? GroupOrder.ASCENDING,
    );
  }

  private dropFillStream(requestId: bigint): void {
    this.fillStreams.delete(requestId);
    this.objectRouter.clearFetchGroupOrder(requestId);
  }

  /**
   * Stop every fill stream of a cancelled subscription (draft-22 §3.4.1),
   * including ones that haven't arrived yet.
   */
  private async endFillStreams(subscriptionId: number): Promise<void> {
    for (const [requestId, owner] of this.fillStreams) {
      if (owner !== subscriptionId) {
        continue;
      }

      this.dropFillStream(requestId);
      // A Joining FETCH is a request of its own; a draft-22 fill stream is only a data stream.
      if (this.activeFetches.has(requestId)) {
        await this.cancelFetch(requestId);
        continue;
      }
      this.objectRouter.cancelFetchStream(requestId);
    }
  }

  /**
   * Send PUBLISH_DONE to signal end of publishing on a track.
   *
   * Draft-22 §9.9: sent on the PUBLISH or accepted SUBSCRIBE request's bidi
   * stream as its final message, after which the stream is closed.
   *
   * @param requestId - Request ID of the PUBLISH
   * @param finalGroup - Final group ID
   * @param finalObject - Final object ID
   * @param reasonPhrase - Optional reason phrase (see §10.11)
   * @param statusCode - Optional draft-18 §15.10.3 status code
   *                    (defaults to TRACK_ENDED when the caller supplies no code)
   */
  async sendPublishDone(
    requestId: bigint,
    finalGroup: number,
    finalObject: number,
    reasonPhrase?: string,
    statusCode?: PublishDoneErrorCodeDraft18
  ): Promise<void> {
    if (!this.isDraft18) {
      throw new Error('sendPublishDone() requires draft-18');
    }

    const stream = this.activeRequestStreams.get(requestId);
    if (!stream) {
      throw new Error(`sendPublishDone(): no PUBLISH request stream for requestId ${requestId}`);
    }

    // §9.9 Stream Count: streams opened for this publication; unknown if we
    // have no record of the publication.
    const publication = this.publicationManager.getByRequestId(requestId);
    const streamCountUnknown = this.isDraft22 ? STREAM_COUNT_UNKNOWN_DRAFT22 : STREAM_COUNT_UNKNOWN_DRAFT18;
    const streamCount = publication ? BigInt(publication.streamsOpened ?? 0) : streamCountUnknown;

    const publishDone: PublishDoneMessageDraft18 = {
      type: MessageTypeDraft18.PUBLISH_DONE,
      requestId,
      finalLocation: { group: BigInt(finalGroup), object: BigInt(finalObject) },
      statusCode: BigInt(statusCode ?? PublishDoneErrorCodeDraft18.TRACK_ENDED),
      streamCount,
      reasonPhrase,
    };

    const bytes = this.codec.encodeControlMessage(publishDone);
    await stream.write(bytes);
    await this.closeRequestStream(requestId);
    // PUBLISH_DONE terminates the incoming subscription; drop routing state so
    // any future REQUEST_UPDATE on this id doesn't route as §10.9.1 by default.
    this.incomingRequestKinds.delete(requestId);
    log.info('Sent PUBLISH_DONE', { requestId: requestId.toString(), finalGroup, finalObject, statusCode: publishDone.statusCode?.toString(), streamCount: streamCount.toString() });
  }

  /**
   * Send PUBLISH_BLOCKED (draft-18 §10.20) on the response stream of a
   * peer's SUBSCRIBE_TRACKS: the publisher cannot PUBLISH the track because
   * the peer allows no more bidirectional streams. There is no reply.
   *
   * @param requestId - Request ID of the SUBSCRIBE_TRACKS
   * @param trackNamespaceSuffix - Namespace of the track after the SUBSCRIBE_TRACKS prefix
   * @param trackName - Name of the track
   */
  async sendPublishBlocked(requestId: bigint, trackNamespaceSuffix: string[], trackName: string): Promise<void> {
    if (!this.isDraft18 || this.isDraft22) {
      throw new Error('sendPublishBlocked() requires draft-18; draft-22 uses sendPublishSkipped()');
    }
    const message: PublishBlockedMessageDraft18 = {
      type: MessageTypeDraft18.PUBLISH_BLOCKED,
      trackNamespaceSuffix,
      trackName,
    };
    await this.writeToSubscribeTracks(requestId, message);
    log.info('Sent PUBLISH_BLOCKED', { requestId: requestId.toString(), trackName });
  }

  /**
   * Send PUBLISH_SKIPPED on the response stream of a peer's SUBSCRIBE_TRACKS:
   * the publisher will not PUBLISH a matching track (draft-22 §3.6.3, §9.19).
   *
   * @param requestId - Request ID of the SUBSCRIBE_TRACKS
   * @param trackNamespaceSuffix - Namespace of the track after the SUBSCRIBE_TRACKS prefix
   * @param trackName - Name of the track
   */
  async sendPublishSkipped(requestId: bigint, trackNamespaceSuffix: string[], trackName: string): Promise<void> {
    if (!this.isDraft22) {
      throw new Error('sendPublishSkipped() requires draft-22');
    }
    const message: PublishSkippedMessageDraft22 = {
      type: MessageTypeDraft22.PUBLISH_SKIPPED,
      trackNamespaceSuffix,
      trackName,
    };
    await this.writeToSubscribeTracks(requestId, message);
    log.info('Sent PUBLISH_SKIPPED (draft-22)', {
      requestId: requestId.toString(),
      trackNamespaceSuffix: trackNamespaceSuffix.join('/'),
      trackName,
    });
  }

  /** Write `message` on the response stream of the peer's SUBSCRIBE_TRACKS `requestId`. */
  private async writeToSubscribeTracks(
    requestId: bigint,
    message: PublishBlockedMessageDraft18 | PublishSkippedMessageDraft22,
  ): Promise<void> {
    const stream = this.activeRequestStreams.get(requestId);
    if (!stream || this.incomingRequestKinds.get(requestId) !== 'subscribe-tracks') {
      throw new Error(`No SUBSCRIBE_TRACKS request stream for requestId ${requestId.toString()}`);
    }

    await stream.write(this.codec.encodeControlMessage(message as unknown as ControlMessageDraft18));
  }

  /**
   * Close the session, optionally with a draft-18 §15.10.1 termination code.
   *
   * @param options.code   Session Termination Code (SessionErrorCodeDraft18). Passed to the
   *                       underlying WebTransport `close({ closeCode })`. Defaults to NO_ERROR.
   * @param options.reason Human-readable reason string, forwarded verbatim.
   */
  /**
   * B3 SEC: enforce a per-session resource cap.
   *
   * Called from subscribe/publish/stream-open entry points. If `currentCount`
   * has reached or exceeded `limit`, throw so the caller unwinds without
   * allocating additional state. The `code` on the thrown error is set to
   * `'resource-limit-exceeded'` so callers can distinguish DoS caps from other
   * failures. On draft-18/22 that is all: the peer broke no rule, so a request
   * over the cap is refused with EXCESSIVE_LOAD by its handler and the session
   * lives. Draft-14/16 also close the session with PROTOCOL_VIOLATION.
   *
   * @internal — this is a security gate, not a public API.
   */
  private enforceResourceLimit(
    what: 'subscriptions' | 'tracks' | 'streams',
    currentCount: number,
    limit: number,
  ): void {
    if (currentCount < limit) return;
    if (this.isDraft18) {
      log.warn('Per-session resource cap exceeded', { what, currentCount, limit });
    } else if (!this.resourceCapTripped) {
      this.resourceCapTripped = true;
      log.error('Per-session resource cap exceeded', { what, currentCount, limit });
      // Best-effort session termination. `close()` handles the two transport
      // shapes (main-thread + worker) itself; we don't await here so a caller
      // holding a lock (e.g. an incoming-stream handler) doesn't deadlock.
      void this.close({
        code: SessionErrorCodeDraft18.PROTOCOL_VIOLATION,
        reason: `Peer exceeded ${what} limit (${limit})`,
      }).catch(() => { /* already closing */ });
    }
    const err = new Error(`Per-session ${what} limit ${limit} exceeded`) as Error & { code?: string };
    err.code = 'resource-limit-exceeded';
    throw err;
  }

  async close(options?: { code?: SessionErrorCodeDraft18; reason?: string }): Promise<void> {
    const code = options?.code ?? SessionErrorCodeDraft18.NO_ERROR;
    const reason = options?.reason ?? 'Normal closure';
    this.closeStarted = true;
    clearTimeout(this.goAwayTimer);
    for (const timer of this.retireTimers.values()) {
      clearTimeout(timer);
    }
    this.retireTimers.clear();
    this._lastCloseReason = reason;
    this._lastCloseCode = code;
    this.metrics.counter('moq.session.close', 1, {
      remote: 'false',
      code: String(code),
    });
    log.info('Closing session', { code, reason });

    // §13.6.1: cancel the idle/keepalive timer before we tear down the
    // transport, otherwise a stale tick could try to send on a closed
    // stream.
    this.idleTracker.stop();

    // Stop all publications
    for (const [trackAlias] of this.publicationManager) {
      await this.unpublish(trackAlias);
    }

    // Close any remaining GOP streams
    for (const [trackAlias] of this.activeVideoStreams) {
      await this.closeVideoGOPStream(trackAlias);
    }

    // Stop all subscriptions
    for (const sub of this.subscriptionManager.getAll()) {
      await this.unsubscribe(sub.subscriptionId);
    }

    // Clean up transport handlers
    for (const cleanup of this.transportCleanup) {
      cleanup();
    }
    this.transportCleanup = [];

    // Clear managers
    this.subscriptionManager.clear();
    this.publicationManager.clear();
    this.incomingRequestKinds.clear();
    this.incomingNamespaces.clear();
    this.incomingTrackSubs.clear();
    // §8: cancel every pending delivery-timeout so stale timers can't fire
    // after the session is gone.
    this.publisherDeliveryTimeouts.clear();

    // Close underlying transport with the draft-18 session termination code.
    if (this.useWorker && this.transportWorker) {
      this.transportWorker.disconnect(code, reason);
    } else if (this.transport) {
      try { await this.transport.close(code, reason); } catch { /* already closed */ }
    }

    this._state = 'none';
    log.info('Session closed');
  }

  /**
   * Alias of {@link close} for the TC39 explicit-resource-management
   * proposal (`await using session = ...`).  Purely additive — closes with
   * `NO_ERROR` / "Normal closure".
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /**
   * Reset an outgoing subgroup or fetch stream with a draft-18 §15.10.4 Stream Reset Code.
   *
   * This is the low-level primitive publishers use when they want to signal to the
   * subscriber *why* a data stream ended abnormally (DELIVERY_TIMEOUT, TOO_FAR_BEHIND,
   * EXCESSIVE_LOAD, etc.). If a stream is not tracked, this is a no-op.
   *
   * @param trackAlias The publication whose active GOP/subgroup stream should be reset.
   * @param code       The Stream Reset Code to convey to the peer (§15.10.4).
   * @param reason     Optional human-readable reason string forwarded to `writer.abort()`.
   */
  // ─── §8 publisher-side delivery-timeout helpers ─────────────────────────

  /**
   * Effective delivery timeout of a publication: the smaller of the track's
   * and the subscriber's non-zero values (d22 §5.2); none when neither is set.
   */
  private effectiveTimeoutMs(trackAlias: bigint | string, kind: 'subgroup' | 'object'): number | undefined {
    const publication = this.publicationManager.get(trackAlias);
    const trackMs = kind === 'subgroup'
      ? this.publisherTimeoutConfig.get(trackAlias.toString())?.subgroupDeliveryTimeoutMs
      : undefined;
    const subscriberMs = kind === 'subgroup'
      ? publication?.subscriberSubgroupTimeoutMs
      : publication?.subscriberObjectTimeoutMs;
    const set = [trackMs, subscriberMs].filter((ms): ms is number => ms !== undefined && ms > 0);

    return set.length > 0 ? Math.min(...set) : undefined;
  }

  /**
   * Reset a data stream with a Stream Reset Code so it reaches the peer as
   * RESET_STREAM (d22 §11.3.2, §12.5).
   */
  private async abortStreamHandle(
    stream: { writer?: WritableStreamDefaultWriter<Uint8Array>; streamId?: number },
    code: StreamResetErrorCodeDraft18,
  ): Promise<void> {
    if (stream.writer) {
      await stream.writer.abort(streamResetReason(code));
    } else if (stream.streamId !== undefined && this.transportWorker) {
      this.transportWorker.abortStream(stream.streamId, code);
    }
  }

  /**
   * Start the SUBGROUP_DELIVERY_TIMEOUT of a subgroup whose FIN is about to be
   * written (d22 §5.2: it starts once all its objects are published). Returns
   * the key to disarm once the stream is committed, or undefined if none applies.
   */
  private armFinishTimer(
    aliasKey: string,
    stream: { writer?: WritableStreamDefaultWriter<Uint8Array>; streamId?: number; groupId: number },
  ): string | undefined {
    const ms = this.isDraft18 ? this.effectiveTimeoutMs(aliasKey, 'subgroup') : undefined;
    if (ms === undefined) {
      return undefined;
    }

    const key = `pub-fin:${aliasKey}:${stream.groupId}:0`;
    this.finishingStreams.set(key, stream);
    this.publisherDeliveryTimeouts.arm(key, 'subgroup', ms);
    return key;
  }

  private disarmFinishTimer(key: string | undefined): void {
    if (key === undefined) {
      return;
    }
    this.publisherDeliveryTimeouts.disarm(key);
    this.finishingStreams.delete(key);
  }

  /**
   * An object that waited longer than OBJECT_DELIVERY_TIMEOUT before reaching
   * the transport must not be sent (d22 §5.2). The caller resets its stream.
   */
  private objectExpired(trackAlias: bigint, receivedAt: number): boolean {
    const ms = this.effectiveTimeoutMs(trackAlias, 'object');
    return ms !== undefined && performance.now() - receivedAt > ms;
  }

  /** Record an expired object: its group gets no new stream, and the app hears of it. */
  private noteObjectExpired(trackAlias: bigint, metadata: ObjectMetadata): void {
    const publication = this.publicationManager.get(trackAlias);
    if (publication) {
      publication.expiredGroup = metadata.groupId;
    }

    this.emit('delivery-timeout', {
      side: 'publisher',
      reason: 'object',
      resetCode: StreamResetErrorCodeDraft18.DELIVERY_TIMEOUT,
      trackAlias,
      groupId: metadata.groupId,
      subgroupId: 0,
      objectId: metadata.objectId,
    } as DeliveryTimeoutEvent);
  }

  /**
   * Arm a subgroup-delivery deadline for an outgoing publisher stream.
   *
   * Returns the timer key if a timer was armed (so the caller can disarm it
   * on successful completion) or `undefined` if the publication does not
   * have a `deliveryTimeout` configured.
   */
  private armPublisherSubgroupTimer(
    trackAlias: bigint,
    groupId: number,
    subgroupId: number,
  ): string | undefined {
    const aliasKey = trackAlias.toString();
    const config = this.publisherTimeoutConfig.get(aliasKey);
    const ms = config?.subgroupDeliveryTimeoutMs;
    if (!ms || ms <= 0) return undefined;
    const key = `pub-sg:${aliasKey}:${groupId}:${subgroupId}`;
    this.publisherDeliveryTimeouts.arm(key, 'subgroup', ms);
    return key;
  }

  /**
   * Called by the tracker when a publisher-side deadline elapses. Extracts
   * the alias/group/subgroup from the key, aborts the stream (if still
   * open), and emits a `delivery-timeout` event so consumers can react.
   */
  private handlePublisherTimeoutExpiry(
    key: string,
    reason: DeliveryTimeoutReason,
    resetCode: StreamResetErrorCodeDraft18,
  ): void {
    // Keys are `pub-sg:${alias}:${groupId}:${subgroupId}` (draft-16/17, from
    // stream open) or `pub-fin:...` (draft-18/22, from the subgroup's FIN).
    const parts = key.split(':');
    if ((parts[0] !== 'pub-sg' && parts[0] !== 'pub-fin') || parts.length < 4) return;
    const aliasKey = parts[1];
    const groupId = Number(parts[2]);
    const subgroupId = Number(parts[3]);

    log.warn('Delivery timeout expired (publisher)', {
      trackAlias: aliasKey,
      groupId,
      subgroupId,
      reason,
      resetCode,
    });

    // A finished subgroup whose FIN was not committed in time: reset that stream
    const finishing = this.finishingStreams.get(key);
    if (finishing) {
      this.finishingStreams.delete(key);
      void this.abortStreamHandle(finishing, resetCode).catch(() => { /* already gone */ });
    } else if (parts[0] === 'pub-sg') {
      // Best-effort abort — if a GOP stream is still open for this alias, tear
      // it down with the §15.10.4 DELIVERY_TIMEOUT reset code. If no stream is
      // open, resetPublicationStream is a no-op.
      void this.resetPublicationStream(aliasKey, resetCode, 'delivery-timeout').catch((err) => {
        log.debug('resetPublicationStream on timeout failed', {
          aliasKey,
          error: (err as Error).message,
        });
      });
    }

    this.emit('delivery-timeout', {
      side: 'publisher',
      reason,
      resetCode,
      trackAlias: BigInt(aliasKey),
      groupId,
      subgroupId,
    } as DeliveryTimeoutEvent);
  }

  async resetPublicationStream(
    trackAlias: string,
    code: StreamResetErrorCodeDraft18,
    reason?: string,
  ): Promise<void> {
    const existing = this.activeVideoStreams.get(trackAlias);
    if (!existing) {
      log.debug('resetPublicationStream: no active stream', { trackAlias });
      return;
    }
    // Include the symbolic enum name so the peer sees "TOO_FAR_BEHIND" rather
    // than an opaque number when it inspects the abort reason string.
    const codeName = StreamResetErrorCodeDraft18[code] ?? 'UNKNOWN';
    const abortReason = reason ?? `stream-reset code=${code} (${codeName})`;
    try {
      await this.abortStreamHandle(existing, code);
      log.info('Reset publication stream', {
        trackAlias,
        code,
        reason: abortReason,
        groupId: existing.groupId,
        objectCount: existing.objectCount,
      });
    } catch (err) {
      log.warn('Error resetting publication stream', {
        trackAlias,
        error: (err as Error).message,
      });
    } finally {
      // B3 SEC: whether abort succeeded or threw, the stream is no longer
      // ours to hold — release the counter slot.
      this.decrementOpenStreamCount();
    }
    // Draft-18 §11.4.3 stream-reset — surface the code + context so consumers
    // (UI, metrics) can distinguish TOO_FAR_BEHIND / EXCESSIVE_LOAD from
    // §8 DELIVERY_TIMEOUT (which uses the `delivery-timeout` event instead).
    try {
      this.emit('stream-reset', {
        side: 'publisher',
        code,
        reason: abortReason,
        trackAlias: BigInt(trackAlias),
        groupId: existing.groupId,
      } as StreamResetEvent);
    } catch { /* alias may not parse as bigint in test fixtures */ }
    this.activeVideoStreams.delete(trackAlias);
  }

  /**
   * Draft-18 §11.4.3 helper — reset a publication's subgroup stream with the
   * §15.10.4 `TOO_FAR_BEHIND` code. Use when a subscriber is lagging past the
   * publisher's cache window and the publisher wants the subscriber to catch
   * up out-of-band (usually by resubscribing with a later filter).
   */
  async resetPublicationStreamTooFarBehind(
    trackAlias: string,
    reason?: string,
  ): Promise<void> {
    return this.resetPublicationStream(
      trackAlias,
      StreamResetErrorCodeDraft18.TOO_FAR_BEHIND,
      reason,
    );
  }

  /**
   * Draft-18 §11.5.1 — send a Padding Stream: a unidirectional stream whose
   * first varint is the reserved PADDING stream type (0x132B3E28) followed by
   * `bytes` zero-filled payload bytes. Receivers MUST discard.
   *
   * Padding is used to obfuscate traffic patterns (e.g. defeat MP-fingerprinting)
   * without polluting the object stream. The type prefix is not counted toward
   * `bytes`; pass 0 to emit just the type varint.
   */
  async sendPaddingStream(bytes: number): Promise<void> {
    if (!this.isDraft18) {
      throw new Error('sendPaddingStream requires draft-18');
    }
    if (!Number.isInteger(bytes) || bytes < 0) {
      throw new RangeError('bytes must be a non-negative integer');
    }
    const typeBytes = MOQTVarInt.encode(BigInt(StreamTypeDraft18.PADDING));
    const payload = new Uint8Array(typeBytes.length + bytes);
    payload.set(typeBytes);
    // Remaining bytes are already zero-initialized by the Uint8Array constructor.
    // §11.5: padding goes after all control and Object data
    const streamInfo = await this.doCreateStream({ sendOrder: SendOrder.PADDING });
    await this.doWriteStream(streamInfo, payload, /* close */ true);
  }

  /**
   * Draft-18 §11.5.2 — send a Padding Datagram: a datagram whose first varint
   * is the reserved PADDING datagram type (0x132B3E29) followed by `bytes`
   * zero-filled bytes. Receivers MUST discard.
   */
  async sendPaddingDatagram(bytes: number): Promise<void> {
    if (!this.isDraft18) {
      throw new Error('sendPaddingDatagram requires draft-18');
    }
    if (!Number.isInteger(bytes) || bytes < 0) {
      throw new RangeError('bytes must be a non-negative integer');
    }
    const typeBytes = MOQTVarInt.encode(BigInt(DatagramTypeDraft18.PADDING));
    const datagram = new Uint8Array(typeBytes.length + bytes);
    datagram.set(typeBytes);
    await this.doSendDatagram(datagram);
  }

  /**
   * Check the Range Filters of one outgoing request before anything is sent
   * (draft-22 §3.3.2): the draft must be 22, the filters valid, and the Ranges
   * within the peer's MAX_FILTER_RANGES (§9.1.6) counting those `held` stays
   * with, plus the `fill` stream's. Returns what is held once `update` applies.
   */
  private planRangeFilters(
    held: ReadonlyMap<string, number>,
    update?: readonly RangeFilterDraft22[],
    fill?: readonly RangeFilterDraft22[],
  ): Map<string, number> {
    const next = applyRangeFilters(held, update ?? []);
    if (!update?.length && !fill?.length) {
      return next;
    }

    if (!this.isDraft22) {
      throw new Error(`Range filters require draft-22 (§3.3.2), not ${this._draft}`);
    }
    for (const filters of [update ?? [], fill ?? []]) {
      validateRangeFilters(filters);
      if (filters.some((filter) => filter.type === RequestParameterDraft22.TRACK_PROPERTY_FILTER)) {
        throw new Error('TRACK_PROPERTY_FILTER only applies to SUBSCRIBE_TRACKS (§3.3.2)');
      }
    }

    const total = countRanges(fill ?? []) +[...next.values()].reduce((sum, count) => sum + count, 0);
    if (total > this.peerMaxFilterRanges) {
      throw new Error(
        `${total} filter Ranges exceed the peer's MAX_FILTER_RANGES ${this.peerMaxFilterRanges} (§9.1.6)`,
      );
    }

    return next;
  }

  /**
   * Subscribe to a track
   *
   * @param namespace - Track namespace
   * @param trackName - Track name
   * @param options - Subscribe options
   * @param onObject - Callback for received objects
   * @param onEndOfGroup - Callback when END_OF_GROUP is received
   * @returns Subscription ID
   */
  async subscribe(
    namespace: string[],
    trackName: string,
    options?: SubscribeOptions,
    onObject?: SubscriptionObjectCallback,
    onEndOfGroup?: (groupId: number) => void
  ): Promise<number> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespace, 'SUBSCRIBE to');

    // B3 SEC: reject before allocating any request/subscription state.
    this.enforceResourceLimit('subscriptions', this.subscriptionManager.size, this.maxSubscriptions);

    // Refuse Range Filters the draft or the peer's MAX_FILTER_RANGES can't take (§9.1.6).
    const rangeFilterCounts = this.planRangeFilters(new Map(), options?.rangeFilters, options?.fill?.rangeFilters);

    // Refuse a fill this draft can't express before allocating any state.
    const fill = this.isDraft18 ? options?.fill : undefined;
    if (options?.fill && !fill) {
      log.warn('Ignoring SubscribeOptions.fill: draft-14/16 have no fill');
    }
    const fillParameters = fill && this.isDraft22 ? mapFillParameters(fill) : undefined;
    if (fill && !this.isDraft22) {
      mapJoiningFetch(fill);
    }

    // Local counter is small; widen for wire encode and state maps.
    const subscriptionId = this.getNextRequestId();
    const requestId = BigInt(subscriptionId);
    // Draft-14/16: the subscriber chooses the alias. Draft-18/22: the publisher does, in
    // SUBSCRIBE_OK or PUBLISH, so there is none until then (d22 §3.1.3).
    const trackAlias = this.isDraft18 ? undefined : requestId;

    const fullTrackNameForLog = [...namespace, trackName].join('/');
    log.info('Subscribing', {
      namespace,
      namespaceElements: namespace.length,
      trackName,
      fullTrackName: fullTrackNameForLog,
      subscriptionId,
      isDraft18: this.isDraft18,
    });

    // Create subscription
    const subscription: InternalSubscription = {
      subscriptionId,
      requestId,
      namespace,
      trackName,
      trackAlias,
      paused: false,
      onObject,
      onEndOfGroup,
      groupOrder: options?.groupOrder,
      rangeFilterCounts,
      drainMs: Math.max(options?.subgroupDeliveryTimeout ?? 0, options?.objectDeliveryTimeout ?? 0),
    };
    this.subscriptionManager.add(subscription);

    if (this.isDraft18) {
      // Draft-22 §3.4: the SUBSCRIBE's fill stream carries its Request ID.
      if (fillParameters) {
        this.registerFill(requestId, subscription, fillParameters);
      }

      // Draft-18: Send SUBSCRIBE on a new bidirectional stream
      try {
        await this.subscribeDraft18(requestId, namespace, trackName, options, fillParameters);

        if (fill && !this.isDraft22) {
          await this.requestFill(subscriptionId, fill);
        }
      } catch (err) {
        // A failed SUBSCRIBE leaves nothing behind (d22 §3.1.2)
        this.subscriptionManager.remove(subscriptionId);
        this.dropFillStream(requestId);
        throw err;
      }
    } else {
      // Draft-16 exposes only LATEST_GROUP and ABSOLUTE_START on the wire. Any
      // draft-18-only filter selection collapses to ABSOLUTE_START when it has
      // a start location, otherwise LATEST_GROUP.
      const wantsAbsolute =
        options?.filterType === 'absolute' ||
        options?.filterType === 'absolute-start' ||
        options?.filterType === 'absolute-range';
      const filterType = wantsAbsolute
        ? FilterType.ABSOLUTE_START
        : FilterType.LATEST_GROUP;
      const startGroup = options?.startGroup ?? 0;
      const startObject = options?.startObject ?? 0;

      // Send SUBSCRIBE message (draft-14/16)
      const subscribeMessage: SubscribeMessage = {
        type: MessageType.SUBSCRIBE,
        requestId,
        trackAlias: trackAlias!,
        fullTrackName: { namespace, trackName },
        subscriberPriority: options?.priority ?? 128,
        groupOrder: options?.groupOrder ?? GroupOrder.ASCENDING,
        filterType,
        startGroup: filterType === FilterType.ABSOLUTE_START ? BigInt(startGroup) : undefined,
        startObject: filterType === FilterType.ABSOLUTE_START ? BigInt(startObject) : undefined,
        parameters: new Map(),
      };

      // Add per-request auth token if provided
      if (options?.authToken) {
        const authData = encodeRequestAuthTokenBytes(options.authToken);
        subscribeMessage.parameters!.set(RequestParameter.AUTHORIZATION_TOKEN, authData);
      }

      const subscribeBytes = this.codec.encodeControlMessage(subscribeMessage);

      const hexBytes = Array.from(subscribeBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
      log.info('SUBSCRIBE bytes', { length: subscribeBytes.length, hex: hexBytes });

      await this.doSendControl(subscribeBytes);
      log.info('Sent SUBSCRIBE message', {
        requestId: requestId.toString(),
        trackAlias: trackAlias!.toString(),
        namespace: namespace.join('/'),
        trackName,
      });
      this.emitMessageSent('SUBSCRIBE', subscribeBytes.length, `${namespace.join('/')}/${trackName}`, { requestId: requestId.toString(), trackAlias: trackAlias!.toString() });
    }

    log.info('Subscription started', { subscriptionId });
    return subscriptionId;
  }

  /**
   * Draft-18: Subscribe using per-request bidirectional stream
   */
  private async subscribeDraft18(
    requestId: bigint,
    namespace: string[],
    trackName: string,
    options?: SubscribeOptions,
    fill?: FillParametersDraft22,
  ): Promise<void> {
    const parameters = new Map<number, Uint8Array>();
    addSubscribeTimeoutParams(parameters, options);
    const authBytes = options?.authToken ? encodeDraft18AuthBytes(options.authToken) : undefined;
    // §8.9: draft-22 carries Authorization Tokens in `authTokens`, which may repeat
    if (authBytes && !this.isDraft22) {
      parameters.set(RequestParameterDraft18.AUTHORIZATION_TOKEN, authBytes);
    }
    // §7 / §10.2 — advertise subscriber-side scheduling hints when the caller
    // provided them. Publisher schedulers use these to derive `sendOrder`.
    if (options?.priority !== undefined) {
      parameters.set(
        RequestParameterDraft18.SUBSCRIBER_PRIORITY,
        new Uint8Array([Math.max(0, Math.min(0xff, Math.floor(options.priority)))]),
      );
    }
    // §9.20.8: always sent, so a fill stream (which can arrive before
    // SUBSCRIBE_OK) decodes Group ID Delta in an order we know.
    parameters.set(
      RequestParameterDraft18.GROUP_ORDER,
      new Uint8Array([options?.groupOrder === GroupOrder.DESCENDING ? 2 : 1]),
    );

    // §9.20.9: draft-22 carries the filter as LOCATION_FILTER, with different type values
    let subscribeMessage: SubscribeMessageDraft18 | SubscribeMessageDraft22;
    if (this.isDraft22) {
      subscribeMessage = {
        type: MessageTypeDraft22.SUBSCRIBE,
        requestId,
        trackNamespace: namespace,
        trackName,
        forwardState: true,
        locationFilter: mapLocationFilter(options),
        fill,
        rangeFilters: options?.rangeFilters?.length ? options.rangeFilters : undefined,
        authTokens: authBytes ? [authBytes] : undefined,
        parameters,
      };
    } else {
      const { filter, startLocation, endGroupDelta } = mapSubscribeFilter(options);

      subscribeMessage = {
        type: MessageTypeDraft18.SUBSCRIBE,
        requestId,
        trackNamespace: namespace,
        trackName,
        forwardState: true,
        filter,
        startLocation,
        endGroupDelta,
        parameters,
      };
    }

    const encoded = this.codec.encodeControlMessage(subscribeMessage);
    const subHex = Array.from(encoded).map(b => b.toString(16).padStart(2, '0')).join(' ');
    log.info('Sent SUBSCRIBE', {
      requestId: requestId.toString(),
      namespace: namespace.join('/'),
      trackName,
      hex: subHex,
      length: encoded.length,
    });
    this.emitMessageSent('SUBSCRIBE', encoded.length, `${namespace.join('/')}/${trackName}`, { requestId: requestId.toString() });

    const response = await this.sendRequestAndWaitResponse(encoded, requestId, 'subscribe');

    if (response.type === MessageTypeDraft18.SUBSCRIBE_OK) {
      const subscribeOk = response as SubscribeOkMessageDraft18;
      const relayTrackAlias = subscribeOk.trackAlias ?? subscribeOk.requestId;
      log.info('Received SUBSCRIBE_OK', {
        trackAlias: relayTrackAlias.toString(),
        largestGroup: subscribeOk.largestLocation?.group.toString(),
        largestObject: subscribeOk.largestLocation?.object.toString(),
      });
      const fault = this.checkTrackProperties(subscribeOk.trackProperties, 'SUBSCRIBE_OK');
      if (fault === TrackPropertyFault.INVALID) {
        throw new Error('SUBSCRIBE_OK has invalid Track Properties');
      }
      if (fault !== undefined) {
        // Draft-22 §3.7, draft-23 §12.1: the track is not processed, so the subscription is cancelled
        await this.abortRequestStream(requestId);
        const { code, reason } = trackRefusal(fault);
        throw new RequestRejectedError(`SUBSCRIBE failed: ${reason}`, code, reason);
      }
      const sub = this.subscriptionManager.findByRequestId(requestId);
      if (sub && !this.acceptTrackAlias(relayTrackAlias, sub.namespace, sub.trackName, sub.subscriptionId)) {
        throw new Error(`SUBSCRIBE_OK reuses Track Alias ${relayTrackAlias.toString()}`);
      }
      // The publisher's alias is what its data streams carry
      if (sub) {
        this.subscriptionManager.updateTrackAlias(sub.subscriptionId, relayTrackAlias);
      }
      if (sub) {
        // An omitted LARGEST_OBJECT means no Object was published; {0, 0} is the first one
        const largestGroup = subscribeOk.largestLocation?.group ?? 0n;
        const largestObject = subscribeOk.largestLocation?.object ?? 0n;
        const contentExists = subscribeOk.largestLocation !== undefined;
        const properties = parseTrackProperties(subscribeOk.trackProperties);
        sub.dynamicGroups = properties?.dynamicGroups === true;
        sub.drainMs = Math.max(
          sub.drainMs ?? 0,
          properties?.subgroupDeliveryTimeoutMs ?? 0,
          properties?.objectDeliveryTimeoutMs ?? 0,
        );
        sub.largestGroup = contentExists ? narrowBigIntToNumber(largestGroup, 'SUBSCRIBE_OK.largestGroup') : undefined;
        this.emit('subscribe-ok', {
          subscriptionId: sub.subscriptionId,
          requestId,
          trackAlias: relayTrackAlias,
          contentExists,
          largestGroupId: contentExists ? largestGroup : undefined,
          largestObjectId: contentExists ? largestObject : undefined,
          trackProperties: parseTrackProperties(subscribeOk.trackProperties),
        } as SubscribeOkEvent);
      }
    } else if (response.type === MessageTypeDraft18.REQUEST_ERROR) {
      const error = response as RequestErrorMessageDraft18;
      log.error('Received REQUEST_ERROR', {
        requestId: error.requestId.toString(),
        errorCode: error.errorCode,
        reasonPhrase: error.reasonPhrase,
      });
      await this.closeRequestStream(requestId);
      throw this.rejection('SUBSCRIBE', error);
    }
  }

  /**
   * Draft-18: Publish using per-request bidirectional stream
   */
  private async publishDraft18(
    requestId: bigint,
    namespace: string[],
    trackName: string,
    trackAlias: bigint,
    options?: PublishOptions,
    subscribeTracksId?: bigint,
  ): Promise<void> {
    const trackProperties = buildTrackProperties({
      subgroupDeliveryTimeout: options?.deliveryTimeout,
      maxCacheDuration: options?.maxCacheDuration,
      priority: options?.priority,
      groupOrder: options?.groupOrder,
      dynamicGroups: options?.dynamicGroups,
    });
    // LARGEST_OBJECT is omitted until Objects have been published (d22 §9.20.17, d18 §10.2.11)
    const largestLocation = this.publicationManager.largestOf(namespace, trackName);
    // §8.9: draft-22 carries Authorization Tokens in `authTokens`, which may repeat
    const authBytes = options?.authToken ? encodeDraft18AuthBytes(options.authToken) : undefined;
    const publishMessage: PublishMessageDraft18 | PublishMessageDraft22 = this.isDraft22
      ? {
        type: MessageTypeDraft22.PUBLISH,
        requestId,
        trackAlias,
        trackNamespace: namespace,
        trackName,
        forwardState: true,
        largestLocation,
        subscribeTracksId,
        authTokens: authBytes ? [authBytes] : undefined,
        trackProperties,
      }
      : {
        type: MessageTypeDraft18.PUBLISH,
        requestId,
        trackAlias,
        trackNamespace: namespace,
        trackName,
        forwardState: true,
        largestLocation,
        parameters: authBytes ? new Map([[RequestParameterDraft18.AUTHORIZATION_TOKEN, authBytes]]) : undefined,
        trackProperties,
      };

    const encoded = this.codec.encodeControlMessage(publishMessage);
    const pubHex = Array.from(encoded).map(b => b.toString(16).padStart(2, '0')).join(' ');
    log.info('Sent PUBLISH', {
      requestId: requestId.toString(),
      trackAlias: trackAlias.toString(),
      namespace: namespace.join('/'),
      trackName,
      hex: pubHex,
      length: encoded.length,
    });

    const response = await this.sendRequestAndWaitResponse(encoded, requestId, 'publish');

    if (response.type === MessageTypeDraft18.REQUEST_OK) {
      const ok = response as RequestOkMessageDraft18;
      const expiresMs = ok.expires !== undefined ? Number(ok.expires) : undefined;
      log.info('Received REQUEST_OK for PUBLISH', { requestId: requestId.toString(), expiresMs });
      // Draft-18 §5.1: a subscriber can start the subscription paused with FORWARD=0 in PUBLISH_OK
      if (ok.forwardState === false) {
        this.publicationManager.setForwardByRequestId(requestId, 0);
      }
      // §10.2.9: the PUBLISH_OK filter picks the Objects to send; omitted is unfiltered
      const publication = this.publicationManager.getByRequestId(requestId);
      if (publication && ok.filter !== undefined) {
        const largest = this.publicationManager.largestOf(namespace, trackName);
        publication.filter = resolveSubscriptionFilter(ok.filter, ok.startLocation, ok.endGroupDelta, largest);
      }
      this.emit('request-ok', { requestId, requestKind: 'publish', expiresMs } as RequestOkEvent);
      if (!options?.skipForwardWait) {
        log.info('PUBLISH accepted, starting immediately');
      }
    } else if (response.type === MessageTypeDraft18.REQUEST_ERROR) {
      const error = response as RequestErrorMessageDraft18;
      log.error('Received REQUEST_ERROR for PUBLISH', {
        requestId: error.requestId.toString(),
        errorCode: error.errorCode,
        reasonPhrase: error.reasonPhrase,
      });
      await this.closeRequestStream(requestId);
      throw this.rejection('PUBLISH', error);
    }
  }

  /**
   * Unsubscribe from a track
   *
   * @param subscriptionId - Subscription ID to cancel
   */
  async unsubscribe(subscriptionId: number): Promise<void> {
    const subscription = this.subscriptionManager.get(subscriptionId);
    if (!subscription) {
      log.warn('No subscription found', { subscriptionId });
      return;
    }

    log.info('Unsubscribing', { subscriptionId });

    await this.endFillStreams(subscriptionId);

    if (this.isDraft18) {
      // Draft-22 §3.1, draft-18 §5.1: the subscriber terminates a subscription
      // by STOP_SENDING (§6.4.2.3); a FORWARD=0 update only pauses it.
      await this.abortRequestStream(subscription.requestId);
    } else {
      // Draft-14/16: Send UNSUBSCRIBE message
      const unsubscribeMessage = {
        type: MessageType.UNSUBSCRIBE as const,
        requestId: BigInt(subscription.requestId),
      };

      try {
        const unsubscribeBytes = this.codec.encodeControlMessage(unsubscribeMessage);
        await this.doSendControl(unsubscribeBytes);
        log.info('Sent UNSUBSCRIBE message', { requestId: subscription.requestId });
      } catch (err) {
        log.error('Failed to send UNSUBSCRIBE message', { error: (err as Error).message });
      }
    }

    // Remove from manager
    this.deleteSubscriptionState(subscription);
    log.info('Unsubscribed', { subscriptionId });
  }

  // ============================================================================
  // FETCH Methods (DVR/Rewind Support)
  // ============================================================================

  /**
   * Fetch historical objects from a track
   *
   * Use this to request a specific range of past objects for DVR/rewind functionality.
   * Objects are delivered via 'fetch-object' events, completion via 'fetch-complete'.
   *
   * @param namespace - Track namespace
   * @param trackName - Track name
   * @param range - Range of objects to fetch (startGroup/Object to endGroup/Object)
   * @param options - Fetch options
   * @param onObject - Optional callback for received objects
   * @returns Fetch request ID
   *
   * @example
   * ```typescript
   * // Fetch objects from group 10 to group 20
   * const fetchId = await session.fetch(
   *   ['conference', 'room-1', 'media'],
   *   'video',
   *   { startGroup: 10, startObject: 0, endGroup: 20, endObject: 0 },
   *   {},
   *   (data, groupId, objectId) => {
   *     console.log('Fetched object:', { groupId, objectId, bytes: data.length });
   *   }
   * );
   *
   * // Listen for completion
   * session.on('fetch-complete', (event) => {
   *   if (event.requestId === fetchId) {
   *     console.log('Fetch complete, largest group:', event.largestGroupId);
   *   }
   * });
   * ```
   */
  async fetch(
    namespace: string[],
    trackName: string,
    range: FetchRange,
    options?: FetchOptions,
    onObject?: (data: Uint8Array, groupId: number, objectId: number) => void
  ): Promise<bigint> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespace, 'FETCH from');
    this.planRangeFilters(new Map(), options?.rangeFilters);

    // Local counter is a small `number` (starts at 0/1, +2 per draft-16/18 request).
    // Widen to `bigint` immediately so downstream state, wire encode, and callback
    // comparisons all operate on the 62-bit varint type — no silent precision loss
    // for long-lived sessions.
    const requestId = BigInt(this.getNextRequestId());

    return this.sendFetch(requestId, namespace, trackName, range, options, onObject);
  }

  /** Send a FETCH under an already allocated Request ID. */
  private async sendFetch(
    requestId: bigint,
    namespace: string[],
    trackName: string,
    range: FetchRange,
    options?: FetchOptions,
    onObject?: (data: Uint8Array, groupId: number, objectId: number) => void
  ): Promise<bigint> {
    const fullTrackNameStr = [...namespace, trackName].join('/');

    log.info('Fetching historical objects', {
      namespace: namespace.join('/'),
      trackName,
      fullTrackName: fullTrackNameStr,
      range,
      requestId: requestId.toString(),
    });

    // Create fetch info
    const fetchInfo: FetchInfo = {
      requestId,
      namespace,
      trackName,
      range,
      completed: false,
    };
    this.activeFetches.set(requestId, fetchInfo);

    // Register object callback before wire send so no deliveries race us.
    if (onObject) {
      const handler = (event: FetchObjectEvent) => {
        if (event.requestId === requestId) {
          onObject(event.data, event.groupId, event.objectId);
        }
      };
      this.on('fetch-object', handler);
    }

    if (this.isDraft18) {
      await this.fetchDraft18(requestId, namespace, trackName, range, options);
    } else {
      // Draft-16 §7.4 End Location is exclusive on the wire: endObject == 0
      // means the whole End Group; endObject == N means objects 0..N-1. The
      // public FetchRange.endObject is inclusive, but callers use the sentinel
      // 0 to mean "whole group" (the spec's own semantics), so we only apply
      // the inclusive→exclusive +1 when the caller provided a specific object
      // index. See the matching draft-18 conversion in fetchDraft18() below.
      const wireEndObject = range.endObject === 0 ? 0 : range.endObject + 1;
      const fetchMessage: FetchMessage = {
        type: MessageType.FETCH,
        requestId,
        fullTrackName: { namespace, trackName },
        subscriberPriority: options?.priority ?? 128,
        groupOrder: options?.groupOrder ?? GroupOrder.ASCENDING,
        startGroup: BigInt(range.startGroup),
        startObject: BigInt(range.startObject),
        endGroup: BigInt(range.endGroup),
        endObject: BigInt(wireEndObject),
        parameters: new Map(),
      };

      const fetchBytes = this.codec.encodeControlMessage(fetchMessage);
      const hexBytes = Array.from(fetchBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
      log.info('FETCH bytes', { length: fetchBytes.length, hex: hexBytes });

      await this.doSendControl(fetchBytes);
      log.info('Sent FETCH message', {
        requestId: requestId.toString(),
        namespace: namespace.join('/'),
        trackName,
        range,
      });
      this.emitMessageSent('FETCH', fetchBytes.length, `${namespace.join('/')}/${trackName} (${range.startGroup},${range.startObject})-(${range.endGroup},${range.endObject})`, { requestId: requestId.toString(), range });
    }

    return requestId;
  }

  /**
   * Draft-18: FETCH on a per-request bidirectional stream (spec §7.4).
   *
   * Sends FETCH, then reads the peer's response on the same bidi stream.
   * FETCH_OK / REQUEST_OK completes the request and lets the relay open a
   * unidirectional data stream (FETCH_HEADER 0x05) for the objects.
   * REQUEST_ERROR surfaces failure via the fetch-error event.
   */
  private async fetchDraft18(
    requestId: bigint,
    namespace: string[],
    trackName: string,
    range: FetchRange,
    options?: FetchOptions,
  ): Promise<void> {
    const fetchMessage = this.isDraft22
      ? this.buildFetchDraft22(requestId, namespace, trackName, range, options)
      : this.buildFetchDraft18(requestId, namespace, trackName, range, options);

    // §11.4.1.1: the data stream needs the Group Order to apply Group ID Delta.
    this.objectRouter.setFetchGroupOrder(requestId, fetchMessage.groupOrder);

    const encoded = this.codec.encodeControlMessage(fetchMessage);
    const fetchHex = Array.from(encoded).map(b => b.toString(16).padStart(2, '0')).join(' ');
    log.info('Sent FETCH', {
      requestId: requestId.toString(),
      namespace: namespace.join('/'),
      trackName,
      range,
      hex: fetchHex,
      length: encoded.length,
    });
    this.emitMessageSent('FETCH', encoded.length, `${namespace.join('/')}/${trackName} (${range.startGroup},${range.startObject})-(${range.endGroup},${range.endObject})`, { requestId: requestId.toString(), range });

    const response = await this.sendRequestAndWaitResponse(encoded, requestId, 'fetch');

    if (this.isDraft23 && response.type === MessageTypeDraft18.REQUEST_OK) {
      await this.acceptFetchOkDraft23(requestId, response as RequestOkMessageDraft18, range);
    } else if (response.type === MessageTypeDraft18.FETCH_OK) {
      const fetchOk = response as _FetchOkMessageDraft18;
      const fault = this.checkTrackProperties(fetchOk.trackProperties, 'FETCH_OK');
      if (fault === TrackPropertyFault.INVALID) {
        return;
      }
      if (fault !== undefined) {
        await this.cancelFetchForProperties(requestId, fault);
        return;
      }
      log.info('Received FETCH_OK', {
        requestId: requestId.toString(),
        endGroup: fetchOk.endLocation.group.toString(),
        endObject: fetchOk.endLocation.object.toString(),
        endOfTrack: fetchOk.endOfTrack,
      });
      const end = this.fetchOkEnd(fetchOk.endLocation);
      const isJoining = options?.fetchType !== undefined && options.fetchType !== FetchTypeDraft18.STANDALONE;
      const endsBeforeStart = end.group < BigInt(range.startGroup)
        || (end.group === BigInt(range.startGroup) && end.object !== undefined && end.object < BigInt(range.startObject));
      if (!isJoining && endsBeforeStart) {
        // d22 §9.12, d18 §10.13: an End Location before the FETCH's Start Location
        const reason = `FETCH_OK End Location ${end.group}/${end.object} is before the Start Location`;
        void this.close({ code: SessionErrorCodeDraft18.PROTOCOL_VIOLATION, reason }).catch(() => {});
        return;
      }
      const info = this.activeFetches.get(requestId);
      if (info) {
        info.completed = true;
        info.largestGroupId = end.group;
        info.largestObjectId = end.object;
        info.endOfTrack = fetchOk.endOfTrack;
      }
      this.emit('fetch-complete', {
        requestId,
        largestGroupId: end.group,
        largestObjectId: end.object,
        endOfTrack: fetchOk.endOfTrack,
      } as FetchCompleteEvent);
    } else if (response.type === MessageTypeDraft18.REQUEST_OK) {
      // Some relays send REQUEST_OK to accept the fetch and later stream data.
      const ok = response as RequestOkMessageDraft18;
      const expiresMs = ok.expires !== undefined ? Number(ok.expires) : undefined;
      log.info('Received REQUEST_OK for FETCH', { requestId: requestId.toString(), expiresMs });
      this.emit('request-ok', { requestId, requestKind: 'fetch', expiresMs } as RequestOkEvent);
    } else if (response.type === MessageTypeDraft18.REQUEST_ERROR) {
      const error = response as RequestErrorMessageDraft18;
      log.error('Received REQUEST_ERROR for FETCH', {
        requestId: requestId.toString(),
        errorCode: error.errorCode,
        reasonPhrase: error.reasonPhrase,
      });
      this.activeFetches.delete(requestId);
      this.objectRouter.clearFetchGroupOrder(requestId);
      await this.closeRequestStream(requestId);
      const rejected = this.rejection('FETCH', error);
      this.emit('fetch-error', {
        requestId,
        errorCode: error.errorCode,
        reason: error.reasonPhrase,
        retryAfterMs: rejected.retryAfterMs,
        redirect: rejected.redirect,
      } as FetchErrorEvent);
    } else {
      log.warn('Unexpected response to FETCH', {
        requestId: requestId.toString(),
        responseType: response.type,
      });
    }
  }

  /**
   * Draft-23 §3.2, §9.3: a FETCH is answered with REQUEST_OK. The response
   * ends at LARGEST_OBJECT when that is inside the requested range (the
   * publisher then MUST include it), else at the requested end. End of Track
   * is no longer in the response: the data stream's End of Track indicator
   * carries it (`fetch-stream-complete`).
   */
  private async acceptFetchOkDraft23(requestId: bigint, ok: RequestOkMessageDraft18, range: FetchRange): Promise<void> {
    const fault = this.checkTrackProperties(ok.trackProperties, 'FETCH_OK');
    if (fault === TrackPropertyFault.INVALID) {
      return;
    }
    if (fault !== undefined) {
      await this.cancelFetchForProperties(requestId, fault);
      return;
    }

    const largest = ok.largestLocation;
    const startGroup = BigInt(range.startGroup);
    if (largest && (largest.group < startGroup || (largest.group === startGroup && largest.object < BigInt(range.startObject)))) {
      // LARGEST_OBJECT is only sent when it lies inside the range
      const reason = `FETCH response LARGEST_OBJECT ${largest.group}/${largest.object} is before the Start Location`;
      void this.close({ code: terminationCodeFor('invalid-field', this._draft), reason }).catch(() => {});
      return;
    }

    // `endObject == 0` asks for the whole End Group, which names no Object
    const end = largest ?? {
      group: BigInt(range.endGroup),
      object: range.endObject === 0 ? undefined : BigInt(range.endObject),
    };
    const expiresMs = ok.expires !== undefined ? Number(ok.expires) : undefined;
    log.info('Received REQUEST_OK for FETCH', {
      requestId: requestId.toString(),
      endGroup: end.group.toString(),
      endObject: end.object?.toString(),
      largestInRange: largest !== undefined,
      expiresMs,
    });

    const info = this.activeFetches.get(requestId);
    if (info) {
      info.completed = true;
      info.largestGroupId = end.group;
      info.largestObjectId = end.object;
      info.endOfTrack = false;
    }
    this.emit('request-ok', { requestId, requestKind: 'fetch', expiresMs } as RequestOkEvent);
    this.emit('fetch-complete', {
      requestId,
      largestGroupId: end.group,
      largestObjectId: end.object,
      endOfTrack: false,
    } as FetchCompleteEvent);
  }

  /**
   * The last Object FETCH_OK covers. Draft-22 sends it inclusive (§9.12);
   * draft-18 sends the last Object plus 1, or 0 for the whole End Group
   * (§10.13), which names no Object (`object` undefined).
   */
  private fetchOkEnd(endLocation: { group: bigint; object: bigint }): { group: bigint; object?: bigint } {
    if (this.isDraft22) {
      return endLocation;
    }

    return {
      group: endLocation.group,
      object: endLocation.object === 0n ? undefined : endLocation.object - 1n,
    };
  }

  /** Draft-18 §10.12: FETCH with Fetch Type and raw start/end Locations. */
  private buildFetchDraft18(
    requestId: bigint,
    namespace: string[],
    trackName: string,
    range: FetchRange,
    options?: FetchOptions,
  ): FetchMessageDraft18 {
    // Draft-18 endLocation is *exclusive* per spec §7.5 (relays such as moxygen
    // decrement the object component to derive the inclusive "last" location).
    // The API's FetchRange.endObject is inclusive, so we bump the wire value
    // by one before encoding. `endObject == 0` is the caller's "whole End
    // Group" sentinel (also spec-compliant on the wire), so leave it as 0.
    const fetchType = options?.fetchType ?? FetchTypeDraft18.STANDALONE;
    const isJoining =
      fetchType === FetchTypeDraft18.JOINING_RELATIVE ||
      fetchType === FetchTypeDraft18.JOINING_ABSOLUTE;
    if (isJoining && options?.subscribeRequestId === undefined) {
      throw new Error('Joining FETCH requires options.subscribeRequestId');
    }
    // §10.12.3: a standalone FETCH ends at or after its start; endObject 0 is the whole End Group
    const endsBeforeStart = range.endGroup < range.startGroup
      || (range.endGroup === range.startGroup && range.endObject !== 0 && range.endObject < range.startObject);
    if (!isJoining && endsBeforeStart) {
      throw new Error(`FETCH end ${range.endGroup}/${range.endObject} is before start ${range.startGroup}/${range.startObject}`);
    }
    const parameters = new Map<number, Uint8Array>();
    addFetchTimeoutParams(parameters, options);
    if (options?.authToken) {
      parameters.set(
        RequestParameterDraft18.AUTHORIZATION_TOKEN,
        encodeDraft18AuthBytes(options.authToken),
      );
    }
    return {
      type: MessageTypeDraft18.FETCH,
      requestId,
      fetchType,
      joiningFlag: isJoining,
      subscribeRequestId: options?.subscribeRequestId,
      joiningStart: options?.joiningStart ?? 0n,
      trackNamespace: namespace,
      trackName,
      subscriberPriority: options?.priority ?? 128,
      groupOrder: options?.groupOrder ?? GroupOrder.ASCENDING,
      startLocation: {
        group: BigInt(range.startGroup),
        object: BigInt(range.startObject),
      },
      endLocation: {
        group: BigInt(range.endGroup),
        object: BigInt(range.endObject === 0 ? 0 : range.endObject + 1),
      },
      parameters: parameters.size > 0 ? parameters : undefined,
    };
  }

  /**
   * Draft-22 §9.11: FetchRange becomes a LOCATION_FILTER. The end is
   * inclusive, so unlike draft-18 no +1 is applied; `endObject == 0` keeps
   * its "whole End Group" meaning via ABSOLUTE_START_GROUP_END.
   */
  private buildFetchDraft22(
    requestId: bigint,
    namespace: string[],
    trackName: string,
    range: FetchRange,
    options?: FetchOptions,
  ): FetchMessageDraft22 {
    const fetchType = options?.fetchType ?? FetchTypeDraft18.STANDALONE;
    if (fetchType !== FetchTypeDraft18.STANDALONE) {
      throw new Error('joining FETCH not supported in draft-22');
    }
    if (range.endGroup < range.startGroup) {
      throw new Error(`FETCH endGroup ${range.endGroup} is before startGroup ${range.startGroup}`);
    }

    const groupOrder = options?.groupOrder ?? GroupOrder.ASCENDING;
    const wholeEndGroup = range.endObject === 0;

    return {
      type: MessageTypeDraft22.FETCH,
      requestId,
      trackNamespace: namespace,
      trackName,
      subscriberPriority: options?.priority ?? 128,
      groupOrder,
      locationFilter: {
        type: wholeEndGroup
          ? LocationFilterTypeDraft22.ABSOLUTE_START_GROUP_END
          : LocationFilterTypeDraft22.ABSOLUTE_RANGE,
        startLocation: { group: BigInt(range.startGroup), object: BigInt(range.startObject) },
        endGroupDelta: BigInt(range.endGroup - range.startGroup),
        endObject: wholeEndGroup ? undefined : BigInt(range.endObject),
      },
      // §9.20.5: 0 is meaningful (only immediately available Objects)
      fillTimeoutMs: options?.fillTimeout !== undefined ? BigInt(options.fillTimeout) : undefined,
      rangeFilters: options?.rangeFilters?.length ? options.rangeFilters : undefined,
      authTokens: options?.authToken ? [encodeDraft18AuthBytes(options.authToken)] : undefined,
    };
  }

  /**
   * Cancel an in-progress fetch
   *
   * @param requestId - Fetch request ID to cancel
   */
  async cancelFetch(requestId: bigint | number): Promise<void> {
    const rid = typeof requestId === 'bigint' ? requestId : BigInt(requestId);
    const fetchInfo = this.activeFetches.get(rid);
    if (!fetchInfo) {
      log.warn('No fetch found to cancel', { requestId: rid.toString() });
      return;
    }

    log.info('Cancelling fetch', { requestId: rid.toString() });

    // Stop delivery and STOP_SENDING the data stream, now or when it arrives
    this.objectRouter.cancelFetchStream(rid);

    if (this.isDraft18) {
      // Draft-18 has no FETCH_CANCEL message; the equivalent is REQUEST_UPDATE
      // with forwardState=false, which terminates delivery for this requestId.
      // The relay resets the fetch data stream in response; fire-and-forget.
      // Draft-22 cancels by aborting the request stream (§3.2.4, §6.4.2.3);
      // FORWARD is not allowed in a FETCH update.
      if (!this.isDraft22) {
        try {
          await this.sendRequestUpdate(rid, false, { awaitAck: false });
          log.info('Sent REQUEST_UPDATE (forwardState=false) as FETCH cancel', { requestId: rid.toString() });
        } catch (err) {
          log.error('Failed to send REQUEST_UPDATE for FETCH cancel', { error: (err as Error).message });
        }
      }
      await this.abortRequestStream(rid);
    } else {
      // Draft-14/16 send a dedicated FETCH_CANCEL message.
      const cancelMessage: FetchCancelMessage = {
        type: MessageType.FETCH_CANCEL,
        requestId: rid,
      };

      try {
        const cancelBytes = this.codec.encodeControlMessage(cancelMessage);
        await this.doSendControl(cancelBytes);
        log.info('Sent FETCH_CANCEL message', { requestId: rid.toString() });
      } catch (err) {
        log.error('Failed to send FETCH_CANCEL message', { error: (err as Error).message });
      }
    }

    // Remove from active fetches
    this.activeFetches.delete(rid);
    this.fetchStreamBuffers.delete(rid);
    this.objectRouter.clearFetchGroupOrder(rid);
    log.info('Fetch cancelled', { requestId: rid.toString() });
  }

  /**
   * Get active fetch info
   */
  getFetch(requestId: bigint | number): FetchInfo | undefined {
    const rid = typeof requestId === 'bigint' ? requestId : BigInt(requestId);
    return this.activeFetches.get(rid);
  }

  /**
   * Get all active fetches
   */
  getActiveFetches(): FetchInfo[] {
    return Array.from(this.activeFetches.values());
  }

  // ============================================================================
  // Track Status (for live edge tracking)
  // ============================================================================

  /**
   * Request the current status of a track
   *
   * Used to determine the live edge position for DVR/trick play.
   * Returns the last known group and object IDs if the track is in progress.
   *
   * @param namespace - Track namespace
   * @param trackName - Track name
   * @param timeoutMs - Timeout in milliseconds (default: 5000)
   * @returns Track status info including lastGroupId and lastObjectId
   *
   * @example
   * ```typescript
   * const status = await session.requestTrackStatus(
   *   ['conference', 'meeting123'],
   *   'video'
   * );
   * if (status.statusCode === TrackStatusCode.IN_PROGRESS) {
   *   console.log('Live edge:', status.lastGroupId, status.lastObjectId);
   * }
   * ```
   */
  async requestTrackStatus(
    namespace: string[],
    trackName: string,
    timeoutMs = 5000
  ): Promise<TrackStatusOkMessage> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }

    if (this.isDraft18) {
      // Draft-22 §9.13: TRACK_STATUS has its own request stream and a REQUEST_OK reply.
      const status = await this.trackStatus(namespace, trackName, timeoutMs);

      return {
        type: MessageType.TRACK_STATUS_OK,
        requestId: status.requestId,
        statusCode: status.latestGroup === undefined ? TrackStatusCode.NOT_YET_BEGUN : TrackStatusCode.IN_PROGRESS,
        lastGroupId: status.latestGroup,
        lastObjectId: status.latestObject,
      };
    }

    // Local counter is small; widen to bigint for wire varint + state map key.
    const requestId = BigInt(this.getNextRequestId());

    log.info('Requesting track status', {
      namespace: namespace.join('/'),
      trackName,
      requestId: requestId.toString(),
    });

    // Build TRACK_STATUS message
    const trackStatusMessage: TrackStatusMessage = {
      type: MessageType.TRACK_STATUS,
      requestId,
      fullTrackName: { namespace, trackName },
    };

    const bytes = this.codec.encodeControlMessage(trackStatusMessage);
    await this.doSendControl(bytes);

    log.info('Sent TRACK_STATUS message', { requestId: requestId.toString() });

    // Wait for TRACK_STATUS_OK or TRACK_STATUS_ERROR
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.trackStatusCallbacks.delete(requestId);
        reject(new Error(`TRACK_STATUS request ${requestId.toString()} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.trackStatusCallbacks.set(requestId, {
        resolve: (status: TrackStatusOkMessage) => {
          clearTimeout(timer);
          this.trackStatusCallbacks.delete(requestId);
          resolve(status);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          this.trackStatusCallbacks.delete(requestId);
          reject(error);
        },
      });
    });
  }

  /**
   * Subscribe to a namespace prefix
   *
   * When subscribed to a namespace, you receive PUBLISH messages from publishers
   * announcing tracks under that namespace. Respond with PUBLISH_OK to start
   * receiving objects on those tracks.
   *
   * @param namespacePrefix - Namespace prefix to subscribe to
   * @param options - Subscribe options
   * @returns Namespace subscription ID
   */
  async subscribeNamespace(
    namespacePrefix: string[],
    _options?: SubscribeNamespaceOptions
  ): Promise<number> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespacePrefix, 'SUBSCRIBE_NAMESPACE for');

    // Local counter is small; widen for wire encode and state maps.
    const subscriptionId = this.getNextRequestId();
    const requestId = BigInt(subscriptionId);
    const prefixStr = namespacePrefix.join('/');

    log.info('Subscribing to namespace', { namespacePrefix: prefixStr, requestId: requestId.toString() });

    // Store namespace subscription
    const subscription: NamespaceSubscriptionInfo = {
      subscriptionId,
      requestId,
      namespacePrefix,
      tracks: new Map(),
      onObject: _options?.onObject,
      expires: _options?.expires,
    };
    this.namespaceSubscriptions.set(subscriptionId, subscription);
    this.namespaceSubscriptionByRequestId.set(requestId, subscriptionId);

    if (this.isDraft18) {
      // Draft-18: Send SUBSCRIBE_NAMESPACE on per-request bidi stream
      await this.subscribeNamespaceDraft18(requestId, namespacePrefix);
    } else {
      // Build SUBSCRIBE_NAMESPACE message
      const message = {
        type: MessageType.SUBSCRIBE_NAMESPACE as const,
        requestId,
        namespacePrefix,
        subscribeOptions: 0x00,
      };

      const bytes = this.codec.encodeControlMessage(message);

      // Draft-16: SUBSCRIBE_NAMESPACE must be sent on a new bidirectional stream
      if (this.isDraft16) {
        if (this.useWorker && this.transportWorker) {
          const streamId = await this.transportWorker.createBidiStream();
          this.transportWorker.writeStream(streamId, bytes, false);
          this.namespaceSubscriptionStreams.set(subscriptionId, streamId);
          console.warn('[MOQT-DIAG] Sent SUBSCRIBE_NAMESPACE on bidi stream (worker)', { prefix: prefixStr, requestId: requestId.toString(), streamId, subscriptionId });
          log.info('Sent SUBSCRIBE_NAMESPACE on bidi stream (worker)', { namespacePrefix: prefixStr, requestId: requestId.toString(), streamId });
        } else if (this.transport) {
          const bidiStream = await this.transport.createBidirectionalStream();
          const writer = bidiStream.writable.getWriter();
          await writer.write(bytes);
          writer.releaseLock();
          this.readNamespaceSubscriptionStream(bidiStream.readable, subscriptionId).catch(err => {
            log.error('Error reading namespace subscription stream', { error: (err as Error).message });
          });
          log.info('Sent SUBSCRIBE_NAMESPACE on bidi stream', { namespacePrefix: prefixStr, requestId: requestId.toString() });
        }
      } else {
        // Draft-14: send on control stream
        await this.doSendControl(bytes);
        log.info('Sent SUBSCRIBE_NAMESPACE on control stream', { namespacePrefix: prefixStr, requestId: requestId.toString() });
      }
    }

    return subscriptionId;
  }

  /**
   * Read responses from a namespace subscription bidirectional stream
   * Optimized to minimize buffer copies using chunked accumulation
   */
  private async readNamespaceSubscriptionStream(
    readable: ReadableStream<Uint8Array>,
    subscriptionId: number
  ): Promise<void> {
    const reader = readable.getReader();
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    let offset = 0;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;

        // Accumulate chunks without copying
        chunks.push(value);
        totalLength += value.length;

        // Try to decode messages from accumulated chunks
        const availableBytes = totalLength - offset;
        if (availableBytes === 0) continue;

        // Concatenate only when needed for decoding
        let buffer: Uint8Array;
        if (chunks.length === 1 && offset === 0) {
          buffer = chunks[0];
        } else {
          buffer = new Uint8Array(availableBytes);
          let writePos = 0;
          let skip = offset;
          for (const chunk of chunks) {
            if (skip >= chunk.length) {
              skip -= chunk.length;
              continue;
            }
            const src = skip > 0 ? chunk.subarray(skip) : chunk;
            buffer.set(src, writePos);
            writePos += src.length;
            skip = 0;
          }
        }

        // Decode messages
        let consumed = 0;
        while (consumed < buffer.length) {
          try {
            const view = buffer.subarray(consumed);
            const [message, bytesRead] = this.codec.decodeControlMessage(view, 0, this.metrics);
            consumed += bytesRead;

            log.info('Received message on namespace subscription stream', {
              type: MessageType[message.type],
              subscriptionId,
            });

            this.routeMessage(message as ControlMessage);
          } catch (err) {
            const msg = (err as Error).message ?? '';
            if (/incomplete|buffer|underflow/i.test(msg)) {
              break;
            }
            throw err;
          }
        }

        // Update offset and compact if needed
        offset += consumed;
        if (offset > 4096) {
          const remaining = totalLength - offset;
          if (remaining === 0) {
            chunks.length = 0;
            totalLength = 0;
            offset = 0;
          } else {
            const leftover = buffer.subarray(consumed);
            chunks.length = 0;
            chunks.push(new Uint8Array(leftover));
            totalLength = leftover.length;
            offset = 0;
          }
        }
      }
    } catch (err) {
      log.error('Namespace subscription stream error', { error: (err as Error).message });
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * Draft-18: Subscribe to namespace on per-request bidi stream. Its response
   * and NAMESPACE messages are read like any other request stream.
   */
  private async subscribeNamespaceDraft18(
    requestId: bigint,
    namespacePrefix: string[],
  ): Promise<void> {
    const subscribeNsMessage: SubscribeNamespaceMessageDraft18 = {
      type: MessageTypeDraft18.SUBSCRIBE_NAMESPACE,
      requestId,
      trackNamespacePrefix: namespacePrefix,
    };

    const encoded = this.codec.encodeControlMessage(subscribeNsMessage);
    const stream = await this.openRequestStream(requestId, encoded, 'subscribe-namespace');
    log.info('Sent SUBSCRIBE_NAMESPACE', { namespacePrefix: namespacePrefix.join('/'), requestId: requestId.toString() });

    void this.readRequestStream(requestId, stream);
  }

  /**
   * The per-Object cache duration to send: draft-16 only. From draft-18 it is
   * a Track Property sent in PUBLISH, and ObjectExtension's 0x02 is
   * OBJECT_DELIVERY_TIMEOUT there.
   */
  private legacyCacheDuration(ms: number | undefined): number | undefined {
    return this.isDraft18 ? undefined : ms;
  }

  /**
   * Change the prefix of a SUBSCRIBE_NAMESPACE or SUBSCRIBE_TRACKS with a
   * REQUEST_UPDATE (TRACK_NAMESPACE_PREFIX, draft-22 §9.20.20); resolves on
   * REQUEST_UPDATE_OK. Later NAMESPACE and PUBLISH match the new prefix.
   */
  async updateNamespacePrefix(subscriptionId: number, namespacePrefix: string[]): Promise<void> {
    const subscription = this.namespaceSubscriptions.get(subscriptionId);
    if (!subscription) {
      throw new Error(`updateNamespacePrefix: no namespace subscription ${subscriptionId}`);
    }
    assertNotReservedNamespace(namespacePrefix, 'TRACK_NAMESPACE_PREFIX of');
    await this.sendRequestUpdate(subscription.requestId, true, { namespacePrefix });
  }

  /**
   * Our namespace request's prefix changed (REQUEST_UPDATE_OK): later NAMESPACE
   * suffixes are relative to it, so the namespaces announced so far are
   * re-keyed to it, and those outside it are forgotten.
   */
  private applyNamespacePrefix(requestId: bigint, prefix: string[]): void {
    const subscriptionId = this.namespaceSubscriptionByRequestId.get(requestId);
    const subscription = subscriptionId !== undefined ? this.namespaceSubscriptions.get(subscriptionId) : undefined;
    if (!subscription) {
      return;
    }
    const request = this.outgoingRequests.get(requestId);
    if (request) {
      const rekeyed = [...request.announced]
        .map((suffix) => [...subscription.namespacePrefix, ...(JSON.parse(suffix) as string[])])
        .filter((full) => namespacePrefixMatches(prefix, full))
        .map((full) => JSON.stringify(full.slice(prefix.length)));
      request.announced = new Set(rekeyed);
    }
    subscription.namespacePrefix = prefix;
  }

  /**
   * Unsubscribe from a namespace
   *
   * @param subscriptionId - Namespace subscription ID
   */
  async unsubscribeNamespace(subscriptionId: number): Promise<void> {
    const subscription = this.namespaceSubscriptions.get(subscriptionId);
    if (!subscription) {
      log.warn('Namespace subscription not found', { subscriptionId });
      return;
    }

    const prefixStr = subscription.namespacePrefix.join('/');
    log.info('Unsubscribing from namespace', { namespacePrefix: prefixStr });

    if (this.isDraft18) {
      // Draft-22 §4.2, draft-18 §6.1: cancelled by ending the request stream.
      await this.abortRequestStream(subscription.requestId);
    } else {
      // Send UNSUBSCRIBE_NAMESPACE
      const message = {
        type: MessageType.UNSUBSCRIBE_NAMESPACE as const,
        namespacePrefix: subscription.namespacePrefix,
      };

      try {
        const bytes = this.codec.encodeControlMessage(message);
        await this.doSendControl(bytes);
        log.info('Sent UNSUBSCRIBE_NAMESPACE', { namespacePrefix: prefixStr });
      } catch (err) {
        log.error('Failed to send UNSUBSCRIBE_NAMESPACE', { error: (err as Error).message });
      }
    }

    // Clean up
    this.namespaceSubscriptionByRequestId.delete(subscription.requestId);
    this.namespaceSubscriptions.delete(subscriptionId);
  }

  removeNamespaceSubscription(subscriptionId: number): void {
    const subscription = this.namespaceSubscriptions.get(subscriptionId);
    if (!subscription) return;
    this.namespaceSubscriptionByRequestId.delete(subscription.requestId);
    this.namespaceSubscriptions.delete(subscriptionId);
  }

  /**
   * Set own namespace prefix for filtering out self-publishes
   */
  setOwnNamespacePrefix(prefix: string): void {
    this.ownNamespacePrefix = prefix;
  }

  /**
   * Get all namespace subscriptions
   */
  getNamespaceSubscriptions(): NamespaceSubscriptionInfo[] {
    return Array.from(this.namespaceSubscriptions.values());
  }

  /**
   * Get all track subscriptions
   */
  getSubscriptions(): InternalSubscription[] {
    return this.subscriptionManager.getAll();
  }

  /**
   * Set or update the onObject callback for a subscription
   */
  setSubscriptionCallback(
    subscriptionId: number,
    onObject: SubscriptionObjectCallback
  ): void {
    const subscription = this.subscriptionManager.get(subscriptionId);
    if (subscription) {
      subscription.onObject = onObject;
      // Flush any objects that arrived before the callback was set
      if (subscription.pendingObjects && subscription.pendingObjects.length > 0) {
        const pending = subscription.pendingObjects;
        subscription.pendingObjects = undefined;
        for (const obj of pending) {
          onObject(obj.data, obj.groupId, obj.objectId, obj.timestamp);
        }
      }
      log.debug('Updated subscription callback', { subscriptionId });
    } else {
      log.warn('Cannot set callback: subscription not found', { subscriptionId });
    }
  }

  /**
   * Publish to a track
   *
   * @param namespace - Track namespace
   * @param trackName - Track name
   * @param options - Publish options
   * @returns Track alias
   */
  async publish(
    namespace: string[],
    trackName: string,
    options?: PublishOptions
  ): Promise<bigint> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespace, 'PUBLISH');

    // B3 SEC: reject before allocating any request/publication state.
    this.enforceResourceLimit('tracks', this.publicationManager.size, this.maxTracks);

    // Draft-23 §9.19.21: the SUBSCRIBE_TRACKS this answers is checked before any state is made
    const subscribeTracksId = this.isDraft23
      ? this.claimSubscribeTracks(options?.subscribeTracksId, namespace, trackName)
      : undefined;

    // Local counter is small; widen to bigint for wire varint and state keys.
    const requestId = BigInt(this.getNextRequestId());
    let trackAlias = this.isDraft18 ? this.nextPublicationAlias++ : requestId;
    const fullTrackName = [...namespace, trackName].join('/');

    // Draft-14/16: use the alias of an existing subscription to the same track.
    // A peer's alias is not ours to reuse on draft-18/22 (different alias space).
    const existingSub = this.subscriptionManager.getByTrackName(namespace, trackName);
    if (!this.isDraft18 && existingSub && existingSub.trackAlias !== undefined) {
      trackAlias = existingSub.trackAlias;
      log.info('Using track alias from existing subscription', {
        trackAlias: trackAlias.toString(),
        fullTrackName,
      });
    }
    const priority = options?.priority ?? 128;
    // Draft-18/22 enforce and advertise only what the app set (d22 §5.2)
    const deliveryTimeout = options?.deliveryTimeout ?? (this.isDraft18 ? 0 : LEGACY_DELIVERY_TIMEOUT_MS);
    const deliveryMode = options?.deliveryMode ?? 'stream';
    const audioDeliveryMode = options?.audioDeliveryMode ?? 'datagram';

    log.info('Starting publish', {
      namespace,
      namespaceElements: namespace.length,
      trackName,
      trackAlias: trackAlias.toString(),
      fullTrackName,
    });

    // Build parameters
    const parameters = new Map<RequestParameter, Uint8Array>();
    if (deliveryTimeout > 0) {
      const writer = new BufferWriter();
      writer.writeVarInt(deliveryTimeout);
      parameters.set(RequestParameter.DELIVERY_TIMEOUT, writer.toUint8Array());
    }
    if (options?.maxCacheDuration !== undefined && options.maxCacheDuration > 0) {
      const writer = new BufferWriter();
      writer.writeVarInt(options.maxCacheDuration);
      parameters.set(RequestParameter.MAX_CACHE_DURATION, writer.toUint8Array());
    }

    // Add per-request auth token if provided
    if (options?.authToken) {
      const authData = encodeRequestAuthTokenBytes(options.authToken);
      parameters.set(RequestParameter.AUTHORIZATION_TOKEN, authData);
    }

    // Create publication (forward state will be set after PUBLISH_OK)
    const publication: InternalPublication = {
      trackAlias,
      namespace,
      trackName,
      priority,
      deliveryMode,
      audioDeliveryMode,
      requestId,
      cleanupHandlers: [],
      // Draft-18/22: our PUBLISH sets the initial Forward State to 1 (§3.1.1); the
      // draft-14/16 PUBLISH_OK decides
      forward: this.isDraft18 ? 1 : 0,
      fetchHandler: options?.fetchHandler,
    };
    this.publicationManager.add(publication);

    // §8: remember the publisher-side subgroup delivery deadline so
    // sendObjectViaStream / sendObjectWithGOP can arm timers per stream.
    if (deliveryTimeout > 0) {
      this.publisherTimeoutConfig.set(trackAlias.toString(), {
        subgroupDeliveryTimeoutMs: deliveryTimeout,
      });
    }

    if (this.isDraft18) {
      try {
        await this.publishDraft18(requestId, namespace, trackName, trackAlias, options, subscribeTracksId);
      } catch (err) {
        // A refused PUBLISH did not publish the Track for that SUBSCRIBE_TRACKS
        if (subscribeTracksId !== undefined) {
          this.incomingTrackSubs.releaseTrack(subscribeTracksId, namespace, trackName);
        }
        throw err;
      }
    } else {
      // Send PUBLISH message
      const publishMessage: PublishMessage = {
        type: MessageType.PUBLISH,
        requestId,
        fullTrackName: { namespace, trackName },
        trackAlias,
        groupOrder: options?.groupOrder ?? GroupOrder.ASCENDING,
        contentExists: false,
        forward: 1,
        parameters,
      };

      log.info('PUBLISH with parameters', {
        deliveryTimeout,
        priority,
        hasDeliveryTimeoutParam: parameters.has(RequestParameter.DELIVERY_TIMEOUT),
      });

      const publishBytes = this.codec.encodeControlMessage(publishMessage);

      const hexBytes = Array.from(publishBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
      log.info('PUBLISH bytes', { length: publishBytes.length, hex: hexBytes });

      await this.doSendControl(publishBytes);
      log.info('Sent PUBLISH message', {
        requestId: requestId.toString(),
        trackAlias: trackAlias.toString(),
        namespace: namespace.join('/'),
        trackName,
      });
      this.emitMessageSent('PUBLISH', publishBytes.length, `${namespace.join('/')}/${trackName}`, { requestId: requestId.toString(), trackAlias: trackAlias.toString() });

      // Wait for PUBLISH_OK
      const publishOkResult = await this.publicationManager.waitForPublishOk(requestId);
      console.warn('[MOQT-DIAG] PUBLISH_OK received', { requestId: requestId.toString(), forward: publishOkResult.forward, track: `${namespace.join('/')}/${trackName}` });
      log.info('Received PUBLISH_OK', {
        requestId: requestId.toString(),
        forward: publishOkResult.forward,
      });

      // If forward=0, wait for SUBSCRIBE_UPDATE (unless skipForwardWait is set)
      if (publishOkResult.forward === 0 && !options?.skipForwardWait) {
        log.info('Forward=0, waiting for subscriber (SUBSCRIBE_UPDATE with forward=1)');
        await this.publicationManager.waitForForward(requestId);
        log.info('Forward enabled by subscriber, can start sending data');
      } else if (publishOkResult.forward === 0) {
        log.info('Forward=0 but skipForwardWait=true, starting immediately');
      } else {
        log.info('Forward=1, subscriber already exists - starting immediately');
      }
    }

    log.info('Publishing started', { trackAlias: trackAlias.toString() });
    return trackAlias;
  }

  // ============================================================================
  // Announce Flow (PUBLISH_NAMESPACE based publishing)
  // ============================================================================

  /**
   * Announce a namespace for publishing (announce flow)
   *
   * In this flow:
   * 1. Publisher announces a namespace via PUBLISH_NAMESPACE
   * 2. Relay acknowledges with PUBLISH_NAMESPACE_OK
   * 3. Publisher waits for SUBSCRIBE messages from subscribers
   * 4. Publisher responds with SUBSCRIBE_OK for valid subscriptions
   * 5. Publisher can then send objects on subscribed tracks
   *
   * @param namespace - Namespace to announce
   * @param options - Announce options
   * @returns Promise that resolves when namespace is acknowledged
   *
   * @example
   * ```typescript
   * // Announce namespace
   * await session.announceNamespace(['conference', 'room-1', 'media'], {
   *   deliveryMode: 'stream',
   * });
   *
   * // Listen for incoming subscriptions
   * session.on('incoming-subscribe', async (event) => {
   *   console.log('Subscriber wants:', event.trackName);
   *   // Start sending media for this track
   *   await session.sendObject(event.trackAlias, data, { groupId: 0, objectId: 0 });
   * });
   * ```
   */
  async announceNamespace(
    namespace: string[],
    options?: AnnounceOptions
  ): Promise<void> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespace, 'ANNOUNCE');

    const namespaceStr = namespace.join('/');
    const key = namespaceKey(namespace);
    log.info('Announcing namespace', { namespace: namespaceStr });

    // Check if already announced
    if (this.announcedNamespaces.has(key)) {
      log.warn('Namespace already announced', { namespace: namespaceStr });
      return;
    }

    // Create announced namespace info
    const announceInfo: AnnouncedNamespaceInfo = {
      namespace,
      namespaceStr,
      subscribers: new Map(),
      options: {
        priority: options?.priority ?? 128,
        groupOrder: options?.groupOrder ?? GroupOrder.ASCENDING,
        deliveryTimeout: options?.deliveryTimeout ?? 5000,
        deliveryMode: options?.deliveryMode ?? 'stream',
      },
      acknowledged: false,
    };
    this.announcedNamespaces.set(key, announceInfo);
    await this.notifyNamespace(namespace, NamespaceChange.ANNOUNCED);

    // Local counter is small; widen for wire encode + state maps.
    const requestId = BigInt(this.getNextRequestId());

    if (this.isDraft18) {
      // Draft-18: Send PUBLISH_NAMESPACE on per-request bidi stream
      await this.announceNamespaceDraft18(requestId, namespace, namespaceStr, announceInfo, options?.authToken);
    } else {
      // Draft-14/16: Send on control stream
      const publishNamespaceMessage: PublishNamespaceMessage = {
        type: MessageType.PUBLISH_NAMESPACE,
        requestId,
        namespace,
      };

      const bytes = this.codec.encodeControlMessage(publishNamespaceMessage);
      const hexBytes = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
      log.info('PUBLISH_NAMESPACE bytes', { length: bytes.length, hex: hexBytes, namespace: namespaceStr, requestId: requestId.toString() });

      this.announceRequestIdToNamespace.set(requestId, namespace);

      await this.doSendControl(bytes);
      log.info('Sent PUBLISH_NAMESPACE', { namespace: namespaceStr, requestId: requestId.toString() });

      // Wait for PUBLISH_NAMESPACE_OK with timeout
      const timeout = 10000;
      const startTime = Date.now();

      return new Promise<void>((resolve, reject) => {
        const checkAcknowledged = () => {
          const info = this.announcedNamespaces.get(key);
          if (info?.acknowledged) {
            resolve();
            return;
          }

          if (Date.now() - startTime > timeout) {
            this.announcedNamespaces.delete(key);
            reject(new Error(`Timeout waiting for PUBLISH_NAMESPACE_OK for ${namespaceStr}`));
            return;
          }

          setTimeout(checkAcknowledged, 50);
        };
        checkAcknowledged();
      });
    }
  }

  /**
   * Draft-18: Announce namespace on per-request bidi stream
   */
  private async announceNamespaceDraft18(
    requestId: bigint,
    namespace: string[],
    namespaceStr: string,
    announceInfo: AnnouncedNamespaceInfo,
    authToken?: RequestAuthToken
  ): Promise<void> {
    // §8.9: draft-22 carries Authorization Tokens in `authTokens`; draft-18 in a parameter
    const authBytes = authToken ? encodeDraft18AuthBytes(authToken) : undefined;
    const publishNsMessage: PublishNamespaceMessageDraft18 = {
      type: MessageTypeDraft18.PUBLISH_NAMESPACE,
      requestId,
      trackNamespacePrefix: namespace,
      ...(authBytes && (this.isDraft22
        ? { authTokens: [authBytes] }
        : { parameters: new Map([[RequestParameterDraft18.AUTHORIZATION_TOKEN, authBytes]]) })),
    };

    const encoded = this.codec.encodeControlMessage(publishNsMessage);
    announceInfo.requestId = requestId;

    if ((this.useWorker && this.transportWorker) || this.transport) {
      log.info('Sent PUBLISH_NAMESPACE', { namespace: namespaceStr, requestId: requestId.toString() });

      let response: ControlMessageDraft18;
      try {
        response = await this.sendRequestAndWaitResponse(encoded, requestId, 'publish-namespace');
      } catch (err) {
        // The stream ended before a response: nothing was announced
        this.announcedNamespaces.delete(namespaceKey(namespace));
        await this.notifyNamespace(namespace, NamespaceChange.WITHDRAWN);
        throw err;
      }
      if (response.type === MessageTypeDraft18.REQUEST_OK) {
        const ok = response as RequestOkMessageDraft18;
        const expiresMs = ok.expires !== undefined ? Number(ok.expires) : undefined;
        announceInfo.acknowledged = true;
        this.emit('namespace-acknowledged', { namespace });
        this.emit('request-ok', {
          requestId,
          requestKind: 'publish-namespace',
          expiresMs,
        } as RequestOkEvent);
        log.info('PUBLISH_NAMESPACE accepted', { namespace: namespaceStr, expiresMs });
      } else if (response.type === MessageTypeDraft18.REQUEST_ERROR) {
        const error = response as RequestErrorMessageDraft18;
        this.announcedNamespaces.delete(namespaceKey(namespace));
        await this.notifyNamespace(namespace, NamespaceChange.WITHDRAWN);
        await this.closeRequestStream(requestId);
        throw this.rejection('Namespace announcement', error);
      }
    } else {
      throw new Error('No transport available');
    }
  }

  /**
   * Cancel a namespace announcement
   *
   * @param namespace - Namespace to cancel
   */
  async cancelAnnounce(namespace: string[]): Promise<void> {
    const namespaceStr = namespace.join('/');
    const announceInfo = this.announcedNamespaces.get(namespaceKey(namespace));

    if (!announceInfo) {
      log.warn('No announced namespace found', { namespace: namespaceStr });
      return;
    }

    log.info('Cancelling namespace announcement', { namespace: namespaceStr });

    if (this.isDraft18 && announceInfo.requestId !== undefined) {
      // Draft-22 §4.1, draft-18 §6.2: withdrawn by cancelling the request.
      await this.abortRequestStream(announceInfo.requestId);
    } else if (!this.isDraft18) {
      // Send PUBLISH_NAMESPACE_CANCEL
      const cancelMessage = {
        type: MessageType.PUBLISH_NAMESPACE_CANCEL,
        namespace,
      };
      const bytes = this.codec.encodeControlMessage(cancelMessage as ControlMessage);
      await this.doSendControl(bytes);
    }

    // Clean up local state
    this.announcedNamespaces.delete(namespaceKey(namespace));
    this.publicationManager.forgetUnder(namespace);
    await this.notifyNamespace(namespace, NamespaceChange.WITHDRAWN);
    log.info('Namespace announcement cancelled', { namespace: namespaceStr });
  }

  /**
   * Get announced namespaces
   */
  getAnnouncedNamespaces(): AnnouncedNamespaceInfo[] {
    return Array.from(this.announcedNamespaces.values());
  }

  /**
   * Get subscribers for an announced namespace
   *
   * @param namespace - Namespace to get subscribers for
   */
  getSubscribers(namespace: string[]): IncomingSubscriber[] {
    const announceInfo = this.announcedNamespaces.get(namespaceKey(namespace));
    if (!announceInfo) {
      return [];
    }
    return Array.from(announceInfo.subscribers.values());
  }

  /**
   * Check if namespace prefix matches an announced namespace
   */
  private matchesAnnouncedNamespace(subscribeNamespace: string[]): AnnouncedNamespaceInfo | undefined {
    for (const [, info] of this.announcedNamespaces) {
      if (namespacePrefixMatches(info.namespace, subscribeNamespace)) {
        return info;
      }
    }
    return undefined;
  }

  /**
   * Handle incoming SUBSCRIBE message (for announce flow)
   */
  private async handleIncomingSubscribe(message: SubscribeMessage): Promise<void> {
    const { namespace, trackName } = message.fullTrackName;
    const fullTrackNameStr = [...namespace, trackName].join('/');

    log.info('Received SUBSCRIBE (announce flow)', {
      requestId: message.requestId,
      namespace: namespace.join('/'),
      trackName,
      fullTrackName: fullTrackNameStr,
    });

    // B3 SEC: A peer-initiated subscribe creates a publication for this
    // subscriber; gate it on maxTracks so a malicious peer can't OOM us by
    // spamming SUBSCRIBE. `enforceResourceLimit` throws when tripped, which
    // the outer async caller will observe.
    try {
      this.enforceResourceLimit('tracks', this.publicationManager.size, this.maxTracks);
    } catch {
      return;
    }

    // Check if this matches any announced namespace
    const announceInfo = this.matchesAnnouncedNamespace(namespace);

    if (!announceInfo) {
      log.warn('SUBSCRIBE does not match any announced namespace', {
        subscribeNamespace: namespace.join('/'),
        announcedNamespaces: Array.from(this.announcedNamespaces.keys()),
      });
      // Send SUBSCRIBE_ERROR
      await this.sendSubscribeError(message.requestId, 0x03, 'No matching namespace');
      return;
    }

    // Assign track alias for this subscriber
    const trackAlias = this.nextIncomingTrackAlias++;

    // Create subscriber info
    const subscriber: IncomingSubscriber = {
      requestId: message.requestId,
      fullTrackName: message.fullTrackName,
      trackAlias,
      subscriberPriority: message.subscriberPriority,
      groupOrder: message.groupOrder,
      active: true,
    };

    // Add to subscribers map
    announceInfo.subscribers.set(message.requestId, subscriber);

    // Send SUBSCRIBE_OK
    await this.sendSubscribeOk(message.requestId, trackAlias, announceInfo.options.groupOrder ?? GroupOrder.ASCENDING);

    // Create a publication entry for this track (forward=1 since subscriber is connected)
    const publication: InternalPublication = {
      trackAlias,
      namespace,
      trackName,
      priority: announceInfo.options.priority ?? 128,
      deliveryMode: announceInfo.options.deliveryMode ?? 'stream',
      audioDeliveryMode: announceInfo.options.audioDeliveryMode ?? 'datagram',
      requestId: message.requestId,
      cleanupHandlers: [],
      forward: 1, // Subscriber is connected, can send immediately
    };
    this.publicationManager.add(publication);

    // Emit event for application to handle
    this.emit('incoming-subscribe', {
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias,
    } as IncomingSubscribeEvent);

    log.info('Accepted SUBSCRIBE, ready to publish', {
      requestId: message.requestId,
      trackAlias: trackAlias.toString(),
      fullTrackName: fullTrackNameStr,
    });
  }

  /**
   * Handle incoming PUBLISH message (subscribe namespace flow - we are the subscriber)
   */
  private async handleIncomingPublish(message: PublishMessage): Promise<void> {
    const { namespace, trackName } = message.fullTrackName;
    const fullTrackNameStr = [...namespace, trackName].join('/');
    const namespaceStr = namespace.join('/');

    // B3 SEC: A peer-initiated publish creates a subscription for us to
    // ingest their track; gate it on maxSubscriptions.
    try {
      this.enforceResourceLimit('subscriptions', this.subscriptionManager.size, this.maxSubscriptions);
    } catch {
      return;
    }

    console.warn('[MOQT-DIAG] handleIncomingPublish', {
      fullTrackName: fullTrackNameStr,
      ownPrefix: this.ownNamespacePrefix,
      namespaceSubscriptionCount: this.namespaceSubscriptions.size,
      subscriptions: Array.from(this.namespaceSubscriptions.values()).map(s => s.namespacePrefix.join('/')),
    });

    log.info('Received PUBLISH (subscribe namespace flow)', {
      requestId: message.requestId,
      namespace: namespaceStr,
      trackName,
      trackAlias: message.trackAlias.toString(),
      groupOrder: message.groupOrder,
    });

    // Check if this is our own publish (filter out self)
    if (this.ownNamespacePrefix && namespaceStr.startsWith(this.ownNamespacePrefix)) {
      console.warn('[MOQT-DIAG] Filtered out own PUBLISH', { namespaceStr, ownPrefix: this.ownNamespacePrefix });
      log.debug('Ignoring own PUBLISH', { namespace: namespaceStr });
      return;
    }

    // Find most specific (longest prefix) matching namespace subscription
    let matchingSubscription: NamespaceSubscriptionInfo | undefined;
    let longestMatch = -1;
    for (const sub of this.namespaceSubscriptions.values()) {
      const prefix = sub.namespacePrefix.join('/');
      if (namespaceStr.startsWith(prefix) && prefix.length > longestMatch) {
        matchingSubscription = sub;
        longestMatch = prefix.length;
      }
    }

    if (!matchingSubscription) {
      log.warn('PUBLISH does not match any namespace subscription', {
        publishNamespace: namespaceStr,
        subscriptions: Array.from(this.namespaceSubscriptions.values()).map(s => s.namespacePrefix.join('/')),
      });
      return;
    }

    // Handle trackAlias reuse (e.g. remote user ended and redialed)
    const existingSubscription = this.subscriptionManager.getByAlias(BigInt(message.trackAlias));
    if (existingSubscription) {
      log.info('Replacing stale subscription for reused trackAlias', {
        trackAlias: message.trackAlias.toString(),
        oldSubscriptionId: existingSubscription.subscriptionId,
        track: fullTrackNameStr,
      });
      this.subscriptionManager.remove(existingSubscription.subscriptionId);
    }

    // Store track info
    const trackInfo: IncomingPublishInfo = {
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias: BigInt(message.trackAlias),
      groupOrder: message.groupOrder,
      acknowledged: false,
    };
    matchingSubscription.tracks.set(fullTrackNameStr, trackInfo);

    // Send PUBLISH_OK to accept the track
    await this.sendPublishOk(message.requestId, message.groupOrder);
    trackInfo.acknowledged = true;

    // Register this as a subscription so objects can be routed
    const subscriptionId = this.getNextRequestId();
    const subscription: InternalSubscription = {
      subscriptionId,
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias: BigInt(message.trackAlias),
      paused: false,
      onObject: matchingSubscription.onObject,
    };
    this.subscriptionManager.add(subscription);

    // Emit event for application to handle
    console.warn('[MOQT-DIAG] Emitting incoming-publish', {
      subscriptionId,
      trackName,
      namespace: namespace.join('/'),
      trackAlias: message.trackAlias.toString(),
    });
    const g = globalThis as any;
    if (!g.__moqtDiag) g.__moqtDiag = { controlMessages: {}, incomingPublish: [] };
    g.__moqtDiag.incomingPublish.push({ trackName, namespace: namespace.join('/'), ts: Date.now() });
    this.emit('incoming-publish', {
      namespaceSubscriptionId: matchingSubscription.subscriptionId,
      subscriptionId,
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias: BigInt(message.trackAlias),
      groupOrder: message.groupOrder,
    } as IncomingPublishEvent);

    log.info('Accepted PUBLISH, ready to receive objects', {
      requestId: message.requestId,
      trackAlias: message.trackAlias.toString(),
      fullTrackName: fullTrackNameStr,
      subscriptionId,
    });
  }

  /**
   * Send PUBLISH_OK response
   */
  private async sendPublishOk(requestId: bigint, groupOrder: GroupOrder): Promise<void> {
    const publishOk = {
      type: MessageType.PUBLISH_OK as const,
      requestId,
      forward: 1,
      subscriberPriority: 128,
      groupOrder,
      filterType: FilterType.LATEST_GROUP,
      expires: 0n,
    };

    const bytes = this.codec.encodeControlMessage(publishOk);
    await this.doSendControl(bytes);
    log.info('Sent PUBLISH_OK', { requestId: requestId.toString() });
  }

  /**
   * Send SUBSCRIBE_OK response
   */
  private async sendSubscribeOk(
    requestId: bigint,
    trackAlias: bigint,
    groupOrder: GroupOrder
  ): Promise<void> {
    const subscribeOk: SubscribeOkMessage = {
      type: MessageType.SUBSCRIBE_OK,
      requestId,
      trackAlias,
      expires: 0n,
      groupOrder,
      contentExists: false,
    };

    const bytes = this.codec.encodeControlMessage(subscribeOk);
    const hexBytes = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
    log.info('SUBSCRIBE_OK bytes', { length: bytes.length, hex: hexBytes });
    await this.doSendControl(bytes);
    log.info('Sent SUBSCRIBE_OK', { requestId: requestId.toString(), trackAlias: trackAlias.toString() });
  }

  /**
   * Send SUBSCRIBE_ERROR response
   */
  private async sendSubscribeError(
    requestId: bigint,
    errorCode: number,
    reasonPhrase: string
  ): Promise<void> {
    const subscribeError = {
      type: MessageType.SUBSCRIBE_ERROR,
      requestId,
      errorCode,
      reasonPhrase,
      trackAlias: 0n,
    };

    const bytes = this.codec.encodeControlMessage(subscribeError as ControlMessage);
    await this.doSendControl(bytes);
    log.info('Sent SUBSCRIBE_ERROR', { requestId: requestId.toString(), errorCode, reasonPhrase });
  }

  // ============================================================================
  // End Announce Flow
  // ============================================================================

  // ============================================================================
  // VOD Publishing (for DVR/Rewind support)
  // ============================================================================

  /**
   * Publish VOD (Video on Demand) content
   *
   * VOD tracks respond to FETCH requests from subscribers, allowing them to
   * seek/rewind to any point in the content.
   *
   * @param namespace - Track namespace
   * @param trackName - Track name
   * @param options - VOD publish options including metadata and object retrieval callback
   * @returns Track alias
   *
   * @example
   * ```typescript
   * // Publish a pre-recorded video as VOD
   * const trackAlias = await session.publishVOD(
   *   ['vod', 'movie-1'],
   *   'video',
   *   {
   *     metadata: {
   *       duration: 120000, // 2 minutes
   *       totalGroups: 240, // 30fps * 2min / 15 frames per GOP = 240 GOPs
   *       gopDuration: 500, // 500ms per GOP
   *       framerate: 30,
   *     },
   *     getObject: async (groupId, objectId) => {
   *       // Return the encoded frame data for this group/object
   *       return await loadFrameFromStorage(groupId, objectId);
   *     },
   *     isKeyframe: (groupId, objectId) => objectId === 0,
   *     objectsPerGroup: 15, // 15 frames per GOP
   *   }
   * );
   * ```
   */
  async publishVOD(
    namespace: string[],
    trackName: string,
    options: VODPublishOptions
  ): Promise<bigint> {
    if (!this.isReady) {
      throw new Error('Session not ready');
    }
    assertNotReservedNamespace(namespace, 'publish VOD content under');

    // Local counter is small; widen to bigint for wire varint + state keys.
    const requestId = BigInt(this.getNextRequestId());
    const trackAlias = this.isDraft18 ? this.nextPublicationAlias++ : requestId;
    const fullTrackName = [...namespace, trackName].join('/');

    log.info('Publishing VOD content', {
      namespace: namespace.join('/'),
      trackName,
      fullTrackName,
      duration: options.metadata.duration,
      totalGroups: options.metadata.totalGroups,
    });

    // Create VOD track info
    const vodTrack: VODTrackInfo = {
      trackAlias,
      namespace,
      trackName,
      metadata: options.metadata,
      activeFetches: new Map(),
    };
    this.vodTracks.set(trackAlias.toString(), vodTrack);

    // Store the object retrieval callback for serving fetch requests
    // This will be used when we receive FETCH messages
    const vodKey = `${namespace.join('/')}/${trackName}`;
    // Store in a separate map keyed by track name for incoming fetch lookup
    (this as unknown as { vodCallbacks: Map<string, VODPublishOptions> }).vodCallbacks =
      (this as unknown as { vodCallbacks: Map<string, VODPublishOptions> }).vodCallbacks || new Map();
    (this as unknown as { vodCallbacks: Map<string, VODPublishOptions> }).vodCallbacks.set(vodKey, options);

    // Send PUBLISH message with contentExists=true to indicate VOD content
    const publishMessage: PublishMessage = {
      type: MessageType.PUBLISH,
      requestId,
      fullTrackName: { namespace, trackName },
      trackAlias,
      groupOrder: options.groupOrder ?? GroupOrder.ASCENDING,
      contentExists: true, // VOD content exists
      forward: 0, // Not forwarding live content
      parameters: new Map(),
    };

    const publishBytes = this.codec.encodeControlMessage(publishMessage);
    await this.doSendControl(publishBytes);
    log.info('Sent VOD PUBLISH message', {
      requestId: requestId.toString(),
      trackAlias: trackAlias.toString(),
      namespace: namespace.join('/'),
      trackName,
    });

    // Wait for PUBLISH_OK
    const publishOkResult = await this.publicationManager.waitForPublishOk(requestId);
    log.info('Received PUBLISH_OK for VOD track', {
      requestId: requestId.toString(),
      forward: publishOkResult.forward,
    });

    // Create publication entry with initial forward state
    const publication: InternalPublication = {
      trackAlias,
      namespace,
      trackName,
      priority: options.priority ?? 128,
      deliveryMode: options.deliveryMode ?? 'stream',
      audioDeliveryMode: options.audioDeliveryMode ?? 'datagram',
      requestId,
      cleanupHandlers: [],
      forward: publishOkResult.forward,
    };
    this.publicationManager.add(publication);

    // Start VOD auto-stream unless fetchOnly mode is enabled
    // In fetchOnly mode, content is only delivered via FETCH requests
    if (!options.fetchOnly) {
      log.info('Starting VOD auto-stream', {
        trackAlias: trackAlias.toString(),
        initialForward: publishOkResult.forward,
      });
      this.startVODAutoStream(trackAlias, options);
    } else {
      log.info('VOD fetchOnly mode - waiting for FETCH requests', {
        trackAlias: trackAlias.toString(),
      });
    }

    log.info('VOD publishing started', { trackAlias: trackAlias.toString() });
    return trackAlias;
  }

  /**
   * Auto-stream VOD content to subscribers at realtime pace
   * Handles forward state: waits for forward=1, pauses on forward=0, resumes on forward=1
   */
  private async startVODAutoStream(trackAlias: bigint, options: VODPublishOptions): Promise<void> {
    const { metadata, getObject, objectsPerGroup = 30 } = options;
    const frameDuration = 1000 / (metadata.framerate ?? 30); // ms per frame
    const totalGroups = Math.min(metadata.totalGroups, Number.MAX_SAFE_INTEGER);
    const aliasStr = trackAlias.toString();

    log.info('VOD auto-stream initialized', {
      trackAlias: aliasStr,
      totalGroups,
      framerate: metadata.framerate,
      frameDuration,
    });

    const publication = this.publicationManager.get(trackAlias);
    if (!publication) {
      log.warn('No publication found for VOD auto-stream', { trackAlias: aliasStr });
      return;
    }

    // VOD position tracking for pause/resume
    let currentGroupId = 0;
    let currentObjectId = 0;

    // Forward state change handling
    let forwardResolve: (() => void) | null = null;

    const waitForForward = (): Promise<void> => {
      return new Promise((resolve) => {
        // Check current state
        if (this.publicationManager.getForward(trackAlias) === 1) {
          resolve();
          return;
        }
        // Wait for forward=1
        forwardResolve = resolve;
      });
    };

    // Listen for forward state changes
    const cleanupListener = this.publicationManager.onForwardStateChange((alias, forward) => {
      if (alias.toString() === aliasStr) {
        log.info('VOD auto-stream forward state changed', { trackAlias: aliasStr, forward });
        if (forward === 1 && forwardResolve) {
          forwardResolve();
          forwardResolve = null;
        }
      }
    });

    // Stream VOD content in realtime
    const streamLoop = async () => {
      try {
        // Wait for initial forward=1 if needed
        if (this.publicationManager.getForward(trackAlias) !== 1) {
          log.info('VOD auto-stream waiting for forward=1', { trackAlias: aliasStr });
          await waitForForward();
          log.info('VOD auto-stream received forward=1, starting', { trackAlias: aliasStr });
        }

        // Wait for subscriber to set up decode pipeline
        await new Promise(resolve => setTimeout(resolve, 500));
        log.info('VOD auto-stream starting after subscriber setup delay', { trackAlias: aliasStr });

        while (true) {
          // Check if publication still exists
          if (!this.publicationManager.get(trackAlias)) {
            log.info('VOD publication ended, stopping auto-stream', { trackAlias: aliasStr });
            break;
          }

          // Check forward state - pause if forward=0
          if (this.publicationManager.getForward(trackAlias) !== 1) {
            log.info('VOD auto-stream paused (forward=0)', {
              trackAlias: aliasStr,
              pausedAt: { groupId: currentGroupId, objectId: currentObjectId },
            });
            await waitForForward();
            log.info('VOD auto-stream resumed (forward=1)', {
              trackAlias: aliasStr,
              resumeAt: { groupId: currentGroupId, objectId: currentObjectId },
            });
          }

          // Loop group ID for looping content
          const effectiveGroupId = currentGroupId % (totalGroups || 1);

          // Stream all objects in this group (starting from currentObjectId for resume)
          for (let objectId = currentObjectId; objectId < objectsPerGroup; objectId++) {
            // Check forward state before each object
            if (this.publicationManager.getForward(trackAlias) !== 1) {
              currentObjectId = objectId;
              break; // Will pause in outer loop
            }

            const data = await getObject(effectiveGroupId, objectId);
            if (!data) {
              // No more objects in this group
              break;
            }

            try {
              // Send object using normal publish flow
              // Note: Omitting maxCacheDuration to avoid extension encoding issues with relay
              await this.sendObject(trackAlias, data, {
                groupId: currentGroupId,
                objectId,
                type: 'video',
                isKeyframe: objectId === 0,
              });
            } catch (err) {
              log.warn('Failed to send VOD object', {
                trackAlias: aliasStr,
                groupId: currentGroupId,
                objectId,
                error: err,
              });
            }

            // Wait for frame duration to maintain realtime playback
            await new Promise(resolve => setTimeout(resolve, frameDuration));
          }

          // Reset objectId for next group
          currentObjectId = 0;
          currentGroupId++;

          // For non-looping content, stop at end
          if (currentGroupId >= totalGroups && totalGroups !== Number.MAX_SAFE_INTEGER) {
            log.info('VOD auto-stream completed', { trackAlias: aliasStr, totalGroups: currentGroupId });
            break;
          }
        }
      } finally {
        // Clean up listener
        cleanupListener();
      }
    };

    // Start streaming in background
    streamLoop().catch(err => {
      log.error('VOD auto-stream error', { trackAlias: aliasStr, error: err });
      cleanupListener();
    });
  }

  /**
   * Handle incoming FETCH request (we are the VOD publisher)
   */
  private async handleIncomingFetch(message: FetchMessage): Promise<void> {
    const { namespace, trackName } = message.fullTrackName;
    const fullTrackNameStr = [...namespace, trackName].join('/');
    const vodKey = `${namespace.join('/')}/${trackName}`;

    log.info('Received FETCH request', {
      requestId: message.requestId.toString(),
      namespace: namespace.join('/'),
      trackName,
      startGroup: message.startGroup.toString(),
      startObject: message.startObject.toString(),
      endGroup: message.endGroup.toString(),
      endObject: message.endObject.toString(),
    });

    // Find VOD track by name
    const vodCallbacks = (this as unknown as { vodCallbacks: Map<string, VODPublishOptions> }).vodCallbacks;
    const vodOptions = vodCallbacks?.get(vodKey);

    if (!vodOptions) {
      log.warn('FETCH for unknown VOD track', { fullTrackName: fullTrackNameStr });
      await this.sendFetchError(message.requestId, 0x03, 'Track not found');
      return;
    }

    // FetchRange is deliberately `number` (see types.ts); range-check-and-narrow
    // the wire bigints for the emit event and downstream FETCH pipeline.
    const rangeStartGroup = narrowBigIntToNumber(message.startGroup, 'FETCH.startGroup');
    const rangeStartObject = narrowBigIntToNumber(message.startObject, 'FETCH.startObject');
    const rangeEndGroup = narrowBigIntToNumber(message.endGroup, 'FETCH.endGroup');
    const rangeEndObject = narrowBigIntToNumber(message.endObject, 'FETCH.endObject');

    // Emit event for application to handle (optional custom handling)
    this.emit('incoming-fetch', {
      requestId: message.requestId,
      namespace,
      trackName,
      range: {
        startGroup: rangeStartGroup,
        startObject: rangeStartObject,
        endGroup: rangeEndGroup,
        endObject: rangeEndObject,
      },
      priority: message.subscriberPriority,
      groupOrder: message.groupOrder,
    } as IncomingFetchEvent);

    // Send FETCH_OK first
    const fetchOk: FetchOkMessage = {
      type: MessageType.FETCH_OK,
      requestId: message.requestId,
      groupOrder: message.groupOrder,
      endOfTrack: rangeEndGroup >= vodOptions.metadata.totalGroups - 1,
      largestGroupId: BigInt(vodOptions.metadata.totalGroups - 1),
      largestObjectId: BigInt((vodOptions.objectsPerGroup ?? 1) - 1),
    };

    const fetchOkBytes = this.codec.encodeControlMessage(fetchOk);
    await this.doSendControl(fetchOkBytes);
    log.info('Sent FETCH_OK', {
      requestId: message.requestId.toString(),
      largestGroupId: fetchOk.largestGroupId.toString(),
      largestObjectId: fetchOk.largestObjectId.toString(),
      encodedLength: fetchOkBytes.length,
    });

    // Create a stream to send the fetched objects
    await this.sendFetchedObjects(message, vodOptions);
  }

  /**
   * Send fetched objects on a FETCH stream
   *
   * Draft-15/16 FETCH response format uses serialization flags for each object,
   * which is different from SUBSCRIBE delivery (subgroup headers).
   */
  private async sendFetchedObjects(
    fetchMessage: FetchMessage,
    vodOptions: VODPublishOptions
  ): Promise<void> {
    const requestId = fetchMessage.requestId;
    // FetchRange arithmetic runs in `number`; narrow with range check.
    const startGroup = narrowBigIntToNumber(fetchMessage.startGroup, 'FETCH.startGroup');
    const startObject = narrowBigIntToNumber(fetchMessage.startObject, 'FETCH.startObject');
    const endGroup = narrowBigIntToNumber(fetchMessage.endGroup, 'FETCH.endGroup');
    const endObject = narrowBigIntToNumber(fetchMessage.endObject, 'FETCH.endObject');
    const objectsPerGroup = vodOptions.objectsPerGroup ?? 1;

    log.info('Sending fetched objects', {
      requestId: requestId.toString(),
      startGroup,
      startObject,
      endGroup,
      endObject,
      objectsPerGroup,
      objectsPerGroupSource: vodOptions.objectsPerGroup,
    });
    console.log('[FETCH] Sending objects', {
      requestId: requestId.toString(),
      range: `group ${startGroup}-${endGroup}, objects 0-${objectsPerGroup - 1}`,
      objectsPerGroup,
    });

    try {
      // Create a unidirectional stream for the FETCH response
      const streamInfo = await this.doCreateStream();

      // Send FETCH_HEADER first (stream type + request ID)
      const headerWriter = new BufferWriter();
      headerWriter.writeVarInt(DataStreamType.FETCH_HEADER);
      headerWriter.writeVarInt(requestId);
      await this.doWriteStream(streamInfo, headerWriter.toUint8Array());

      // Create encoder state for delta encoding across objects
      const fetchState = this.codec.createFetchEncoderState();

      // Draft-16 §7.4: End Location is exclusive on the wire. endObject == 0
      // means "entire End Group" (equivalent to objectsPerGroup); otherwise
      // deliver objects 0..endObject-1 in the final group.
      for (let groupId = startGroup; groupId <= endGroup; groupId++) {
        const objStart = groupId === startGroup ? startObject : 0;
        const objEnd = groupId === endGroup && endObject > 0
          ? endObject - 1
          : objectsPerGroup - 1;

        for (let objectId = objStart; objectId <= objEnd; objectId++) {
          // Check if fetch was cancelled
          if (this.pendingFetchResponses.has(requestId) === false && requestId !== fetchMessage.requestId) {
            log.info('Fetch cancelled, stopping send', { requestId: requestId.toString() });
            await this.doCloseStream(streamInfo);
            return;
          }

          // Get object data
          const data = await vodOptions.getObject(groupId, objectId);
          if (!data) {
            log.warn('Object not found', { groupId, objectId });
            continue;
          }

          const isKeyframe = vodOptions.isKeyframe?.(groupId, objectId) ?? objectId === 0;

          // Encode using draft-15/16 FETCH object format (serialization flags)
          const objectData = this.codec.encodeFetchObject(
            groupId,
            0, // subgroupId
            objectId,
            data,
            fetchState,
            128 // priority
          );

          // Debug: show exact bytes for first few objects (before write transfers buffer)
          if (objectId < 3) {
            const bytesHex = Array.from(objectData.slice(0, Math.min(32, objectData.length)))
              .map(b => b.toString(16).padStart(2, '0')).join(' ');
            // OPS-hi 1: per-object hot-path — demoted from .info to .trace.
            log.trace('FETCH object encoded', {
              requestId: requestId.toString(),
              groupId,
              objectId,
              payloadSize: data.byteLength,
              encodedSize: objectData.byteLength,
              firstBytes: bytesHex,
            });
          }

          await this.doWriteStream(streamInfo, objectData);

          log.trace('Sent fetched object', {
            requestId: requestId.toString(),
            groupId,
            objectId,
            isKeyframe,
            bytes: data.byteLength,
            encodedBytes: objectData.byteLength,
          });
        }
      }

      // Close the stream
      await this.doCloseStream(streamInfo);
      log.info('Fetch stream completed', { requestId: requestId.toString() });

    } catch (err) {
      log.error('Error sending fetched objects', {
        requestId,
        error: (err as Error).message,
      });
    }
  }

  /**
   * Send FETCH_ERROR response
   */
  private async sendFetchError(
    requestId: bigint,
    errorCode: number,
    reasonPhrase: string
  ): Promise<void> {
    const fetchError: FetchErrorMessage = {
      type: MessageType.FETCH_ERROR,
      requestId,
      errorCode: errorCode as import('@moq-web/core').RequestErrorCode,
      reasonPhrase,
    };

    const bytes = this.codec.encodeControlMessage(fetchError);
    await this.doSendControl(bytes);
    log.info('Sent FETCH_ERROR', { requestId: requestId.toString(), errorCode, reasonPhrase });
  }

  /**
   * Get VOD track info
   */
  getVODTrack(trackAlias: bigint | string): VODTrackInfo | undefined {
    return this.vodTracks.get(trackAlias.toString());
  }

  /**
   * Get all VOD tracks
   */
  getVODTracks(): VODTrackInfo[] {
    return Array.from(this.vodTracks.values());
  }

  // ============================================================================
  // End VOD Publishing
  // ============================================================================

  /**
   * Stop publishing a track
   *
   * @param trackAlias - Track alias to unpublish
   */
  async unpublish(trackAlias: bigint | string): Promise<void> {
    const key = trackAlias.toString();
    const publication = this.publicationManager.get(key);
    if (!publication) {
      log.warn('No publication found for track alias', { trackAlias: key });
      return;
    }

    log.info('Stopping publish', { trackAlias: key });

    // Close any active GOP stream
    await this.closeVideoGOPStream(key);

    // Send PUBLISH_DONE to notify the relay/subscribers
    if (this.isDraft18) {
      await this.sendPublishDone(
        publication.requestId,
        0,
        0,
        undefined,
        PublishDoneErrorCodeDraft18.TRACK_ENDED,
      ).catch(() => {});
    } else {
      const publishDone: PublishDoneMessage = {
        type: MessageType.PUBLISH_DONE,
        requestId: publication.requestId,
        statusCode: RequestErrorCode.INTERNAL_ERROR,
        reasonPhrase: '',
        contentExists: false,
      };
      const bytes = this.codec.encodeControlMessage(publishDone);
      await this.doSendControl(bytes).catch(() => {});
      log.info('Sent PUBLISH_DONE', { trackAlias: key, requestId: publication.requestId });
    }

    // Remove from manager (this also runs cleanup handlers)
    this.publicationManager.remove(key);

    log.info('Publishing stopped', { trackAlias: key });
  }

  /**
   * Send an object via the configured delivery mode
   */
  async sendObject(
    trackAlias: bigint,
    data: Uint8Array,
    metadata: ObjectMetadata
  ): Promise<void> {
    const publication = this.publicationManager.get(trackAlias);
    const priority = publication?.priority ?? 128;
    const deliveryMode = publication?.deliveryMode ?? 'stream';
    const audioDeliveryMode = publication?.audioDeliveryMode ?? 'datagram';

    // Nothing is sent for a track no subscription wants, e.g. after it was cancelled
    if (this.isDraft18 && !publication) {
      log.debug('sendObject: no publication for track alias', { trackAlias: trackAlias.toString() });
      return;
    }

    // Draft-18 §10.11: past the End Group of its filter, the subscription ends
    if (!this.isDraft22 && publication && this.isPastFilterEnd(publication, metadata)) {
      await this.endAtFilterEnd(publication);
      return;
    }

    // A paused subscription gets no Objects, though they still exist (d22 §3.1.1). Nor does
    // one get Objects outside its filter (d22 §3.3.1, d18 §5.1.2).
    if (this.isDraft18 && publication && (publication.forward === 0 || !this.passesFilter(publication, metadata))) {
      this.publicationManager.updateLatest(trackAlias, BigInt(metadata.groupId), BigInt(metadata.objectId));
      return;
    }

    if (deliveryMode === 'datagram') {
      await this.sendObjectViaDatagram(trackAlias, data, metadata, priority);
    } else if (metadata.newGroup === undefined && metadata.type === 'audio' && audioDeliveryMode === 'datagram') {
      // Audio uses configured audioDeliveryMode (default: datagram for low latency)
      await this.sendObjectViaDatagram(trackAlias, data, metadata, priority);
    } else if (this.isDraft18) {
      // Draft-18/22 §2.2: a subgroup is one stream, whatever the object type
      await this.sendSubgroupObject(trackAlias, data, metadata, priority);
    } else if (metadata.newGroup !== undefined) {
      // newGroup flag triggers group-based stream batching (one stream per group)
      await this.sendObjectWithGOP(trackAlias, data, metadata, priority);
    } else {
      await this.sendObjectViaStream(trackAlias, data, metadata, priority);
    }

    // Track largest (group, object) tuple for §10.14 TRACK_STATUS replies.
    this.publicationManager.updateLatest(trackAlias, BigInt(metadata.groupId), BigInt(metadata.objectId));

    // Emit stats
    this.emit('publish-stats', {
      trackAlias: trackAlias.toString(),
      type: metadata.type,
      groupId: metadata.groupId,
      objectId: metadata.objectId,
      bytes: data.byteLength,
    } as PublishStatsEvent);
  }

  /** Whether the Object is in a group after the End Group of the subscriber's filter */
  private isPastFilterEnd(publication: InternalPublication, metadata: ObjectMetadata): boolean {
    const end = publication.filter?.end;

    return end !== undefined && BigInt(metadata.groupId) > end.group;
  }

  /** End a subscription that reached the end of its filter: PUBLISH_DONE SUBSCRIPTION_ENDED (draft-18 §10.11) */
  private async endAtFilterEnd(publication: InternalPublication): Promise<void> {
    const endGroup = publication.filter!.end!.group;
    const lastObject = publication.latestGroup === endGroup ? publication.latestObject ?? 0n : 0n;
    try {
      await this.sendPublishDone(
        publication.requestId,
        Number(endGroup),
        Number(lastObject),
        'End of subscription filter',
        PublishDoneErrorCodeDraft18.SUBSCRIPTION_ENDED,
      );
    } catch (err) {
      log.warn('Could not send PUBLISH_DONE at the end of a filter', { error: (err as Error).message });
    }
    this.publicationManager.remove(publication.trackAlias);
  }

  /** Whether the Object is inside the Locations the subscriber asked for */
  private passesFilter(publication: InternalPublication, metadata: ObjectMetadata): boolean {
    return !publication.filter || admits(publication.filter, BigInt(metadata.groupId), BigInt(metadata.objectId));
  }

  /**
   * Send an object via datagram (low-latency unreliable delivery)
   */
  async sendObjectViaDatagram(
    trackAlias: bigint,
    data: Uint8Array,
    metadata: ObjectMetadata,
    priority?: number
  ): Promise<void> {
    const header: ObjectHeader = {
      trackAlias,
      groupId: metadata.groupId,
      subgroupId: 0,
      objectId: metadata.objectId,
      publisherPriority: priority ?? 128,
      objectStatus: ObjectStatus.NORMAL,
    };

    const datagram = this.codec.encodeDatagramObject({
      header,
      payload: data,
      payloadLength: data.byteLength,
    });

    if (datagram.byteLength <= this.maxDatagramSize) {
      try {
        await this.doSendDatagram(datagram);
        log.trace('Sent object via datagram', {
          trackAlias: trackAlias.toString(),
          groupId: metadata.groupId,
          objectId: metadata.objectId,
          size: datagram.byteLength,
        });
      } catch (err) {
        log.warn('Failed to send datagram, falling back to stream', {
          trackAlias: trackAlias.toString(),
          size: datagram.byteLength,
          error: (err as Error).message,
        });
        await this.sendObjectViaStream(trackAlias, data, metadata, priority);
      }
    } else {
      // Delivery Mode is per Object, set by how it is first sent (d22 §2)
      log.debug('Object too large for datagram, using stream', {
        size: datagram.byteLength,
        maxSize: this.maxDatagramSize,
      });
      await this.sendObjectViaStream(trackAlias, data, metadata, priority);
    }
  }

  /**
   * Send an object via stream (reliable ordered delivery)
   */
  async sendObjectViaStream(
    trackAlias: bigint,
    data: Uint8Array,
    metadata: ObjectMetadata,
    priority?: number
  ): Promise<void> {
    if (this.isDraft18) {
      await this.sendSubgroupObject(trackAlias, data, metadata, priority ?? 128);
      return;
    }

    // §8: arm the subgroup-delivery deadline before touching the wire so a
    // stalled create/write path is caught by the same timer that guards
    // long-running GOP streams. Since sendObjectViaStream sends one whole
    // object per stream, we key on (alias, groupId, subgroupId=0).
    const timeoutKey = this.armPublisherSubgroupTimer(trackAlias, metadata.groupId, 0);
    try {
      const sendOrder = this.deriveSendOrder(trackAlias, priority, metadata.groupId);
      const streamInfo = await this.openSubgroupStream(trackAlias, sendOrder !== undefined ? { sendOrder } : undefined);

      // Set END_OF_GROUP=true since this stream contains one complete object/group
      const [subgroupHeader, hasExtensions] = this.codec.encodeSubgroupHeader({
        trackAlias,
        groupId: metadata.groupId,
        subgroupId: 0,
        publisherPriority: priority ?? 128,
        hasProperties: objectExtensions(metadata.properties, this.legacyCacheDuration(metadata.maxCacheDuration)) !== undefined,
      }, true /* endOfGroup */);

      // Build extensions map if maxCacheDuration is specified
      const extensions = objectExtensions(metadata.properties, this.legacyCacheDuration(metadata.maxCacheDuration));

      const objectData = this.codec.encodeStreamObject(
        metadata.objectId,
        data,
        ObjectStatus.NORMAL,
        -1, // previousObjectId (first object)
        hasExtensions,
        extensions
      );

      const combinedData = new Uint8Array(subgroupHeader.length + objectData.length);
      combinedData.set(subgroupHeader, 0);
      combinedData.set(objectData, subgroupHeader.length);

      const headerHex = Array.from(subgroupHeader).map(b => b.toString(16).padStart(2, '0')).join(' ');
      log.debug('Sending stream data', {
        trackAlias: trackAlias.toString(),
        groupId: metadata.groupId,
        objectId: metadata.objectId,
        headerBytes: headerHex,
        headerSize: subgroupHeader.length,
        objectDataSize: objectData.length,
        totalSize: combinedData.length,
        payloadSize: data.byteLength,
      });

      await this.doWriteStream(streamInfo, combinedData, true /* close */);

      log.trace('Sent object via stream', {
        trackAlias: trackAlias.toString(),
        groupId: metadata.groupId,
        objectId: metadata.objectId,
        size: data.byteLength,
      });
    } catch (err) {
      log.error('Failed to send stream object', {
        trackAlias: trackAlias.toString(),
        size: data.byteLength,
        error: (err as Error).message,
        stack: (err as Error).stack,
      });
    } finally {
      // Delivery finished (or errored) — disarm the deadline either way.
      if (timeoutKey) this.publisherDeliveryTimeouts.disarm(timeoutKey);
    }
  }

  /**
   * Draft-18/22: send an object on its subgroup's stream (§2.2: objects of a
   * subgroup MUST NOT span streams). Subgroup 0 of each group gets one stream,
   * kept open across objects; the next group finishes it with a FIN.
   *
   *   (G,0) (G,1) (G,2)  -> stream A: header | obj 0 | obj 1 | obj 2
   *   (G+1,0)            -> FIN A; stream B: header | obj 0
   */
  private async sendSubgroupObject(
    trackAlias: bigint,
    data: Uint8Array,
    metadata: ObjectMetadata,
    priority: number
  ): Promise<void> {
    const aliasKey = trackAlias.toString();
    const receivedAt = performance.now();

    // After an object timeout the subgroup is not reopened (d22 §5.2)
    if (this.publicationManager.get(trackAlias)?.expiredGroup === metadata.groupId) {
      log.debug('Dropping object of a subgroup reset for a delivery timeout', {
        trackAlias: aliasKey,
        groupId: metadata.groupId,
        objectId: metadata.objectId,
      });
      return;
    }

    try {
      let existing = this.activeVideoStreams.get(aliasKey);
      if (existing && existing.groupId !== metadata.groupId) {
        await this.closeVideoGOPStream(aliasKey);
        existing = undefined;
      }

      if (!existing) {
        await this.openSubgroupWithObject(trackAlias, data, metadata, priority, receivedAt);
        return;
      }

      if (this.objectExpired(trackAlias, receivedAt)) {
        await this.resetPublicationStream(aliasKey, StreamResetErrorCodeDraft18.DELIVERY_TIMEOUT, 'delivery-timeout');
        this.noteObjectExpired(trackAlias, metadata);
        return;
      }

      const maxCacheDuration = metadata.maxCacheDuration ?? existing.maxCacheDuration;
      const objectData = this.codec.encodeStreamObject(
        metadata.objectId,
        data,
        ObjectStatus.NORMAL,
        existing.previousObjectId,
        existing.hasExtensions,
        objectExtensions(metadata.properties, this.legacyCacheDuration(maxCacheDuration)),
      );

      try {
        await this.doWriteStream({ writer: existing.writer, streamId: existing.streamId }, objectData);
        existing.objectCount++;
        existing.previousObjectId = metadata.objectId;
      } catch (writeErr) {
        const errMsg = (writeErr as Error).message;
        if (!errMsg.includes('not found') && !errMsg.includes('STOP_SENDING')) {
          throw writeErr;
        }

        // The peer stopped the stream: carry on in a new one for the same subgroup
        log.info('Subgroup stream closed by peer, reopening', {
          trackAlias: aliasKey,
          groupId: metadata.groupId,
          objectId: metadata.objectId,
        });
        this.activeVideoStreams.delete(aliasKey);
        this.decrementOpenStreamCount();
        await this.openSubgroupWithObject(trackAlias, data, metadata, priority, receivedAt);
      }
    } catch (err) {
      log.error('Failed to send subgroup object', {
        trackAlias: aliasKey,
        groupId: metadata.groupId,
        objectId: metadata.objectId,
        error: (err as Error).message,
      });
      this.activeVideoStreams.delete(aliasKey);
    }
  }

  /**
   * Open the stream of subgroup 0 of the object's group and write the
   * subgroup header and the object. FIRST_OBJECT only when no earlier stream
   * of this group went out (§11.3.1); END_OF_GROUP because the group's stream
   * is finished when the next group starts.
   */
  private async openSubgroupWithObject(
    trackAlias: bigint,
    data: Uint8Array,
    metadata: ObjectMetadata,
    priority: number,
    receivedAt: number
  ): Promise<void> {
    const publication = this.publicationManager.get(trackAlias);
    const reopened = publication?.lastStreamGroup === metadata.groupId;
    if (publication) {
      publication.lastStreamGroup = metadata.groupId;
    }

    const sendOrder = this.deriveSendOrder(trackAlias, priority, metadata.groupId);
    const streamInfo = await this.openSubgroupStream(trackAlias, sendOrder !== undefined ? { sendOrder } : undefined);

    // Opening the stream may have taken longer than the object may wait
    if (this.objectExpired(trackAlias, receivedAt)) {
      await this.abortStreamHandle(streamInfo, StreamResetErrorCodeDraft18.DELIVERY_TIMEOUT).catch(() => {});
      this.decrementOpenStreamCount();
      this.noteObjectExpired(trackAlias, metadata);
      return;
    }

    const [subgroupHeader, hasExtensions] = this.codec.encodeSubgroupHeader({
      trackAlias,
      groupId: metadata.groupId,
      subgroupId: 0,
      publisherPriority: priority,
      hasProperties: objectExtensions(metadata.properties, this.legacyCacheDuration(metadata.maxCacheDuration)) !== undefined,
      firstObject: !reopened,
    }, true /* endOfGroup */);

    const maxCacheDuration = metadata.maxCacheDuration;
    const objectData = this.codec.encodeStreamObject(
      metadata.objectId,
      data,
      ObjectStatus.NORMAL,
      -1, // first object on this stream
      hasExtensions,
      objectExtensions(metadata.properties, this.legacyCacheDuration(maxCacheDuration)),
    );

    const combinedData = new Uint8Array(subgroupHeader.length + objectData.length);
    combinedData.set(subgroupHeader, 0);
    combinedData.set(objectData, subgroupHeader.length);

    // Tracked before the write so a delivery timeout can reset a stalled first write
    this.activeVideoStreams.set(trackAlias.toString(), {
      writer: streamInfo.writer,
      streamId: streamInfo.streamId,
      groupId: metadata.groupId,
      objectCount: 1,
      previousObjectId: metadata.objectId,
      hasExtensions,
      maxCacheDuration,
    });
    await this.doWriteStream(streamInfo, combinedData);
  }

  /**
   * Send object with GOP batching for video
   */
  private async sendObjectWithGOP(
    trackAlias: bigint,
    data: Uint8Array,
    metadata: ObjectMetadata,
    priority: number
  ): Promise<void> {
    const aliasKey = trackAlias.toString();

    try {
      // OPS-hi 1: per-frame hot-path — demoted from .info to .trace.
      log.trace('sendObjectWithGOP', {
        trackAlias: aliasKey,
        groupId: metadata.groupId,
        objectId: metadata.objectId,
        newGroup: metadata.newGroup,
        type: metadata.type,
        existingGroupId: this.activeVideoStreams.get(aliasKey)?.groupId,
      });

      if (metadata.newGroup) {
        // Close existing stream — END_OF_GROUP is signaled by the header bit,
        // so just close the stream without writing a status object

        const existing = this.activeVideoStreams.get(aliasKey);
        if (existing) {
          // Previous GOP just ended cleanly — disarm its §8 deadline.
          this.publisherDeliveryTimeouts.disarm(`pub-sg:${aliasKey}:${existing.groupId}:0`);
          try {
            await this.doCloseStream({ writer: existing.writer, streamId: existing.streamId });
            // OPS-hi 1: fires per group boundary — demoted from .info to .debug.
        log.debug('Closed previous GOP stream', {
              trackAlias: aliasKey,
              previousGroupId: existing.groupId,
              objectCount: existing.objectCount,
            });
          } catch (closeErr) {
            log.warn('Error closing previous GOP stream', {
              trackAlias: aliasKey,
              error: (closeErr as Error).message,
            });
          }
        }

        // §8: arm a fresh subgroup-delivery deadline for the incoming GOP.
        this.armPublisherSubgroupTimer(trackAlias, metadata.groupId, 0);

        // Create new stream for this GOP — §7.2 sendOrder pulls priority
        // from the subscribing peer's SUBSCRIBER_PRIORITY / GROUP_ORDER.
        const gopSendOrder = this.deriveSendOrder(trackAlias, priority, metadata.groupId);
        const streamInfo = await this.openSubgroupStream(trackAlias, gopSendOrder !== undefined ? { sendOrder: gopSendOrder } : undefined);

        // Set END_OF_GROUP=true since each stream contains exactly one complete group (one GOP)
        const [subgroupHeader, hasExtensions] = this.codec.encodeSubgroupHeader({
          trackAlias,
          groupId: metadata.groupId,
          subgroupId: 0,
          publisherPriority: priority,
          hasProperties: objectExtensions(metadata.properties, this.legacyCacheDuration(metadata.maxCacheDuration)) !== undefined,
        }, true /* endOfGroup */);

        // Build extensions map if maxCacheDuration is specified
        const extensions = objectExtensions(metadata.properties, this.legacyCacheDuration(metadata.maxCacheDuration));

        const objectData = this.codec.encodeStreamObject(
          metadata.objectId,
          data,
          ObjectStatus.NORMAL,
          -1, // previousObjectId (first object)
          hasExtensions,
          extensions
        );

        const combinedData = new Uint8Array(subgroupHeader.length + objectData.length);
        combinedData.set(subgroupHeader, 0);
        combinedData.set(objectData, subgroupHeader.length);

        await this.doWriteStream(streamInfo, combinedData);

        this.activeVideoStreams.set(aliasKey, {
          writer: streamInfo.writer!,
          streamId: streamInfo.streamId!,
          groupId: metadata.groupId,
          objectCount: 1,
          previousObjectId: metadata.objectId, // For delta encoding
          hasExtensions,
          maxCacheDuration: metadata.maxCacheDuration, // Store for P-frames
        });

        // OPS-hi 1: fires per keyframe (~1/sec at 30fps GOP=30) — demoted from .info to .debug.
        log.debug('Started new GOP stream with keyframe', {
          trackAlias: aliasKey,
          groupId: metadata.groupId,
          objectId: metadata.objectId,
          payloadSize: data.byteLength,
        });
      } else {
        // P-frame: write to existing stream
        const existing = this.activeVideoStreams.get(aliasKey);

        if (!existing) {
          // No active stream — open one (treat this object as the start of a subgroup)
          // OPS-hi 1: fires per group start — demoted from .info to .debug.
          log.debug('No active GOP stream, opening new stream for group', {
            trackAlias: aliasKey,
            groupId: metadata.groupId,
            objectId: metadata.objectId,
          });

          const pfSendOrder = this.deriveSendOrder(trackAlias, priority, metadata.groupId);
          const streamInfo = await this.openSubgroupStream(trackAlias, pfSendOrder !== undefined ? { sendOrder: pfSendOrder } : undefined);
          const [subgroupHeader, hasExtensions] = this.codec.encodeSubgroupHeader({
            trackAlias,
            groupId: metadata.groupId,
            subgroupId: 0,
            publisherPriority: priority,
          }, false);

          const objectData = this.codec.encodeStreamObject(
            metadata.objectId,
            data,
            ObjectStatus.NORMAL,
            -1,
            hasExtensions
          );

          const combinedData = new Uint8Array(subgroupHeader.length + objectData.length);
          combinedData.set(subgroupHeader, 0);
          combinedData.set(objectData, subgroupHeader.length);

          await this.doWriteStream(streamInfo, combinedData);

          this.activeVideoStreams.set(aliasKey, {
            writer: streamInfo.writer!,
            streamId: streamInfo.streamId!,
            groupId: metadata.groupId,
            objectCount: 1,
            previousObjectId: metadata.objectId,
            hasExtensions,
          });
          return;
        }

        if (existing.groupId !== metadata.groupId) {
          log.warn('P-frame groupId mismatch, closing stream and creating new', {
            trackAlias: aliasKey,
            existingGroupId: existing.groupId,
            objectGroupId: metadata.groupId,
          });
          try {
            await this.doCloseStream({ writer: existing.writer, streamId: existing.streamId });
          } catch {
            // Ignore close errors
          }
          this.activeVideoStreams.delete(aliasKey);
          await this.sendObjectViaStream(trackAlias, data, metadata, priority);
          return;
        }

        // Build extensions map if maxCacheDuration was set on the keyframe
        const extensions = objectExtensions(metadata.properties, this.legacyCacheDuration(existing.maxCacheDuration));

        const objectData = this.codec.encodeStreamObject(
          metadata.objectId,
          data,
          ObjectStatus.NORMAL,
          existing.previousObjectId, // Delta encoding from previous object
          existing.hasExtensions,
          extensions
        );

        try {
          await this.doWriteStream({ writer: existing.writer, streamId: existing.streamId }, objectData);
          existing.objectCount++;
          existing.previousObjectId = metadata.objectId; // Update for next delta

          log.debug('Added P-frame to GOP stream', {
            trackAlias: aliasKey,
            groupId: metadata.groupId,
            objectId: metadata.objectId,
            objectCount: existing.objectCount,
            payloadSize: data.byteLength,
          });
        } catch (writeErr) {
          const errMsg = (writeErr as Error).message;
          if (errMsg.includes('not found') || errMsg.includes('STOP_SENDING')) {
            // OPS-hi 1: keep at info — genuinely useful on error paths but not per-frame.
            // (this only fires on write failure, not per successful object)
            log.info('GOP stream closed by relay, reopening for same group', {
              trackAlias: aliasKey,
              groupId: metadata.groupId,
              objectId: metadata.objectId,
            });
            this.activeVideoStreams.delete(aliasKey);

            // Reopen stream and retry as if this is a new keyframe for the same group
            const reopenSendOrder = this.deriveSendOrder(trackAlias, priority, metadata.groupId);
            const streamInfo = await this.openSubgroupStream(trackAlias, reopenSendOrder !== undefined ? { sendOrder: reopenSendOrder } : undefined);
            const [subgroupHeader, hasExtensions] = this.codec.encodeSubgroupHeader({
              trackAlias,
              groupId: metadata.groupId,
              subgroupId: 0,
              publisherPriority: priority,
            }, false /* not endOfGroup - stream stays open */);

            const retryObjectData = this.codec.encodeStreamObject(
              metadata.objectId,
              data,
              ObjectStatus.NORMAL,
              -1, // first object in new subgroup
              hasExtensions
            );

            const combinedData = new Uint8Array(subgroupHeader.length + retryObjectData.length);
            combinedData.set(subgroupHeader, 0);
            combinedData.set(retryObjectData, subgroupHeader.length);

            await this.doWriteStream(streamInfo, combinedData);

            this.activeVideoStreams.set(aliasKey, {
              writer: streamInfo.writer!,
              streamId: streamInfo.streamId!,
              groupId: metadata.groupId,
              objectCount: 1,
              previousObjectId: metadata.objectId,
              hasExtensions,
            });
          } else {
            throw writeErr;
          }
        }
      }
    } catch (err) {
      log.error('Failed to send video object with GOP batching', {
        trackAlias: aliasKey,
        groupId: metadata.groupId,
        objectId: metadata.objectId,
        newGroup: metadata.newGroup,
        error: (err as Error).message,
      });
      this.activeVideoStreams.delete(aliasKey);
    }
  }

  /**
   * Close video GOP stream
   */
  private async closeVideoGOPStream(trackAlias: string): Promise<void> {
    const existing = this.activeVideoStreams.get(trackAlias);
    if (existing) {
      // §8: stream is closing cleanly — cancel the pending deadline.
      this.publisherDeliveryTimeouts.disarm(`pub-sg:${trackAlias}:${existing.groupId}:0`);
      const finishKey = this.armFinishTimer(trackAlias, existing);
      try {
        await this.doCloseStream({ writer: existing.writer, streamId: existing.streamId });
        // OPS-hi 1: fires per group boundary — demoted from .info to .debug.
        log.debug('Closed video GOP stream', {
          trackAlias,
          groupId: existing.groupId,
          objectCount: existing.objectCount,
        });
      } catch (err) {
        log.warn('Error closing video GOP stream', {
          trackAlias,
          error: (err as Error).message,
        });
      } finally {
        this.disarmFinishTimer(finishKey);
      }
      this.activeVideoStreams.delete(trackAlias);
    }
  }

  /**
   * Pause a subscription
   */
  async pauseSubscription(subscriptionId: number): Promise<void> {
    const subscription = this.subscriptionManager.get(subscriptionId);
    if (!subscription) {
      log.warn('No subscription found for pause', { subscriptionId });
      return;
    }

    if (subscription.paused) {
      log.info('Subscription already paused', { subscriptionId });
      return;
    }

    log.info('Pausing subscription', { subscriptionId });

    if (this.isDraft18) {
      await this.sendRequestUpdate(subscription.requestId, false);
      subscription.paused = true;
    } else {
      const subscribeUpdateMessage = {
        type: MessageType.SUBSCRIBE_UPDATE as const,
        requestId: BigInt(this.getNextRequestId()),
        subscriptionRequestId: subscription.requestId,
        startLocation: { groupId: 0n, objectId: 0n },
        endGroup: 0n,
        subscriberPriority: 128,
        forward: 0,
      };

      try {
        const updateBytes = this.codec.encodeControlMessage(subscribeUpdateMessage);
        await this.doSendControl(updateBytes);
        subscription.paused = true;
        log.info('Sent SUBSCRIBE_UPDATE (pause)', { subscriptionId, requestId: subscribeUpdateMessage.requestId.toString() });
      } catch (err) {
        log.error('Failed to send SUBSCRIBE_UPDATE (pause)', { error: (err as Error).message });
        throw err;
      }
    }
  }

  /**
   * Resume a subscription
   */
  async resumeSubscription(subscriptionId: number): Promise<void> {
    const subscription = this.subscriptionManager.get(subscriptionId);
    if (!subscription) {
      log.warn('No subscription found for resume', { subscriptionId });
      return;
    }

    if (!subscription.paused) {
      log.info('Subscription not paused', { subscriptionId });
      return;
    }

    log.info('Resuming subscription', { subscriptionId });

    if (this.isDraft18) {
      await this.sendRequestUpdate(subscription.requestId, true);
      subscription.paused = false;
    } else {
      const subscribeUpdateMessage = {
        type: MessageType.SUBSCRIBE_UPDATE as const,
        requestId: BigInt(this.getNextRequestId()),
        subscriptionRequestId: subscription.requestId,
        startLocation: { groupId: 0n, objectId: 0n },
        endGroup: 0n,
        subscriberPriority: 128,
        forward: 1,
      };

      try {
        const updateBytes = this.codec.encodeControlMessage(subscribeUpdateMessage);
        await this.doSendControl(updateBytes);
        subscription.paused = false;
        log.info('Sent SUBSCRIBE_UPDATE (resume)', { subscriptionId, requestId: subscribeUpdateMessage.requestId.toString() });
      } catch (err) {
        log.error('Failed to send SUBSCRIBE_UPDATE (resume)', { error: (err as Error).message });
        throw err;
      }
    }
  }

  /**
   * Seek a subscription to a specific position. Draft-18/22 move its start
   * with a REQUEST_UPDATE on the subscription's request stream and resume
   * delivery; earlier drafts send SUBSCRIBE_UPDATE. Used for live trick play.
   */
  async seekSubscription(
    subscriptionId: number,
    groupId: number,
    objectId: number = 0
  ): Promise<void> {
    const subscription = this.subscriptionManager.get(subscriptionId);
    if (!subscription) {
      log.warn('No subscription found for seek', { subscriptionId });
      return;
    }

    log.info('Seeking subscription', { subscriptionId, groupId, objectId });

    if (this.isDraft18) {
      await this.sendRequestUpdate(subscription.requestId, true, {
        seekTo: { group: BigInt(groupId), object: BigInt(objectId) },
      });
      subscription.paused = false;
      return;
    }

    const subscribeUpdateMessage = {
      type: MessageType.SUBSCRIBE_UPDATE as const,
      requestId: BigInt(this.getNextRequestId()),
      subscriptionRequestId: subscription.requestId,
      startLocation: { groupId: BigInt(groupId), objectId: BigInt(objectId) },
      endGroup: 0n,
      subscriberPriority: 128,
      forward: 1,
    };

    try {
      const updateBytes = this.codec.encodeControlMessage(subscribeUpdateMessage);
      await this.doSendControl(updateBytes);
      log.info('Sent SUBSCRIBE_UPDATE (seek)', {
        subscriptionId,
        requestId: subscribeUpdateMessage.requestId.toString(),
        groupId,
        objectId,
      });
    } catch (err) {
      log.error('Failed to send SUBSCRIBE_UPDATE (seek)', { error: (err as Error).message });
      throw err;
    }
  }

  /**
   * Check if a subscription is paused
   */
  isSubscriptionPaused(subscriptionId: number): boolean {
    const subscription = this.subscriptionManager.get(subscriptionId);
    return subscription?.paused ?? false;
  }

  /**
   * Get subscription info
   */
  getSubscription(subscriptionId: number): SubscriptionInfo | undefined {
    const sub = this.subscriptionManager.get(subscriptionId);
    if (!sub) return undefined;
    return {
      subscriptionId: sub.subscriptionId,
      requestId: sub.requestId,
      namespace: sub.namespace,
      trackName: sub.trackName,
      trackAlias: sub.trackAlias,
      paused: sub.paused,
    };
  }

  /**
   * Get publication info
   */
  getPublication(trackAlias: bigint | string): PublicationInfo | undefined {
    const pub = this.publicationManager.get(trackAlias);
    if (!pub) return undefined;
    return {
      trackAlias: pub.trackAlias,
      namespace: pub.namespace,
      trackName: pub.trackName,
      priority: pub.priority,
      deliveryMode: pub.deliveryMode,
    };
  }

  /**
   * Register an event handler
   */
  on(event: 'state-change', handler: (state: SessionState) => void): () => void;
  on(event: 'object', handler: (data: ReceivedObjectEvent) => void): () => void;
  on(event: 'error', handler: (err: Error) => void): () => void;
  on(event: 'publish-stats', handler: (stats: PublishStatsEvent) => void): () => void;
  on(event: 'subscribe-stats', handler: (stats: SubscribeStatsEvent) => void): () => void;
  on(event: 'subscribe-ok', handler: (event: SubscribeOkEvent) => void): () => void;
  on(event: 'subscribe-error', handler: (event: SubscribeErrorEvent) => void): () => void;
  on(event: 'namespace-error', handler: (event: NamespaceErrorEvent) => void): () => void;
  on(event: 'request-ok', handler: (event: RequestOkEvent) => void): () => void;
  on(event: 'publish-done', handler: (event: PublishDoneEvent) => void): () => void;
  on(event: 'publish-blocked', handler: (event: PublishBlockedEvent) => void): () => void;
  on(event: 'subscription-cancelled', handler: (event: SubscriptionCancelledEvent) => void): () => void;
  on(event: 'session-terminated', handler: (event: SessionTerminatedEvent) => void): () => void;
  on(event: 'session-migrating', handler: (event: SessionMigrationEvent) => void): () => void;
  on(event: 'session-migrated', handler: (event: SessionMigrationEvent) => void): () => void;
  on(event: 'incoming-subscribe', handler: (event: IncomingSubscribeEvent) => void): () => void;
  on(event: 'incoming-subscribe-tracks', handler: (event: IncomingSubscribeTracksEvent) => void): () => void;
  on(event: 'incoming-publish', handler: (event: IncomingPublishEvent) => void): () => void;
  on(event: 'namespace-acknowledged', handler: (data: { namespace: string[] }) => void): () => void;
  on(event: 'namespace-announced', handler: (event: NamespaceAnnouncedEvent) => void): () => void;
  on(event: 'namespace-done', handler: (event: NamespaceDoneEvent) => void): () => void;
  // FETCH / DVR events
  on(event: 'fetch-object', handler: (event: FetchObjectEvent) => void): () => void;
  on(event: 'fetch-complete', handler: (event: FetchCompleteEvent) => void): () => void;
  on(event: 'fetch-stream-complete', handler: (event: FetchStreamCompleteEvent) => void): () => void;
  on(event: 'fill-stream-ended', handler: (event: FillStreamEndedEvent) => void): () => void;
  on(event: 'fetch-gap', handler: (event: FetchGapEvent) => void): () => void;
  on(event: 'fetch-error', handler: (event: FetchErrorEvent) => void): () => void;
  on(event: 'incoming-fetch', handler: (event: IncomingFetchEvent) => void): () => void;
  // Message logging events
  on(event: 'message-sent', handler: (event: MessageLogEvent) => void): () => void;
  on(event: 'message-received', handler: (event: MessageLogEvent) => void): () => void;
  // Forward state events
  on(event: 'forward-state-change', handler: (event: ForwardStateChangeEvent) => void): () => void;
  on(event: 'forward-paused', handler: (event: { subscriptionRequestId: bigint }) => void): () => void;
  on(event: 'forward-resumed', handler: (event: { requestId: bigint }) => void): () => void;
  on(event: 'namespace-forward-paused', handler: (event: NamespaceForwardEvent) => void): () => void;
  on(event: 'namespace-forward-resumed', handler: (event: NamespaceForwardEvent) => void): () => void;
  on(event: 'new-group-request', handler: (event: NewGroupRequestEvent) => void): () => void;
  on(event: 'stream-reset', handler: (event: StreamResetEvent) => void): () => void;
  on(event: 'delivery-timeout', handler: (event: DeliveryTimeoutEvent) => void): () => void;
  on(event: 'goaway', handler: (event: GoAwayEvent) => void): () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: SessionEventType, handler: (data: any) => void): () => void {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    this.handlers.get(event)!.add(handler);

    return () => {
      this.handlers.get(event)?.delete(handler);
    };
  }

  // =========================================================================
  // Private methods
  // =========================================================================

  /**
   * Wait for SERVER_SETUP message (draft-14/16)
   */
  private waitForServerSetup(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Timeout waiting for SERVER_SETUP'));
      }, 10000);

      const handler = (message: MOQTMessage) => {
        if (message.type === MessageType.SERVER_SETUP) {
          clearTimeout(timeout);
          const serverSetup = message as ServerSetupMessage;
          log.debug('Received SERVER_SETUP', {
            version: serverSetup.selectedVersion,
          });
          this.emitMessageReceived('SERVER_SETUP', 0, `version=${serverSetup.selectedVersion}`, { version: serverSetup.selectedVersion });
          this.setState('ready');
          resolve();
        }
      };

      this.onMessage = handler;
    });
  }

  /**
   * Wait for SERVER_SETUP message.
   *
   * Draft-18 lets either endpoint send SETUP first on the shared setup stream,
   * so SERVER_SETUP can arrive before this waiter installs its handler. Any
   * setup messages that arrived before subscription are queued in
   * `pendingSetupMessages` and drained here.
   */
  private waitForServerSetupDraft18(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Timeout waiting for SERVER_SETUP'));
      }, 10000);

      const handler = (message: ControlMessageDraft18) => {
        if (message.type === MessageTypeDraft18.SERVER_SETUP) {
          clearTimeout(timeout);
          const serverSetup = message as ServerSetupMessageDraft18;
          this._peerExtensions = serverSetup.extensions;
          if ((serverSetup as any).maxRequestUpdates !== undefined) {
            this.peerMaxRequestUpdates = (serverSetup as any).maxRequestUpdates;
          }
          this.peerMaxFilterRanges = serverSetup.maxFilterRanges ?? 0;
          // Draft-23 §9.1.8: we may now send up to the peer's limit
          this.codec.setControlMessageLimits({
            maxSendLength: serverSetup.maxControlMessageSize ?? DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
          });
          log.debug('Received SERVER_SETUP', {
            version: serverSetup.selectedVersion,
            role: serverSetup.role,
            extensionCount: serverSetup.extensions?.size ?? 0,
          });
          this.setState('ready');
          resolve();
        }
      };

      this.onSetupMessage = handler;

      // Drain anything that arrived before we subscribed.
      if (this.pendingSetupMessages.length > 0) {
        const queued = this.pendingSetupMessages;
        this.pendingSetupMessages = [];
        for (const m of queued) handler(m);
      }
    });
  }

  /** Draft-18 setup message handler */
  private onSetupMessage?: (message: ControlMessageDraft18) => void;
  /** Setup messages received before `onSetupMessage` was registered. */
  private pendingSetupMessages: ControlMessageDraft18[] = [];

  /** Setup message buffer for draft-18 */
  private setupBuffer = new Uint8Array(0);
  private setupBufferOffset = 0;
  /** True once the peer's SETUP arrived; the control stream then carries GOAWAY only (draft-22 §9, §9.2). */
  private peerSetupSeen = false;

  /**
   * Handle bytes from the peer's control stream: its SETUP (Length | Options,
   * the type is implicit), then framed messages. GOAWAY is the only other
   * message allowed there (draft-22 Table 5).
   */
  private handleSetupMessage(data: Uint8Array): void {
    const hex = Array.from(data.subarray(0, Math.min(32, data.length)))
      .map(b => b.toString(16).padStart(2, '0')).join(' ');
    log.info('Setup message received', { size: data.length, hex });

    // Append to buffer
    if (this.setupBuffer.length === 0) {
      this.setupBuffer = new Uint8Array(data);
      this.setupBufferOffset = 0;
    } else {
      const remaining = this.setupBuffer.length - this.setupBufferOffset;
      const newBuffer = new Uint8Array(remaining + data.length);
      newBuffer.set(this.setupBuffer.subarray(this.setupBufferOffset));
      newBuffer.set(data, remaining);
      this.setupBuffer = newBuffer;
      this.setupBufferOffset = 0;
    }

    while (this.setupBufferOffset < this.setupBuffer.length) {
      try {
        const view = this.setupBuffer.subarray(this.setupBufferOffset);
        const [message, bytesRead] = this.peerSetupSeen
          ? this.codec.decodeControlMessage(view)
          : this.codec.decodeSetupStream(view);
        this.setupBufferOffset += bytesRead;

        log.info('Received control stream message', {
          type: MessageTypeDraft18[message.type],
        });

        if (this.peerSetupSeen) {
          this.routeSetupStreamMessage(message as ControlMessageDraft18);
          continue;
        }

        this.peerSetupSeen = true;
        if (!this.acceptServerSetup(message as ServerSetupMessageDraft18)) {
          return;
        }
        this.deliverPeerSetup(message as ControlMessageDraft18);
      } catch (err) {
        if (isIncompleteDecode(err)) {
          break;
        }
        if (!this.closeOnFatalDecode(err)) {
          log.error('Error handling setup message', err as Error);
        }
        return;
      }
    }

    // Reset buffer if all consumed
    if (this.setupBufferOffset >= this.setupBuffer.length) {
      this.setupBuffer = new Uint8Array(0);
      this.setupBufferOffset = 0;
    }
  }

  /**
   * The peer's control stream ended, by FIN or reset. It MUST stay open for
   * the session's lifetime, so the session closes as a PROTOCOL_VIOLATION
   * (draft-22 §6.3). Ignored once the session is over or being closed by us.
   */
  private handleControlStreamEnded(): void {
    // A transport close ends the stream too; let the peer's close, and its code, arrive first
    setTimeout(() => {
      if (this.closeStarted || this._state === 'none' || this._state === 'error') {
        return;
      }

      // Draft-23 §6.3: CLOSED_CONTROL_STREAM
      this.closeForViolation('closed-control-stream', 'The peer closed its control stream');
    }, CONTROL_STREAM_END_GRACE_MS);
  }

  /**
   * A server must not send PATH or AUTHORITY; a client that receives one
   * closes the session (draft-22 §9.1.1, §9.1.2). Returns whether the SETUP
   * is acceptable.
   */
  private acceptServerSetup(setup: ServerSetupMessageDraft18): boolean {
    // Draft-22 §9.1.4: a REGISTER in SETUP is treated as USE_VALUE, but we have no Alias to use or delete
    if (setup.authToken) {
      assertNoAliasReference(setup.authToken);
    }

    const code = setup.path !== undefined
      ? SessionErrorCodeDraft18.INVALID_PATH
      : setup.authority !== undefined ? SessionErrorCodeDraft18.INVALID_AUTHORITY : undefined;
    if (code === undefined) {
      return true;
    }

    void this.close({ code, reason: 'The server sent a PATH or AUTHORITY setup option' }).catch(() => {});

    return false;
  }

  /**
   * Hand the peer's SETUP to the waiter in `setup()`. SERVER_SETUP can arrive
   * before the waiter subscribes (draft-18 lets either side send first), so
   * it is queued until then.
   */
  private deliverPeerSetup(message: ControlMessageDraft18): void {
    if (this.onSetupMessage) {
      this.onSetupMessage(message);
    } else {
      this.pendingSetupMessages.push(message);
    }
  }

  /**
   * Route a message on the peer's control stream after its SETUP. Only GOAWAY
   * belongs there (draft-22 §9.2, Table 5); anything else, including a second
   * SETUP, closes the session.
   */
  private routeSetupStreamMessage(message: ControlMessageDraft18): void {
    if (message.type === MessageTypeDraft18.GOAWAY) {
      this.handleIncomingGoAwayDraft18(message as GoAwayMessageDraft18);
      return;
    }

    // Draft-23 §9: UNEXPECTED_MESSAGE
    this.closeForViolation('unexpected-message', `Message type ${message.type} is not allowed on the control stream`);
  }

  /**
   * Handle incoming bidirectional stream (draft-18 server-initiated requests)
   */
  private handleIncomingBidiStream(stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }): void {
    log.info('Handling incoming bidi stream');
    this.processIncomingBidiStream(stream).catch(err => {
      log.error('Error processing incoming bidi stream', { error: (err as Error).message });
    });
  }

  /**
   * Process incoming bidi stream: read request, dispatch, respond. A request
   * we accept stays open and keeps being read (see `readRequestStream`); any
   * other ends here with our FIN.
   */
  private async processIncomingBidiStream(stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }): Promise<void> {
    // The request stream owns the only writer. Handlers get `handlerWritable`,
    // which forwards their writes to it, so they can respond (and emit events
    // that write, like a REQUEST_UPDATE) while it is already registered.
    const held = stream.writable.getWriter();
    const requestStream = new Draft18RequestStream(
      this.codec,
      stream.readable,
      async (data) => {
        await held.write(data);
      },
      async () => {
        try { await held.close(); } catch { /* already closed */ }
      },
      async (code) => {
        try { await held.abort(streamResetReason(code)); } catch { /* already closed */ }
      },
    );
    const handlerWritable = new WritableStream<Uint8Array>({
      write: (data) => requestStream.write(data),
      close: () => requestStream.close(),
    });
    let registeredId: bigint | undefined;

    try {
      const message = (await requestStream.readMessage()) as ControlMessageDraft18;

      log.info('Received message on incoming bidi stream', { type: MessageTypeDraft18[message.type] });

      // A bidi stream begins with a request; any other message closes the session (draft-22 §6.3)
      if (!PEER_REQUEST_TYPES.has(message.type)) {
        this.closeForUnexpectedMessage(message, 'a new bidirectional stream');
        return;
      }

      assertNoTokenAlias(message);

      const peerRequestId = (message as { requestId: bigint }).requestId;
      if (!this.acceptPeerRequestId(peerRequestId)) {
        return;
      }

      // After our GOAWAY a request is refused, not served (draft-18 §10.4, draft-22 §9.2)
      if (this.goAwaySent) {
        await this.sendRequestErrorOnStream(
          handlerWritable,
          peerRequestId,
          RequestErrorCodeDraft18.GOING_AWAY,
          'Session is going away',
        );
        return;
      }

      // Draft-22 §2.4.3, §6.5: a reserved namespace we do not serve does not exist
      if (isUnservedNamespace(this.referencedNamespace(message))) {
        await this.sendRequestErrorOnStream(
          handlerWritable,
          peerRequestId,
          RequestErrorCodeDraft18.DOES_NOT_EXIST,
          'Reserved namespace',
        );
        return;
      }

      // Register before dispatch: a handler's events can reach for this stream.
      // The peer's STOP_SENDING rejects `closed` (draft-22 §3.1).
      if (ACCEPTED_REQUEST_TYPES.has(message.type)) {
        registeredId = (message as { requestId: bigint }).requestId;
        const id = registeredId;
        this.activeRequestStreams.set(id, requestStream);
        held.closed.catch(() => this.handlePeerCancel(id, requestStream));
      }

      // Dispatch based on message type
      switch (message.type) {
        case MessageTypeDraft18.SUBSCRIBE:
          await this.handleIncomingSubscribeDraft18(message as SubscribeMessageDraft18, handlerWritable);
          break;

        case MessageTypeDraft18.PUBLISH:
          await this.handleIncomingPublishDraft18(message as PublishMessageDraft18 | PublishMessageDraft22, handlerWritable);
          break;

        case MessageTypeDraft18.FETCH:
          await this.handleIncomingFetchDraft18(message as FetchMessageDraft18, handlerWritable);
          break;

        case MessageTypeDraft18.TRACK_STATUS:
          await this.handleIncomingTrackStatusDraft18(message as TrackStatusMessageDraft18 | TrackStatusMessageDraft22, handlerWritable);
          break;

        case MessageTypeDraft18.SUBSCRIBE_NAMESPACE:
          await this.handleIncomingSubscribeNamespaceDraft18(message as SubscribeNamespaceMessageDraft18, handlerWritable);
          break;

        case MessageTypeDraft18.PUBLISH_NAMESPACE:
          await this.handleIncomingPublishNamespaceDraft18(message as PublishNamespaceMessageDraft18, handlerWritable);
          break;

        case MessageTypeDraft18.SUBSCRIBE_TRACKS:
          await this.handleIncomingSubscribeTracksDraft18(message as SubscribeTracksMessageDraft18 | SubscribeTracksMessageDraft22, handlerWritable);
          break;
      }

      // An accepted request can still get REQUEST_UPDATEs and must end with
      // our own message, so it stays registered and read.
      if (registeredId !== undefined && this.incomingRequestKinds.has(registeredId)) {
        void this.readRequestStream(registeredId, requestStream);
        return;
      }
    } catch (err) {
      if (!this.closeOnFatalDecode(err)) {
        log.error('Error reading incoming bidi stream', { error: (err as Error).message });
      }
    }

    // Not accepted: unregister, unless the stream already ended itself.
    if (registeredId !== undefined && this.activeRequestStreams.get(registeredId) === requestStream) {
      this.activeRequestStreams.delete(registeredId);
    }

    // Anything else is finished: FIN our direction (draft-22 §6.4.2.2).
    await requestStream.close();
  }

  /** The Track Namespace or prefix a request names; none for a Joining FETCH, which names a subscription. */
  private referencedNamespace(request: ControlMessageDraft18): string[] {
    const { trackNamespace, trackNamespacePrefix } = request as { trackNamespace?: string[]; trackNamespacePrefix?: string[] };

    return trackNamespace ?? trackNamespacePrefix ?? [];
  }

  /**
   * Handle incoming SUBSCRIBE on bidi stream (we are the publisher)
   */
  private async handleIncomingSubscribeDraft18(
    message: SubscribeMessageDraft18,
    writable: WritableStream<Uint8Array>
  ): Promise<void> {
    const namespace = message.trackNamespace;
    const trackName = message.trackName;
    const fullTrackNameStr = [...namespace, trackName].join('/');

    log.info('Received SUBSCRIBE (draft-18 bidi)', {
      requestId: message.requestId.toString(),
      namespace: namespace.join('/'),
      trackName,
    });

    if (await this.rejectRangeFilters(message, writable)) {
      return;
    }

    // B3 SEC: peer-initiated draft-18 subscribe creates a publication for
    // this subscriber; gate on maxTracks before accepting.
    try {
      this.enforceResourceLimit('tracks', this.publicationManager.size, this.maxTracks);
    } catch {
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.EXCESSIVE_LOAD,
        'Too many tracks',
      );
      return;
    }

    // Check if this matches any announced namespace
    const announceInfo = this.matchesAnnouncedNamespace(namespace);

    if (!announceInfo) {
      log.warn('SUBSCRIBE does not match any announced namespace', { namespace: namespace.join('/') });
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.DOES_NOT_EXIST,
        'No matching namespace',
      );
      return;
    }

    const largestLocation = this.publicationManager.largestOf(namespace, trackName);

    // Draft-18 §5.1.2: a range whose End Group is published has nothing to deliver. A d22 filter is always valid (§3.3.1).
    const range = this.subscribeRange(message, largestLocation);
    if (!this.isDraft22 && endsBefore(range, largestLocation)) {
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.INVALID_RANGE,
        'End Group is already published',
      );
      return;
    }

    // Draft-18 §5.1: at most one subscription per Track and role (d22 allows several)
    if (!this.isDraft22 && this.publicationManager.getByTrackName(namespace, trackName)) {
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.DUPLICATE_SUBSCRIPTION,
        'Track already has a subscriber',
      );
      return;
    }

    // Assign track alias
    const trackAlias = this.nextPublicationAlias++;

    // Send SUBSCRIBE_OK with the track alias we'll use on data streams.
    // Advertise §10.2.10 EXPIRES when the announcer configured it — 0 means
    // "no expiration" per spec, undefined omits the parameter.
    const expires = announceInfo.options.expires;
    const subscribeOk: SubscribeOkMessageDraft18 = {
      type: MessageTypeDraft18.SUBSCRIBE_OK,
      requestId: message.requestId,
      trackAlias,
      largestLocation,
      expires: expires !== undefined ? BigInt(expires) : undefined,
    };
    const responseBytes = this.codec.encodeControlMessage(subscribeOk);
    const writer = writable.getWriter();
    await writer.write(responseBytes);
    writer.releaseLock();

    // Remember the kind so a later REQUEST_UPDATE (§10.9.1) routes correctly
    this.incomingRequestKinds.set(message.requestId, 'subscribe');

    // §7 — pull subscriber-side scheduling hints from the SUBSCRIBE parameters
    // (§10.2 SUBSCRIBER_PRIORITY, GROUP_ORDER). Missing values fall back to
    // the neutral defaults (priority=128, ASCENDING).
    const sched = parseSubscriberSchedulingParams(message.parameters);
    const subscriberPriority = sched.subscriberPriority ?? 128;
    const subscriberGroupOrder = sched.groupOrder ?? GroupOrder.ASCENDING;
    // The subscriber's delivery timeouts (d22 §5.2) bound ours
    const timeouts = parseDeliveryTimeoutParams(message.parameters);
    const subscriberTimeouts = {
      subscriberSubgroupTimeoutMs: timeouts.subgroupMs,
      subscriberObjectTimeoutMs: timeouts.objectMs,
    };

    // Create publication entry
    const publication: InternalPublication = {
      trackAlias,
      namespace,
      trackName,
      priority: announceInfo.options.priority ?? 128,
      deliveryMode: announceInfo.options.deliveryMode ?? 'stream',
      audioDeliveryMode: announceInfo.options.audioDeliveryMode ?? 'datagram',
      requestId: message.requestId,
      cleanupHandlers: [],
      // The subscriber sets the initial Forward State (d22 §3.1.1, d18 §5.1)
      forward: message.forwardState === false ? 0 : 1,
      filter: range,
      subscriberPriority,
      subscriberGroupOrder,
      ...subscriberTimeouts,
    };
    this.publicationManager.add(publication);

    // Add to subscribers map. Bounded number cast: subscribers is keyed by
    // request id in the announce table which is locally scoped, but we must
    // stringify to keep bigint precision in future migration; today we still
    // key by number for cheap Map lookup (announcements are short-lived).
    const subscriber: IncomingSubscriber = {
      requestId: message.requestId,
      fullTrackName: { namespace, trackName },
      trackAlias,
      subscriberPriority,
      groupOrder: subscriberGroupOrder,
      active: true,
    };
    announceInfo.subscribers.set(message.requestId, subscriber);

    // Emit event
    this.emit('incoming-subscribe', {
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias,
    } as IncomingSubscribeEvent);

    log.info('Accepted SUBSCRIBE', { trackAlias: trackAlias.toString(), fullTrackName: fullTrackNameStr });

    if (this.isDraft22) {
      const { fill } = message as unknown as SubscribeMessageDraft22;
      if (fill) {
        await this.openFillStream(message.requestId, publication, fill);
      }
    }
  }

  /** The Locations a SUBSCRIBE selects, resolved against the Largest Object now (d22 §3.3.1, d18 §5.1.2). */
  private subscribeRange(message: SubscribeMessageDraft18, largest: Location | undefined): LocationRange {
    if (this.isDraft22) {
      return resolveLocationFilter((message as unknown as SubscribeMessageDraft22).locationFilter, largest);
    }

    return resolveSubscriptionFilter(message.filter, message.startLocation, message.endGroupDelta, largest);
  }

  /**
   * Serve FILL_PARAMETERS (draft-22 §3.4, §3.4.1). We keep no object cache,
   * so the fill fails: the fill fetch stream is opened with the Request ID of
   * the SUBSCRIBE or REQUEST_UPDATE and reset right after its FETCH_HEADER.
   * Nothing is opened for a paused subscription or an empty fill range, one
   * that is empty or starts after the Largest Object.
   */
  private async openFillStream(
    requestId: bigint,
    publication: InternalPublication,
    fill: FillParametersDraft22,
  ): Promise<void> {
    const largest = this.publicationManager.largestOf(publication.namespace, publication.trackName);
    if (publication.forward === 0 || largest === undefined) {
      return;
    }

    const range = fill.locationFilter ? resolveLocationFilter(fill.locationFilter, largest) : publication.filter ?? WHOLE_TRACK;
    if (compareLocations(range.start, largest) > 0) {
      return;
    }

    try {
      const stream = await this.doCreateStream();
      publication.streamsOpened = (publication.streamsOpened ?? 0) + 1;
      await this.doWriteStream(stream, this.codec.encodeFetchHeader({ requestId }));
      await this.abortStreamHandle(stream, StreamResetErrorCodeDraft18.INTERNAL_ERROR);
      this.decrementOpenStreamCount();
      log.info('Reset a fill stream: no objects are kept', { requestId: requestId.toString() });
    } catch (err) {
      log.warn('Could not open a fill stream', { requestId: requestId.toString(), error: (err as Error).message });
    }
  }

  /**
   * Handle incoming PUBLISH on bidi stream (we are the subscriber)
   */
  private async handleIncomingPublishDraft18(
    message: PublishMessageDraft18 | PublishMessageDraft22,
    writable: WritableStream<Uint8Array>
  ): Promise<void> {
    const namespace = message.trackNamespace;
    const trackName = message.trackName;
    const fullTrackNameStr = [...namespace, trackName].join('/');
    const namespaceStr = namespace.join('/');

    // B3 SEC: peer-initiated draft-18 publish creates a subscription for us
    // to ingest their track; gate on maxSubscriptions before accepting.
    try {
      this.enforceResourceLimit('subscriptions', this.subscriptionManager.size, this.maxSubscriptions);
    } catch {
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.EXCESSIVE_LOAD,
        'Too many subscriptions',
      );
      return;
    }

    log.info('Received PUBLISH (draft-18 bidi)', {
      requestId: message.requestId.toString(),
      namespace: namespaceStr,
      trackName,
      trackAlias: message.trackAlias.toString(),
    });

    // Our own track, echoed back to us: not wanted, but still answered (d22 §3.1, d18 §5.1)
    if (this.ownNamespacePrefix && namespacePrefixMatches(this.ownNamespacePrefix.split('/'), namespace)) {
      log.debug('Refusing own PUBLISH', { namespace: namespaceStr });
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.UNINTERESTED,
        'Own track',
      );
      return;
    }

    // Find matching namespace subscription, field by field (d22 §2.4.2)
    const matchingSubscription = [...this.namespaceSubscriptions.values()]
      .find((sub) => namespacePrefixMatches(sub.namespacePrefix, namespace));

    if (!matchingSubscription) {
      log.warn('PUBLISH does not match any namespace subscription', { publishNamespace: namespaceStr });
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.UNINTERESTED,
        'No matching subscription',
      );
      return;
    }

    const fault = this.checkTrackProperties(message.trackProperties, 'PUBLISH');
    if (fault === TrackPropertyFault.INVALID) {
      return;
    }
    if (fault !== undefined) {
      // Draft-22 §3.7: the subscriber MUST respond with PUBLISH_ERROR UNSUPPORTED_EXTENSION;
      // draft-23 §12.1: a Malformed Track is refused with MALFORMED_TRACK
      const { code, reason } = trackRefusal(fault);
      await this.sendRequestErrorOnStream(writable, message.requestId, code, reason);
      return;
    }

    if (!this.acceptTrackAlias(message.trackAlias, namespace, trackName)) {
      return;
    }
    if (!this.isDraft22 && !(await this.resolveDuplicatePublish(message, writable))) {
      return;
    }

    // Send REQUEST_OK to accept. §10.2.10 EXPIRES carries the namespace
    // subscription's expiry hint when set.
    const expires = matchingSubscription.expires;
    const requestOk: RequestOkMessageDraft18 = {
      type: MessageTypeDraft18.REQUEST_OK,
      requestId: message.requestId,
      expires: expires !== undefined ? BigInt(expires) : undefined,
    };
    const responseBytes = this.codec.encodeControlMessage(requestOk);
    const writer = writable.getWriter();
    await writer.write(responseBytes);
    writer.releaseLock();

    this.incomingRequestKinds.set(message.requestId, 'publish');

    // Register as subscription for object routing. The peer's Request ID (odd) is unique
    // among our own subscription IDs (even) and spends none of ours (d22 §6.4.2.1).
    const subscriptionId = narrowBigIntToNumber(message.requestId, 'PUBLISH.requestId');
    const subscription: InternalSubscription = {
      subscriptionId,
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias: message.trackAlias,
      // Draft-22 §3.1.1: the PUBLISH sets the initial state. Our draft-18 PUBLISH_OK sets it to 1.
      paused: this.isDraft22 && message.forwardState === false,
      onObject: matchingSubscription.onObject,
      dynamicGroups: parseTrackProperties(message.trackProperties)?.dynamicGroups === true,
      drainMs: Math.max(
        parseTrackProperties(message.trackProperties)?.subgroupDeliveryTimeoutMs ?? 0,
        parseTrackProperties(message.trackProperties)?.objectDeliveryTimeoutMs ?? 0,
      ),
    };
    this.subscriptionManager.add(subscription);

    // Store track info
    const trackInfo: IncomingPublishInfo = {
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias: message.trackAlias,
      groupOrder: GroupOrder.ASCENDING,
      acknowledged: true,
    };
    matchingSubscription.tracks.set(JSON.stringify([namespace, trackName]), trackInfo);

    this.emit('incoming-publish', {
      namespaceSubscriptionId: matchingSubscription.subscriptionId,
      subscriptionId,
      requestId: message.requestId,
      namespace,
      trackName,
      trackAlias: message.trackAlias,
      groupOrder: GroupOrder.ASCENDING,
      subscribeTracksId: 'subscribeTracksId' in message ? message.subscribeTracksId : undefined,
    } as IncomingPublishEvent);

    log.info('Accepted PUBLISH', { trackAlias: message.trackAlias.toString(), fullTrackName: fullTrackNameStr });
  }

  /**
   * Draft-18 §5.1: an endpoint has at most one subscription per Track and role.
   * A PUBLISH for a Track we already hold Established is refused with
   * DUPLICATE_SUBSCRIPTION; for one our own SUBSCRIBE is still Pending on, that
   * SUBSCRIBE ends first. Returns whether the PUBLISH may go on.
   */
  private async resolveDuplicatePublish(
    message: PublishMessageDraft18 | PublishMessageDraft22,
    writable: WritableStream<Uint8Array>,
  ): Promise<boolean> {
    const existing = this.subscriptionManager.getByTrackName(message.trackNamespace, message.trackName);
    if (!existing) {
      return true;
    }

    if (existing.trackAlias === undefined) {
      await this.abortRequestStream(existing.requestId);
      this.subscriptionManager.remove(existing.subscriptionId);
      this.dropFillStream(existing.requestId);

      return true;
    }

    await this.sendRequestErrorOnStream(
      writable,
      message.requestId,
      RequestErrorCodeDraft18.DUPLICATE_SUBSCRIPTION,
      'Already subscribed to this track',
    );

    return false;
  }

  /**
   * Handle incoming FETCH on bidi stream. We keep no objects, so a FETCH is
   * served only by a publication's `fetchHandler`; any other is refused and
   * the error says why (see `fetchRefusal`).
   */
  private async handleIncomingFetchDraft18(
    message: FetchMessageDraft18 | FetchMessageDraft22,
    writable: WritableStream<Uint8Array>
  ): Promise<void> {
    log.info('Received FETCH', { requestId: message.requestId.toString() });
    if (await this.rejectRangeFilters(message, writable)) {
      return;
    }

    const refusal = this.fetchRefusal(message);
    const server = refusal.code === RequestErrorCodeDraft18.NOT_SUPPORTED ? this.fetchServer(message) : undefined;
    if (server) {
      await this.serveFetch(message, writable, server);
      return;
    }
    await this.sendRequestErrorOnStream(writable, message.requestId, refusal.code, refusal.reason);
  }

  /**
   * The publication that serves a FETCH: a Standalone Fetch of a track with a
   * `fetchHandler`. Draft-22 and later have only Standalone Fetches.
   */
  private fetchServer(message: FetchMessageDraft18 | FetchMessageDraft22): InternalPublication | undefined {
    if (!this.isDraft22) {
      const fetch = message as FetchMessageDraft18;
      const standalone = fetch.fetchType !== undefined ? fetch.fetchType === FetchTypeDraft18.STANDALONE : !fetch.joiningFlag;
      if (!standalone) {
        return undefined;
      }
    }
    const publication = this.publicationManager.getByTrackName(message.trackNamespace ?? [], message.trackName ?? '');
    return publication?.fetchHandler ? publication : undefined;
  }

  /**
   * Serve a Standalone FETCH from the publication's `fetchHandler`: the
   * response first (draft-18 FETCH_OK with an exclusive End Location, d18
   * §10.13; draft-22 FETCH_OK with an inclusive one, d22 §9.12; draft-23
   * REQUEST_OK with LARGEST_OBJECT when the Largest Object is in the range,
   * d23 §3.2), then the objects in the requested group order on one
   * unidirectional stream ending with a FIN. Gaps mean the objects do not exist.
   */
  private async serveFetch(
    message: FetchMessageDraft18 | FetchMessageDraft22,
    writable: WritableStream<Uint8Array>,
    publication: InternalPublication,
  ): Promise<void> {
    const { requestId } = message;
    // fetchRefusal already checked there is a Largest Object at or after the Start Location
    const largest = this.publicationManager.largestOf(publication.namespace, publication.trackName)!;
    const descending = message.groupOrder === GroupOrder.DESCENDING;

    let start: Location;
    let end: FetchEnd;
    let respond: (served: FetchedObject[]) => ControlMessageDraft18;
    if (this.isDraft22) {
      const range = resolveLocationFilter((message as FetchMessageDraft22).locationFilter, largest);
      const resolved = fetchEndDraft22(range, largest);
      start = range.start;
      end = resolved.end;
      respond = this.isDraft23
        ? () => ({ type: MessageTypeDraft18.REQUEST_OK, requestId, largestLocation: resolved.largestInRange ? largest : undefined })
        : (served) => ({
          type: MessageTypeDraft18.FETCH_OK,
          requestId,
          endOfTrack: false,
          endLocation: inclusiveEndLocation(end, start, served),
        } as _FetchOkMessageDraft18 as ControlMessageDraft18);
    } else {
      const endLocation = fetchEndLocation((message as FetchMessageDraft18).endLocation, largest);
      start = (message as FetchMessageDraft18).startLocation;
      end = inclusiveEnd(endLocation);
      respond = () => ({ type: MessageTypeDraft18.FETCH_OK, requestId, endOfTrack: false, endLocation } as _FetchOkMessageDraft18 as ControlMessageDraft18);
    }
    const request = fetchRequest(requestId, publication.namespace, publication.trackName, start, end);

    let objects: FetchedObject[];
    try {
      objects = orderFetchedObjects(await publication.fetchHandler!(request), request, descending);
    } catch (err) {
      log.warn('fetchHandler failed', { requestId: requestId.toString(), error: (err as Error).message });
      await this.sendRequestErrorOnStream(writable, requestId, RequestErrorCodeDraft18.INTERNAL_ERROR, 'Fetch failed');
      return;
    }

    const writer = writable.getWriter();
    await writer.write(this.codec.encodeControlMessage(respond(objects)));
    writer.releaseLock();

    const rules = this.isDraft23 ? 'draft-23' : 'draft-18';
    const stream = await this.doCreateStream();
    try {
      await this.doWriteStream(stream, Draft18StreamCodec.encodeFetchHeader(requestId));
      let prior: FetchedObject | undefined;
      for (const object of objects) {
        await this.doWriteStream(stream, encodeFetchedObject(object, prior, publication.priority ?? 128, descending, rules));
        prior = object;
      }
    } finally {
      await this.doCloseStream(stream);
    }
    log.info('Served FETCH', { requestId: requestId.toString(), objects: objects.length });
  }

  /**
   * The error for a FETCH we cannot serve. The ones the spec mandates come
   * first: DOES_NOT_EXIST for a track we do not publish, INVALID_RANGE when no
   * Object was published or the Start Location is past the Largest Object
   * (d22 §3.2, d18 §10.12.3), or, in draft-23, when the range is relative.
   * A Joining FETCH (d18 §10.12.2) needs one of our
   * subscriptions that has Forward State 1. NOT_SUPPORTED is left for a range
   * that is valid but that we have no objects to serve.
   */
  private fetchRefusal(message: FetchMessageDraft18 | FetchMessageDraft22): { code: RequestErrorCodeDraft18; reason: string } {
    const joiningId = (message as FetchMessageDraft18).subscribeRequestId;
    const joined = joiningId === undefined ? undefined : this.publicationManager.getByRequestId(joiningId);
    if (joiningId !== undefined && !joined) {
      return { code: RequestErrorCodeDraft18.INVALID_JOINING_REQUEST_ID, reason: 'No such subscription to join' };
    }

    const namespace = joined?.namespace ?? message.trackNamespace ?? [];
    const trackName = joined?.trackName ?? message.trackName ?? '';
    const exists = this.matchesAnnouncedNamespace(namespace) !== undefined || this.publicationManager.getByTrackName(namespace, trackName) !== undefined;
    if (!exists) {
      return { code: RequestErrorCodeDraft18.DOES_NOT_EXIST, reason: 'Track not published by this session' };
    }

    // Draft-23 §3.2 (#1960): a FETCH range relative to Largest Object is INVALID_RANGE
    const filterType = (message as FetchMessageDraft22).locationFilter?.type;
    if (this.isDraft23 && (filterType === LocationFilterTypeDraft22.RELATIVE_START || filterType === LocationFilterTypeDraft22.NEXT_OBJECT)) {
      return { code: RequestErrorCodeDraft18.INVALID_RANGE, reason: 'A FETCH Location filter cannot be relative' };
    }

    const largest = this.publicationManager.largestOf(namespace, trackName);
    if (largest === undefined || joined?.forward === 0) {
      return { code: RequestErrorCodeDraft18.INVALID_RANGE, reason: 'No Objects to fetch' };
    }

    const start = this.fetchStart(message, largest);
    if (compareLocations(start, largest) > 0) {
      return { code: RequestErrorCodeDraft18.INVALID_RANGE, reason: 'Start Location is after the Largest Object' };
    }

    return { code: RequestErrorCodeDraft18.NOT_SUPPORTED, reason: 'Fetch not supported' };
  }

  /** The Start Location of a FETCH (d22 §9.20.9; d18 §10.12.1, §10.12.2). */
  private fetchStart(message: FetchMessageDraft18 | FetchMessageDraft22, largest: Location): Location {
    if (this.isDraft22) {
      return resolveLocationFilter((message as FetchMessageDraft22).locationFilter, largest).start;
    }

    const { fetchType, joiningStart, startLocation } = message as FetchMessageDraft18;
    if (fetchType === FetchTypeDraft18.JOINING_ABSOLUTE) {
      return { group: joiningStart ?? 0n, object: 0n };
    }

    return startLocation;
  }

  /**
   * Handle incoming TRACK_STATUS on bidi stream (draft-22 §9.13, draft-18 §10.14).
   *
   * Handled like a SUBSCRIBE that creates no state: a track under a namespace
   * we announce, or one we publish, answers with REQUEST_OK carrying the
   * LARGEST_OBJECT the track has published (omitted before any), and any
   * other with REQUEST_ERROR DOES_NOT_EXIST. The Track Properties are those a
   * SUBSCRIBE_OK would carry, and we send none.
   */
  private async handleIncomingTrackStatusDraft18(
    message: TrackStatusMessageDraft18 | TrackStatusMessageDraft22,
    writable: WritableStream<Uint8Array>
  ): Promise<void> {
    log.info('Received TRACK_STATUS', {
      requestId: message.requestId.toString(),
      namespace: message.trackNamespace.join('/'),
      trackName: message.trackName,
    });

    const known = this.matchesAnnouncedNamespace(message.trackNamespace) !== undefined
      || this.publicationManager.getByTrackName(message.trackNamespace, message.trackName) !== undefined;
    if (!known) {
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.DOES_NOT_EXIST,
        'Track not published by this session',
      );
      return;
    }

    const requestOk: RequestOkMessageDraft18 = {
      type: MessageTypeDraft18.REQUEST_OK,
      requestId: message.requestId,
      largestLocation: this.publicationManager.largestOf(message.trackNamespace, message.trackName),
    };
    const writer = writable.getWriter();
    try {
      await writer.write(this.codec.encodeControlMessage(requestOk));
    } finally {
      writer.releaseLock();
    }
  }

  /**
   * Handle incoming SUBSCRIBE_NAMESPACE on bidi stream (we are the publisher)
   */
  private async handleIncomingSubscribeNamespaceDraft18(
    message: SubscribeNamespaceMessageDraft18,
    writable: WritableStream<Uint8Array>
  ): Promise<void> {
    const prefix = message.trackNamespacePrefix;
    log.info('Received SUBSCRIBE_NAMESPACE', {
      requestId: message.requestId.toString(),
      prefix: prefix.join('/'),
    });

    // Draft-22 §4.2: a prefix that shares a common prefix with an established
    // subscription is refused. Draft-23 allows the overlap (#2018).
    if (!this.isDraft23 && this.incomingNamespaces.overlaps(prefix)) {
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.PREFIX_OVERLAP,
        'Prefix overlaps an established SUBSCRIBE_NAMESPACE',
      );
      return;
    }

    // Send REQUEST_OK
    const requestOk: RequestOkMessageDraft18 = {
      type: MessageTypeDraft18.REQUEST_OK,
      requestId: message.requestId,
    };
    const writer = writable.getWriter();
    await writer.write(this.codec.encodeControlMessage(requestOk));
    writer.releaseLock();

    // Remember the kind so a later REQUEST_UPDATE (§10.9.2) routes correctly
    this.incomingRequestKinds.set(message.requestId, 'subscribe-namespace');

    // Tell it every matching namespace we announce now, and later changes (§4.2)
    this.incomingNamespaces.add(message.requestId, prefix);
    for (const announceInfo of this.announcedNamespaces.values()) {
      await this.notifyNamespace(announceInfo.namespace, NamespaceChange.ANNOUNCED);
    }
  }

  /**
   * Send NAMESPACE or NAMESPACE_DONE to each SUBSCRIBE_NAMESPACE the change
   * concerns, as the suffix after its prefix (draft-22 §9.16, §9.17).
   */
  private async notifyNamespace(namespace: string[], change: NamespaceChange): Promise<void> {
    for (const notice of this.incomingNamespaces.record(namespace, change)) {
      const message: NamespaceMessageDraft18 | NamespaceDoneMessageDraft18 = change === NamespaceChange.ANNOUNCED
        ? { type: MessageTypeDraft18.NAMESPACE, trackNamespace: notice.suffix }
        : { type: MessageTypeDraft18.NAMESPACE_DONE, finalNamespace: notice.suffix };
      try {
        await this.activeRequestStreams.get(notice.requestId)?.write(this.codec.encodeControlMessage(message));
      } catch (err) {
        log.warn('Could not send a namespace change', { requestId: notice.requestId.toString(), error: (err as Error).message });
      }
    }
  }

  /**
   * Handle incoming PUBLISH_NAMESPACE on bidi stream (we are the subscriber)
   */
  private async handleIncomingPublishNamespaceDraft18(
    message: PublishNamespaceMessageDraft18,
    writable: WritableStream<Uint8Array>
  ): Promise<void> {
    const prefix = message.trackNamespacePrefix.join('/');
    log.info('Received PUBLISH_NAMESPACE', {
      requestId: message.requestId.toString(),
      prefix,
    });

    // Accept with REQUEST_OK
    const requestOk: RequestOkMessageDraft18 = {
      type: MessageTypeDraft18.REQUEST_OK,
      requestId: message.requestId,
    };
    const responseBytes = this.codec.encodeControlMessage(requestOk);
    const writer = writable.getWriter();
    await writer.write(responseBytes);
    writer.releaseLock();

    this.incomingRequestKinds.set(message.requestId, 'publish-namespace');

    log.info('Accepted PUBLISH_NAMESPACE', { prefix });
  }

  /**
   * Handle incoming SUBSCRIBE_TRACKS on bidi stream
   */
  private async handleIncomingSubscribeTracksDraft18(
    message: SubscribeTracksMessageDraft18 | SubscribeTracksMessageDraft22,
    writable: WritableStream<Uint8Array>
  ): Promise<void> {
    const prefix = message.trackNamespacePrefix;

    log.info('Received SUBSCRIBE_TRACKS', {
      requestId: message.requestId.toString(),
      prefix: prefix.join('/'),
      forwardState: message.forwardState,
      filter: 'filter' in message ? message.filter : undefined,
    });

    if (await this.rejectRangeFilters(message as RangeFilteredRequest, writable)) {
      return;
    }

    // Draft-22 §3.6: a prefix that shares a common prefix with an established
    // SUBSCRIBE_TRACKS is refused. Draft-23 allows the overlap (#2018).
    if (!this.isDraft23 && this.incomingTrackSubs.overlaps(prefix)) {
      await this.sendRequestErrorOnStream(
        writable,
        message.requestId,
        RequestErrorCodeDraft18.PREFIX_OVERLAP,
        'Prefix overlaps an established SUBSCRIBE_TRACKS',
      );
      return;
    }

    // Accept with REQUEST_OK
    const requestOk: RequestOkMessageDraft18 = {
      type: MessageTypeDraft18.REQUEST_OK,
      requestId: message.requestId,
    };
    const responseBytes = this.codec.encodeControlMessage(requestOk);
    const writer = writable.getWriter();
    await writer.write(responseBytes);
    writer.releaseLock();

    // SUBSCRIBE_TRACKS is a namespace-scoped subscription for track discovery;
    // future REQUEST_UPDATE on this requestId is §10.9.2 namespace-scoped.
    this.incomingRequestKinds.set(message.requestId, 'subscribe-tracks');
    this.incomingTrackSubs.add(message.requestId, prefix);

    // The application publishes the tracks the peer wants; a PUBLISH needs a track only it knows
    this.emit('incoming-subscribe-tracks', {
      requestId: message.requestId,
      namespacePrefix: prefix,
      forwardState: message.forwardState !== false,
    } as IncomingSubscribeTracksEvent);
  }

  /**
   * Route a draft-18 REQUEST_UPDATE (§10.9) to the correct variant handler
   * based on the request kind we previously accepted for `requestId`, the
   * request whose stream carried it (the update's own ID is a new one):
   * - §10.9.1 subscription-scoped → forward-paused / forward-resumed
   * - §10.9.2 namespace-scoped   → namespace-forward-paused / -resumed
   *
   */
  private dispatchRequestUpdateDraft18(
    message: RequestUpdateMessageDraft18 | RequestUpdateMessageDraft22,
    requestId: bigint = message.requestId,
  ): void {
    const kind = this.incomingRequestKinds.get(requestId) ?? 'unknown';
    log.info('Received REQUEST_UPDATE', {
      requestId: requestId.toString(),
      updateRequestId: message.requestId.toString(),
      forwardState: message.forwardState,
      variant: kind,
    });

    // §10.2.13 NEW_GROUP_REQUEST — the subscriber wants us to cut a new group.
    // Surfaced independently of pause/resume because the two flags can arrive
    // together (typical: resume forwarding *and* rebase on a keyframe).
    const ngrBytes = message.parameters?.get(RequestParameterDraft18.NEW_GROUP_REQUEST);
    if (ngrBytes && ngrBytes.length > 0) {
      let value: bigint;
      try {
        value = MOQTVarInt.decode(ngrBytes)[0];
      } catch {
        value = BigInt(ngrBytes[0] ?? 0);
      }
      // §9.20.19: act on 0 ("no Group information") or a value above the current Group
      const targetedPub = this.publicationManager.getByRequestId(requestId);
      if (value === 0n || targetedPub?.latestGroup === undefined || value > targetedPub.latestGroup) {
        this.emit('new-group-request', {
          requestId,
          value,
          forwardState: message.forwardState === true,
          ...(targetedPub ? { trackAlias: targetedPub.trackAlias } : {}),
        });
      }
    }

    if (kind === 'subscribe-namespace' || kind === 'subscribe-tracks') {
      // §10.9.2 — namespace-scoped update; do not touch per-track publications.
      // Draft-22 §9.20.18: an omitted FORWARD leaves the state unchanged
      if (message.forwardState === undefined) {
        return;
      }
      const event: NamespaceForwardEvent = { namespaceRequestId: requestId };
      this.emit(message.forwardState ? 'namespace-forward-resumed' : 'namespace-forward-paused', event);
      return;
    }

    // §7 / §10.9.1 — if the update carries a new SUBSCRIBER_PRIORITY, mirror
    // it onto the matching publication and the announced-subscriber entry. The
    // spec says a best effort SHOULD be made to apply the change to objects not
    // yet scheduled; we update state so future streams pick up the new value
    // via `computeSendOrder`. A GROUP_ORDER in the update is ignored: the group
    // order of an existing subscription cannot be changed (d22 §5.1.1).
    const sched = parseSubscriberSchedulingParams(message.parameters);
    if (sched.subscriberPriority !== undefined) {
      const pub = this.publicationManager.getByRequestId(requestId);
      if (pub) {
        pub.subscriberPriority = sched.subscriberPriority;
      }
      for (const info of this.announcedNamespaces.values()) {
        const sub = info.subscribers.get(requestId);
        if (sub) {
          sub.subscriberPriority = sched.subscriberPriority;
          break;
        }
      }
    }

    // §5.2: new delivery timeouts replace the subscriber's earlier ones
    const timeouts = parseDeliveryTimeoutParams(message.parameters);
    if (timeouts.subgroupMs !== undefined || timeouts.objectMs !== undefined) {
      const pub = this.publicationManager.getByRequestId(requestId);
      if (pub) {
        pub.subscriberSubgroupTimeoutMs = timeouts.subgroupMs ?? pub.subscriberSubgroupTimeoutMs;
        pub.subscriberObjectTimeoutMs = timeouts.objectMs ?? pub.subscriberObjectTimeoutMs;
      }
    }

    // The filter of the update replaces the subscription's (d22 §9.20.9, d18 §10.2.9)
    const range = this.updatedRange(message, requestId);
    const filtered = this.publicationManager.getByRequestId(requestId);
    if (range && filtered) {
      filtered.filter = range;
    }

    // §10.9.1 — subscription-scoped update. The forward-state flip applies to
    // the publication bound to this requestId, so a pause from one subscriber
    // doesn't stall the session's other tracks.
    if (message.forwardState === undefined) {
      return;
    }
    const forward = message.forwardState ? 1 : 0;
    this.publicationManager.setForwardByRequestId(requestId, forward);
    if (message.forwardState) {
      this.emit('forward-resumed', { requestId });
    } else {
      this.emit('forward-paused', { subscriptionRequestId: requestId });
    }
  }

  /**
   * Handle incoming PUBLISH_DONE
   */
  private handleIncomingPublishDoneDraft18(message: PublishDoneMessageDraft18): void {
    const requestId = message.requestId;
    log.info('Received PUBLISH_DONE', {
      requestId: requestId.toString(),
      finalGroup: message.finalLocation.group.toString(),
      finalObject: message.finalLocation.object.toString(),
      statusCode: message.statusCode?.toString(),
      reasonPhrase: message.reasonPhrase,
      streamCount: message.streamCount?.toString(),
    });

    // Find and remove the subscription by requestId
    const sub = this.subscriptionManager.findByRequestId(requestId);
    // Object-plane finalGroup/finalObject remain `number` (see PublishDoneEvent);
    // narrow with range check.
    this.emit('publish-done', {
      requestId,
      subscriptionId: sub?.subscriptionId,
      finalGroupId: narrowBigIntToNumber(message.finalLocation.group, 'PUBLISH_DONE.finalGroup'),
      finalObjectId: narrowBigIntToNumber(message.finalLocation.object, 'PUBLISH_DONE.finalObject'),
      statusCode: message.statusCode !== undefined ? Number(message.statusCode) : undefined,
      reasonPhrase: message.reasonPhrase,
      streamCount: message.streamCount !== undefined ? Number(message.streamCount) : undefined,
    } as PublishDoneEvent);

    if (sub) {
      this.retireSubscription(sub, message.streamCount);
    }
  }

  /**
   * PUBLISH_DONE ends a subscription, but objects can still be inbound through
   * prioritization or loss, so its routing stays for the larger of the
   * delivery timeouts. Nothing is awaited when it names no streams or no
   * timeout applies (draft-22 §9.9, §3.1.3).
   */
  private retireSubscription(subscription: InternalSubscription, streamCount: bigint | undefined): void {
    const drainMs = subscription.drainMs ?? 0;
    if (drainMs <= 0 || streamCount === 0n) {
      this.deleteSubscriptionState(subscription);

      return;
    }

    this.retireTimers.set(subscription.subscriptionId, setTimeout(() => {
      this.deleteSubscriptionState(subscription);
    }, drainMs));
    log.info('Subscription draining after PUBLISH_DONE', { subscriptionId: subscription.subscriptionId, drainMs });
  }

  /**
   * Delete a subscription's state and STOP_SENDING the streams still inbound
   * for it (draft-22 §9.9).
   */
  private deleteSubscriptionState(subscription: InternalSubscription): void {
    clearTimeout(this.retireTimers.get(subscription.subscriptionId));
    this.retireTimers.delete(subscription.subscriptionId);
    if (subscription.trackAlias !== undefined && this.isDraft18) {
      this.objectRouter.cancelSubgroupStreams(subscription.trackAlias);
    }
    this.subscriptionManager.remove(subscription.subscriptionId);
  }

  /**
   * Handle incoming GOAWAY (draft-18 §3.5 / §3.6).
   *
   * The peer is telling us to wind down. If `newSessionUri` is non-empty
   * (§3.6 migration), we cache it so callers can call `migrate()` later, and
   * — when `autoMigrate` was set on the session config — kick off migration
   * automatically after the current tick. The `goaway` event is emitted
   * regardless so callers can react (drain pending publishes, warn UI, etc.).
   *
   * A GOAWAY on a request stream (draft-22 §9.2) migrates only that request,
   * so `streamRequestId` is its stream, the event carries it as
   * `streamRequestId`, and the session keeps running.
   */
  private handleIncomingGoAwayDraft18(message: GoAwayMessageDraft18, streamRequestId?: bigint): void {
    const uri = message.newSessionUri && message.newSessionUri.length > 0
      ? webTransportUri(message.newSessionUri)
      : undefined;
    log.info('Received GOAWAY', {
      newSessionUri: uri,
      timeoutMs: message.timeout.toString(),
      requestId: message.requestId?.toString(),
      streamRequestId: streamRequestId?.toString(),
    });

    if (!this.acceptGoAway(message, streamRequestId)) {
      return;
    }

    // On the control stream an empty URI means the current one (draft-22 §9.2)
    const migrationUri = uri ?? this._lastConnectUrl;
    if (migrationUri && streamRequestId === undefined) {
      this._pendingMigrationUri = migrationUri;
    }

    this.emit('goaway', {
      newSessionUri: uri,
      timeoutMs: message.timeout,
      requestId: message.requestId,
      streamRequestId,
    });
    if (streamRequestId !== undefined) {
      return;
    }
    this.setState('closing');

    // §3.6 auto-migration: only meaningful in worker mode, since main-thread
    // callers own the transport lifecycle themselves.
    if (migrationUri && this.useWorker && this.workerConfig?.autoMigrate) {
      // Defer to the next microtask so the caller's `goaway` handler runs
      // first and can veto by clearing `_pendingMigrationUri` if needed.
      queueMicrotask(() => {
        if (this._pendingMigrationUri === migrationUri) {
          this.autoMigrateWithBackoff(migrationUri).catch((err) => {
            log.error('Auto-migrate failed after retries', err as Error);
            this.emit('error', err as Error);
          });
        }
      });
    }
  }

  /**
   * One GOAWAY per control stream and per request stream; a second closes the
   * session (draft-22 §9.2). In draft-18 a control-stream GOAWAY names one of
   * our Request IDs, so it must have our parity (even) or the session closes
   * with INVALID_REQUEST_ID (§10.4). Returns whether the GOAWAY is acceptable.
   */
  private acceptGoAway(message: GoAwayMessageDraft18, streamRequestId?: bigint): boolean {
    const isRepeat = streamRequestId === undefined
      ? this.goAwayReceived
      : this.goAwayStreams.has(streamRequestId);
    if (streamRequestId === undefined) {
      this.goAwayReceived = true;
    } else {
      this.goAwayStreams.add(streamRequestId);
    }

    const wrongParity = message.requestId !== undefined && message.requestId % 2n !== 0n;
    if (!isRepeat && !wrongParity) {
      return true;
    }

    if (isRepeat) {
      // Draft-23 §12.2: a message received more times than allowed is UNEXPECTED_MESSAGE
      this.closeForViolation('unexpected-message', 'More than one GOAWAY');
    } else {
      const reason = `GOAWAY Request ID ${message.requestId} has the wrong parity`;
      void this.close({ code: SessionErrorCodeDraft18.INVALID_REQUEST_ID, reason }).catch(() => {});
    }

    return false;
  }

  /**
   * Reconnect (auto-migrate) driven by the injected {@link ReconnectPolicy}.
   *
   * The policy owns the timing math — historically this loop hand-rolled
   * jittered exponential backoff, but Wave 2 Track E consolidated on the
   * shared `JitteredExponentialBackoff` so callers can inject deterministic
   * policies for tests and tune per-deployment retry budgets without
   * touching session code.
   *
   * `nextDelayMs()` returning `null` is the policy's "give up" signal; when
   * we see it we throw the last observed error (or a synthetic one if the
   * policy vetoed before any attempt ran) so the caller can surface it via
   * the session `error` event.
   */
  private async autoMigrateWithBackoff(uri: string): Promise<void> {
    const policy: ReconnectPolicy =
      this._reconnectPolicy ??
      new JitteredExponentialBackoff({
        baseMs: 500,
        factor: 2,
        capMs: 30_000,
        jitter: 0.25,
        maxAttempts: 8,
      });

    let attempt = 0;
    let lastError: unknown;
    // Loop attempts driven by the policy. Each iteration executes attempt N,
    // then asks the policy how long to wait before attempt N+1. A `null`
    // response ends the loop with "give up".
    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Caller cleared the pending URI (or a subsequent GOAWAY replaced it)
      // — abandon this retry loop.
      if (this._pendingMigrationUri !== uri) {
        return;
      }
      try {
        await this.migrate(uri);
        return;
      } catch (err) {
        lastError = err;
        attempt++;
        this.metrics.counter('moq.session.reconnect.attempt', 1);
        const delay = policy.nextDelayMs(attempt);
        if (delay === null) {
          // Policy exhausted its budget — stop retrying, surface the error.
          this.metrics.counter('moq.session.reconnect.give_up', 1);
          break;
        }
        log.warn('Auto-migrate attempt failed, retrying', {
          attempt,
          nextDelayMs: delay,
          error: (err as Error).message,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Auto-migrate failed');
  }

  /**
   * Handle transport close (draft-18 §15.10.1 termination code path).
   *
   * When the peer closes the WebTransport with a non-zero closeCode, we
   * surface it as a typed `session-terminated` event. Local closes and
   * migrations are silent — we don't re-emit for our own `session.close()`
   * because those already ran the teardown path.
   */
  private handleTransportClosed(info: { closeCode: number; reason: string; remote: boolean }): void {
    // Migrations run through `close() + connect()`, and we don't want the
    // local close to trigger a spurious termination event on the way down.
    if (this._migrating) {
      log.debug('Ignoring transport close during migration', info);
      return;
    }

    if (!info.remote) {
      // Local-initiated close — we already ran the teardown; nothing else to do.
      log.debug('Local transport close', info);
      return;
    }

    // §14 grease: normalize unknown Session Termination codes to
    // INTERNAL_ERROR before emitting. Preserve the raw code on the event so
    // callers with newer registry knowledge can still inspect it if needed.
    const normalizedCode = this.isDraft23
      ? normalizeSessionErrorCodeDraft23(info.closeCode)
      : this.isDraft22
      ? normalizeSessionErrorCodeDraft22(info.closeCode)
      : this.isDraft18
        ? normalizeSessionErrorCode(info.closeCode)
        : info.closeCode;
    this._lastCloseCode = normalizedCode;
    this._lastCloseReason = info.reason;
    this.metrics.counter('moq.session.close', 1, {
      remote: 'true',
      code: String(normalizedCode),
    });
    this.sessionLog.debug('Peer closed session', { ...info, normalizedCode });
    this.emit('session-terminated', {
      code: normalizedCode,
      reason: info.reason,
      remote: true,
    } as SessionTerminatedEvent);

    // If the peer aborted with an error code, elevate to the `error` state so
    // downstream consumers stop issuing new requests.
    if (info.closeCode !== 0) {
      this.handleError(new Error(`Peer closed session (code=${info.closeCode}, reason=${info.reason || '<empty>'})`));
    } else {
      this.setState('none');
    }
  }

  /**
   * Migrate the session to a new relay URI (draft-18 §3.6).
   *
   * Closes the current transport gracefully, then re-connects to
   * `newSessionUri` (or the URI cached from the most recent GOAWAY when
   * omitted), and replays CLIENT_SETUP with the same auth token. Only
   * available in worker mode — main-thread callers own their `MOQTransport`
   * lifecycle and should reconnect their own instance.
   *
   * Note: existing subscriptions and publications are dropped; the caller is
   * responsible for re-subscribing after migration. `session-migrating` fires
   * before teardown; `session-migrated` fires once SETUP completes on the
   * new URI.
   */
  async migrate(newSessionUri?: string): Promise<void> {
    if (!this.useWorker) {
      throw new Error('migrate() is only available in worker mode');
    }

    const requested = newSessionUri ?? this._pendingMigrationUri ?? this._lastConnectUrl;
    if (!requested) {
      throw new Error('migrate(): no target URI (pass newSessionUri or wait for GOAWAY with newSessionUri)');
    }
    const target = webTransportUri(requested);

    const oldSessionUri = this._lastConnectUrl;
    this.sessionLog.info('Migrating session (draft-18 §3.6)', { from: oldSessionUri, to: target });
    this.metrics.counter('moq.session.migrate.attempt', 1);

    this._migrating = true;
    try {
      this.emit('session-migrating', { newSessionUri: target, oldSessionUri } as SessionMigrationEvent);

      // Tear down publications / subscriptions / transport with NO_ERROR so
      // the peer sees a clean close on the outgoing side.
      await this.close({ code: SessionErrorCodeDraft18.NO_ERROR, reason: 'session migration' });

      // `close()` sets state to 'none'; walk through the normal connect+setup
      // path against the new URI.
      await this.connect(target);
      await this.setup();

      this._pendingMigrationUri = undefined;
      this._reconnectAttempts += 1;
      this._lastCloseReason = undefined;
      this._lastCloseCode = undefined;
      this.metrics.counter('moq.session.migrate.success', 1);
      this.emit('session-migrated', { newSessionUri: target, oldSessionUri } as SessionMigrationEvent);
      this.sessionLog.info('Migration complete', { reconnectAttempts: this._reconnectAttempts });
    } catch (err) {
      this.metrics.counter('moq.session.migrate.failure', 1);
      throw err;
    } finally {
      this._migrating = false;
    }
  }

  /**
   * URI most recently supplied by an incoming GOAWAY message. Useful for
   * callers that want to log or confirm migration targets before invoking
   * `migrate()` themselves. Cleared after a successful migration.
   */
  get pendingMigrationUri(): string | undefined {
    return this._pendingMigrationUri;
  }

  /**
   * Handle incoming PUBLISH_BLOCKED
   */
  private handleIncomingPublishBlockedDraft18(message: PublishBlockedMessageDraft18, requestId?: bigint): void {
    log.info('Received PUBLISH_BLOCKED', {
      trackNamespaceSuffix: message.trackNamespaceSuffix.join('/'),
      trackName: message.trackName,
    });
    this.emit('publish-blocked', {
      requestId,
      trackNamespaceSuffix: message.trackNamespaceSuffix,
      trackName: message.trackName,
    } as PublishBlockedEvent);
  }

  private handleIncomingPublishSkippedDraft22(message: PublishSkippedMessageDraft22, requestId?: bigint): void {
    log.info('Received PUBLISH_SKIPPED (draft-22)', {
      trackNamespaceSuffix: message.trackNamespaceSuffix.join('/'),
      trackName: message.trackName,
    });
    this.emit('publish-skipped', {
      requestId,
      trackNamespaceSuffix: message.trackNamespaceSuffix,
      trackName: message.trackName,
    });
  }

  private handleIncomingPublishStateNotifyDraft22(message: PublishStateNotifyMessageDraft22, requestId: bigint): void {
    // It reports whether the publisher has the subscription paused (§9.20.18)
    const subscription = this.subscriptionManager.findByRequestId(requestId);
    if (subscription && message.forwardState !== undefined) {
      subscription.paused = !message.forwardState;
    }

    log.info('Received PUBLISH_STATE_NOTIFY (draft-22)', {
      forwardState: message.forwardState,
      largestLocation: message.largestLocation && `${message.largestLocation.group}/${message.largestLocation.object}`,
      locationFilter: message.locationFilter?.type,
    });
    this.emit('publish-state-notify', {
      forwardState: message.forwardState,
      largestLocation: message.largestLocation,
      locationFilter: message.locationFilter,
    });
  }

  /**
   * Draft-22 §9.1.6: we advertise no MAX_FILTER_RANGES, so the peer's limit is
   * the default 0 and any Range exceeds it. §3.3.2 and §9.1.6 require
   * REQUEST_ERROR INVALID_FILTER for that; no Range Filter is ever applied.
   */
  private exceedsOwnFilterRanges(message: RangeFilteredRequest): boolean {
    const ranges = countRanges(message.rangeFilters ?? []) + countRanges(message.fill?.rangeFilters ?? []);

    return ranges > OWN_MAX_FILTER_RANGES;
  }

  /** Answer a new request carrying Range Filters with INVALID_FILTER. Returns whether it did. */
  private async rejectRangeFilters(message: RangeFilteredRequest, writable: WritableStream<Uint8Array>): Promise<boolean> {
    if (!this.exceedsOwnFilterRanges(message)) {
      return false;
    }

    log.warn('Rejecting request with Range Filters', { requestId: message.requestId.toString() });
    await this.sendRequestErrorOnStream(
      writable,
      message.requestId,
      RequestErrorCodeDraft22.INVALID_FILTER,
      'Range filters not supported (MAX_FILTER_RANGES 0)',
    );

    return true;
  }

  /**
   * Reject a new request: send REQUEST_ERROR on its bidi stream and FIN it
   */
  private async sendRequestErrorOnStream(
    writable: WritableStream<Uint8Array>,
    requestId: bigint,
    errorCode: number,
    reasonPhrase: string
  ): Promise<void> {
    const errorMsg: RequestErrorMessageDraft18 = {
      type: MessageTypeDraft18.REQUEST_ERROR,
      requestId,
      errorCode,
      reasonPhrase,
    };
    const writer = writable.getWriter();
    await writer.write(this.codec.encodeControlMessage(errorMsg));
    // §6.4.2.3: a rejection is REQUEST_ERROR followed by a FIN
    await writer.close();
    writer.releaseLock();
  }

  /**
   * Handle incoming control messages
   */
  private handleControlMessage(data: Uint8Array): void {
    this.idleTracker.markInbound();
    const remainingBytes = this.controlBuffer.length - this.controlBufferOffset;
    log.debug('Control message received', {
      newDataSize: data.length,
      existingBufferSize: remainingBytes,
    });

    try {
      // Append to buffer efficiently
      if (remainingBytes === 0) {
        // No pending data, use incoming data directly
        this.controlBuffer = new Uint8Array(data);
        this.controlBufferOffset = 0;
      } else if (this.controlBufferOffset > 0 && this.controlBufferOffset > this.controlBuffer.length / 2) {
        // Compact buffer if offset is past halfway - reduces memory usage
        const newBuffer = new Uint8Array(remainingBytes + data.length);
        newBuffer.set(this.controlBuffer.slice(this.controlBufferOffset));
        newBuffer.set(data, remainingBytes);
        this.controlBuffer = newBuffer;
        this.controlBufferOffset = 0;
      } else {
        // Append new data
        const newBuffer = new Uint8Array(this.controlBuffer.length + data.length);
        newBuffer.set(this.controlBuffer);
        newBuffer.set(data, this.controlBuffer.length);
        this.controlBuffer = newBuffer;
      }

      // Try to decode messages
      let messagesDecoded = 0;
      const bufferLength = this.controlBuffer.length;
      while (this.controlBufferOffset < bufferLength) {
        try {
          // Decode from current offset using subarray (no copy)
          const view = this.controlBuffer.subarray(this.controlBufferOffset);
          const [message, bytesRead] = this.codec.decodeControlMessage(view, 0, this.metrics);

          this.controlBufferOffset += bytesRead;
          messagesDecoded++;

          log.info('Received control message', {
            type: MessageType[message.type],
            typeNum: message.type,
            bytesRead,
            remainingBuffer: bufferLength - this.controlBufferOffset,
          });

          // Persist control message stats on globalThis for late console inspection
          const g = globalThis as any;
          if (!g.__moqtDiag) g.__moqtDiag = { controlMessages: {}, incomingPublish: [] };
          const typeName = MessageType[message.type] ?? `unknown(${message.type})`;
          g.__moqtDiag.controlMessages[typeName] = (g.__moqtDiag.controlMessages[typeName] ?? 0) + 1;

          // Handle setup callback
          if (this.onMessage) {
            this.onMessage(message as MOQTMessage);
          }

          // Route message
          this.routeMessage(message as ControlMessage);
        } catch (err) {
          const msg = (err as Error).message ?? '';
          if (/incomplete|buffer|underflow|beyond/i.test(msg)) {
            log.debug('Waiting for more data', {
              bufferSize: bufferLength - this.controlBufferOffset,
              messagesDecoded,
            });
            break;
          }
          const view = this.controlBuffer.subarray(this.controlBufferOffset);
          const hexPreview = Array.from(view.subarray(0, 20)).map(b => b.toString(16).padStart(2, '0')).join(' ');
          console.error('[MOQT-DIAG] Control message decode FAILED', { error: (err as Error).message, hex: hexPreview, bufferSize: bufferLength - this.controlBufferOffset });
          log.error('Control message decode error', {
            error: (err as Error).message,
            bufferSize: bufferLength - this.controlBufferOffset,
            bufferPreview: hexPreview,
          });
          throw err;
        }
      }

      // If all data consumed, reset buffer
      if (this.controlBufferOffset >= bufferLength) {
        this.controlBuffer = new Uint8Array(0);
        this.controlBufferOffset = 0;
      }
    } catch (err) {
      log.error('Error handling control message', err as Error);
    }
  }

  /**
   * Route decoded message to appropriate handler
   */
  private routeMessage(message: ControlMessage): void {
    switch (message.type) {
      case MessageType.PUBLISH_OK: {
        const publishOk = message as PublishOkMessage;
        log.info('Received PUBLISH_OK in handler', {
          requestId: publishOk.requestId.toString(),
          trackAlias: publishOk.trackAlias?.toString(),
          forward: publishOk.forward,
          startLocation: publishOk.startLocation
            ? { groupId: publishOk.startLocation.groupId.toString(), objectId: publishOk.startLocation.objectId.toString() }
            : undefined,
          endGroup: publishOk.endGroup?.toString(),
        });
        const locationStr = publishOk.startLocation
          ? ` loc=(${publishOk.startLocation.groupId.toString()},${publishOk.startLocation.objectId.toString()})`
          : '';
        this.emitMessageReceived(
          'PUBLISH_OK',
          0,
          `trackAlias=${publishOk.trackAlias?.toString()} forward=${publishOk.forward}${locationStr}`,
          {
            requestId: publishOk.requestId.toString(),
            trackAlias: publishOk.trackAlias?.toString(),
            forward: publishOk.forward,
            startLocation: publishOk.startLocation
              ? { groupId: publishOk.startLocation.groupId.toString(), objectId: publishOk.startLocation.objectId.toString() }
              : undefined,
          }
        );

        this.publicationManager.resolvePublishOk(publishOk.requestId, {
          forward: publishOk.forward ?? 0,
          trackAlias: publishOk.trackAlias,
        });
        break;
      }

      case MessageType.PUBLISH_ERROR: {
        const publishError = message as PublishErrorMessage;
        log.error('Received PUBLISH_ERROR', {
          requestId: publishError.requestId.toString(),
          errorCode: publishError.errorCode,
          reasonPhrase: publishError.reasonPhrase,
        });

        this.publicationManager.rejectPublishOk(
          publishError.requestId,
          new Error(`PUBLISH_ERROR: ${publishError.reasonPhrase} (code ${publishError.errorCode})`)
        );
        break;
      }

      case MessageType.SUBSCRIBE_OK: {
        const subscribeOk = message as SubscribeOkMessage;
        const trackAliasNum = typeof subscribeOk.trackAlias === 'bigint'
          ? subscribeOk.trackAlias
          : BigInt(subscribeOk.trackAlias);
        log.info('Received SUBSCRIBE_OK', {
          requestId: subscribeOk.requestId,
          trackAlias: subscribeOk.trackAlias,
          trackAliasStr: subscribeOk.trackAlias.toString(),
          trackAliasBigInt: trackAliasNum.toString(),
          trackAliasType: typeof subscribeOk.trackAlias,
          expires: subscribeOk.expires,
          groupOrder: subscribeOk.groupOrder,
          contentExists: subscribeOk.contentExists,
          largestGroupId: subscribeOk.largestGroupId,
          largestObjectId: subscribeOk.largestObjectId,
        });
        this.emitMessageReceived('SUBSCRIBE_OK', 0, `trackAlias=${trackAliasNum}${subscribeOk.largestGroupId !== undefined ? ` largestGroup=${subscribeOk.largestGroupId}` : ''}`, { requestId: subscribeOk.requestId, trackAlias: trackAliasNum.toString(), largestGroupId: subscribeOk.largestGroupId });

        // Find subscription by request ID and update track alias
        const sub = this.subscriptionManager.findByRequestId(subscribeOk.requestId);
        if (sub) {
          this.subscriptionManager.updateTrackAlias(sub.subscriptionId, BigInt(subscribeOk.trackAlias));

          // Emit subscribe-ok event for listeners (e.g., catalog subscriber)
          const contentExists = typeof subscribeOk.contentExists === 'boolean'
            ? subscribeOk.contentExists
            : subscribeOk.contentExists === 1; // ObjectExistence.EXISTS
          this.emit('subscribe-ok', {
            subscriptionId: sub.subscriptionId,
            requestId: subscribeOk.requestId,
            trackAlias: trackAliasNum,
            contentExists,
            largestGroupId: subscribeOk.largestGroupId,
            largestObjectId: subscribeOk.largestObjectId,
            trackProperties: parseTrackProperties(
              (subscribeOk as SubscribeOkMessage & { trackProperties?: Map<number, Uint8Array> }).trackProperties,
            ),
          } as SubscribeOkEvent);
        } else {
          log.warn('SUBSCRIBE_OK received but no matching subscription found', {
            requestId: subscribeOk.requestId,
          });
        }
        break;
      }

      case MessageType.SUBSCRIBE_ERROR: {
        const subscribeError = message as SubscribeErrorMessage;
        log.error('Received SUBSCRIBE_ERROR', {
          requestId: subscribeError.requestId.toString(),
          errorCode: subscribeError.errorCode,
          reasonPhrase: subscribeError.reasonPhrase,
          trackAlias: subscribeError.trackAlias.toString(),
        });
        this.emitMessageReceived('SUBSCRIBE_ERROR', 0, `code=${subscribeError.errorCode} "${subscribeError.reasonPhrase}"`, { requestId: subscribeError.requestId.toString(), errorCode: subscribeError.errorCode, reasonPhrase: subscribeError.reasonPhrase });

        // Find and clean up the failed subscription
        const sub = this.subscriptionManager.findByRequestId(subscribeError.requestId);
        if (sub) {
          log.info('Cleaning up failed subscription', { subscriptionId: sub.subscriptionId });
          this.subscriptionManager.remove(sub.subscriptionId);
        }

        // SUBSCRIBE_ERROR is per-subscription, not fatal to the session.
        // Emit a dedicated event so callers can handle the specific failure
        // without tearing down other in-flight subscriptions/publications.
        this.emit('subscribe-error', {
          requestId: subscribeError.requestId,
          subscriptionId: sub?.subscriptionId,
          errorCode: subscribeError.errorCode,
          reasonPhrase: subscribeError.reasonPhrase,
          trackAlias: subscribeError.trackAlias,
        });
        break;
      }

      case MessageType.SUBSCRIBE_UPDATE: {
        const subscribeUpdate = message as SubscribeUpdateMessage;
        log.info('Received SUBSCRIBE_UPDATE', {
          requestId: subscribeUpdate.requestId.toString(),
          subscriptionRequestId: subscribeUpdate.subscriptionRequestId.toString(),
          forward: subscribeUpdate.forward,
          startLocation: subscribeUpdate.startLocation
            ? { groupId: subscribeUpdate.startLocation.groupId.toString(), objectId: subscribeUpdate.startLocation.objectId.toString() }
            : undefined,
        });

        // §9.11 SUBSCRIBE_UPDATE is scoped to `subscriptionRequestId` — only
        // touch the publication bound to that request so a pause from one
        // subscriber doesn't stall other tracks this session publishes.
        if (subscribeUpdate.forward === 1) {
          const matched = this.publicationManager.setForwardByRequestId(
            subscribeUpdate.subscriptionRequestId,
            1,
          );
          if (!matched) {
            log.warn('SUBSCRIBE_UPDATE forward=1 for unknown requestId, falling back to resolveAllForward', {
              subscriptionRequestId: subscribeUpdate.subscriptionRequestId,
            });
            this.publicationManager.resolveAllForward();
          }
        } else if (subscribeUpdate.forward === 0) {
          const matched = this.publicationManager.setForwardByRequestId(
            subscribeUpdate.subscriptionRequestId,
            0,
          );
          if (!matched) {
            log.warn('SUBSCRIBE_UPDATE forward=0 for unknown requestId, falling back to setAllForward', {
              subscriptionRequestId: subscribeUpdate.subscriptionRequestId,
            });
            this.publicationManager.setAllForward(0);
          }
        }
        break;
      }

      // Track Status handlers (for live edge tracking)
      case MessageType.TRACK_STATUS_OK: {
        const trackStatusOk = message as TrackStatusOkMessage;
        log.info('Received TRACK_STATUS_OK', {
          requestId: trackStatusOk.requestId,
          statusCode: trackStatusOk.statusCode,
          lastGroupId: trackStatusOk.lastGroupId,
          lastObjectId: trackStatusOk.lastObjectId,
        });

        // Resolve the pending callback
        const callback = this.trackStatusCallbacks.get(trackStatusOk.requestId);
        if (callback) {
          callback.resolve(trackStatusOk);
        } else {
          log.warn('TRACK_STATUS_OK for unknown request', { requestId: trackStatusOk.requestId });
        }
        break;
      }

      case MessageType.TRACK_STATUS_ERROR: {
        const trackStatusError = message as TrackStatusErrorMessage;
        log.error('Received TRACK_STATUS_ERROR', {
          requestId: trackStatusError.requestId,
          errorCode: trackStatusError.errorCode,
          reasonPhrase: trackStatusError.reasonPhrase,
        });

        // Reject the pending callback
        const callback = this.trackStatusCallbacks.get(trackStatusError.requestId);
        if (callback) {
          callback.reject(new Error(`Track status error: ${trackStatusError.reasonPhrase} (code: ${trackStatusError.errorCode})`));
        } else {
          log.warn('TRACK_STATUS_ERROR for unknown request', { requestId: trackStatusError.requestId });
        }
        break;
      }

      // Announce flow handlers
      case MessageType.PUBLISH_NAMESPACE_OK: {
        const publishNamespaceOk = message as PublishNamespaceOkMessage;

        // Draft-16 uses requestId, draft-14 uses namespace
        let namespaceStr: string;
        let namespace: string[];

        if (this.isDraft16 && publishNamespaceOk.requestId !== undefined) {
          // Draft-16: Look up namespace by requestId
          namespace = this.announceRequestIdToNamespace.get(publishNamespaceOk.requestId) ?? [];
          namespaceStr = namespace.join('/');
          log.info('Received PUBLISH_NAMESPACE_OK (draft-16)', {
            requestId: publishNamespaceOk.requestId,
            expires: publishNamespaceOk.expires,
            namespace: namespaceStr,
          });
          // Clean up the mapping
          this.announceRequestIdToNamespace.delete(publishNamespaceOk.requestId);
        } else {
          // Draft-14: Use namespace from message
          namespace = publishNamespaceOk.namespace ?? [];
          namespaceStr = namespace.join('/');
          log.info('Received PUBLISH_NAMESPACE_OK (draft-14)', { namespace: namespaceStr });
        }

        // Mark namespace as acknowledged
        const announceInfo = this.announcedNamespaces.get(namespaceKey(namespace));
        if (announceInfo) {
          announceInfo.acknowledged = true;
          this.emit('namespace-acknowledged', { namespace });
        } else {
          log.warn('PUBLISH_NAMESPACE_OK for unknown namespace', { namespace: namespaceStr });
        }
        break;
      }

      case MessageType.PUBLISH_NAMESPACE_ERROR: {
        const publishNamespaceError = message as {
          namespace: string[];
          errorCode: number;
          reasonPhrase: string;
        };
        const namespaceStr = publishNamespaceError.namespace.join('/');
        log.error('Received PUBLISH_NAMESPACE_ERROR', {
          namespace: namespaceStr,
          errorCode: publishNamespaceError.errorCode,
          reasonPhrase: publishNamespaceError.reasonPhrase,
        });

        // Remove the failed namespace announcement
        this.announcedNamespaces.delete(namespaceKey(publishNamespaceError.namespace));
        this.emit('namespace-error', {
          kind: 'publish-namespace',
          namespace: publishNamespaceError.namespace,
          errorCode: publishNamespaceError.errorCode,
          reasonPhrase: publishNamespaceError.reasonPhrase,
        });
        break;
      }

      case MessageType.SUBSCRIBE_NAMESPACE_OK: {
        const subscribeNamespaceOk = message as SubscribeNamespaceOkMessage;
        console.warn('[MOQT-DIAG] Received SUBSCRIBE_NAMESPACE_OK', {
          requestId: subscribeNamespaceOk.requestId,
          namespacePrefix: subscribeNamespaceOk.namespacePrefix?.join('/'),
        });
        let subscriptionId: number | undefined;

        if (this.isDraft16 && subscribeNamespaceOk.requestId !== undefined) {
          // Draft-16: Use requestId to find subscription
          subscriptionId = this.namespaceSubscriptionByRequestId.get(subscribeNamespaceOk.requestId);
        } else if (subscribeNamespaceOk.namespacePrefix) {
          // Draft-14: Use namespacePrefix to find subscription
          const prefixStr = subscribeNamespaceOk.namespacePrefix.join('/');
          for (const [id, sub] of this.namespaceSubscriptions) {
            if (sub.namespacePrefix.join('/') === prefixStr) {
              subscriptionId = id;
              break;
            }
          }
        }

        if (subscriptionId !== undefined) {
          const subscription = this.namespaceSubscriptions.get(subscriptionId);
          if (subscription) {
            log.info('Received SUBSCRIBE_NAMESPACE_OK', {
              requestId: subscribeNamespaceOk.requestId,
              namespacePrefix: subscription.namespacePrefix.join('/'),
            });
          }
        } else {
          log.warn('SUBSCRIBE_NAMESPACE_OK for unknown request', {
            requestId: subscribeNamespaceOk.requestId,
            namespacePrefix: subscribeNamespaceOk.namespacePrefix?.join('/'),
          });
        }
        break;
      }

      case MessageType.SUBSCRIBE_NAMESPACE_ERROR: {
        const subscribeNamespaceError = message as SubscribeNamespaceErrorMessage;
        let subscriptionId: number | undefined;

        if (this.isDraft16 && subscribeNamespaceError.requestId !== undefined) {
          subscriptionId = this.namespaceSubscriptionByRequestId.get(subscribeNamespaceError.requestId);
        } else if (subscribeNamespaceError.namespacePrefix) {
          const prefixStr = subscribeNamespaceError.namespacePrefix.join('/');
          for (const [id, sub] of this.namespaceSubscriptions) {
            if (sub.namespacePrefix.join('/') === prefixStr) {
              subscriptionId = id;
              break;
            }
          }
        }

        log.error('Received SUBSCRIBE_NAMESPACE_ERROR', {
          requestId: subscribeNamespaceError.requestId,
          namespacePrefix: subscribeNamespaceError.namespacePrefix?.join('/'),
          errorCode: subscribeNamespaceError.errorCode,
          reasonPhrase: subscribeNamespaceError.reasonPhrase,
        });

        let failedPrefix: string[] = subscribeNamespaceError.namespacePrefix ?? [];
        if (subscriptionId !== undefined) {
          const subscription = this.namespaceSubscriptions.get(subscriptionId);
          if (subscription) failedPrefix = subscription.namespacePrefix;
          this.namespaceSubscriptions.delete(subscriptionId);
          if (subscription) {
            this.namespaceSubscriptionByRequestId.delete(subscription.requestId);
          }
        }
        this.emit('namespace-error', {
          kind: 'subscribe-namespace',
          namespace: failedPrefix,
          errorCode: subscribeNamespaceError.errorCode,
          reasonPhrase: subscribeNamespaceError.reasonPhrase,
          requestId: subscribeNamespaceError.requestId,
        });
        break;
      }

      case MessageType.SUBSCRIBE: {
        // Handle incoming SUBSCRIBE (announce flow - we are the publisher)
        const subscribeMessage = message as SubscribeMessage;
        this.handleIncomingSubscribe(subscribeMessage).catch(err => {
          log.error('Error handling incoming SUBSCRIBE', { error: (err as Error).message });
        });
        break;
      }

      case MessageType.PUBLISH: {
        // Handle incoming PUBLISH (subscribe namespace flow - we are the subscriber)
        const publishMessage = message as PublishMessage;
        console.warn('[MOQT-DIAG] Received PUBLISH on control stream', {
          requestId: publishMessage.requestId,
          trackName: publishMessage.fullTrackName?.trackName,
          namespace: publishMessage.fullTrackName?.namespace?.join('/'),
          trackAlias: publishMessage.trackAlias?.toString(),
        });
        this.handleIncomingPublish(publishMessage).catch(err => {
          console.error('[MOQT-DIAG] Error handling incoming PUBLISH', err);
          log.error('Error handling incoming PUBLISH', { error: (err as Error).message });
        });
        break;
      }

      // FETCH message handlers (DVR support)
      case MessageType.FETCH_OK: {
        const fetchOk = message as FetchOkMessage;
        log.info('Received FETCH_OK', {
          requestId: fetchOk.requestId,
          groupOrder: fetchOk.groupOrder,
          endOfTrack: fetchOk.endOfTrack,
          largestGroupId: fetchOk.largestGroupId,
          largestObjectId: fetchOk.largestObjectId,
        });
        this.emitMessageReceived('FETCH_OK', 0, `largestGroup=${fetchOk.largestGroupId}${fetchOk.endOfTrack ? ' (EOT)' : ''}`, { requestId: fetchOk.requestId, largestGroupId: fetchOk.largestGroupId });

        const fetchInfo = this.activeFetches.get(fetchOk.requestId);
        if (fetchInfo) {
          fetchInfo.completed = true;
          fetchInfo.largestGroupId = fetchOk.largestGroupId;
          fetchInfo.largestObjectId = fetchOk.largestObjectId;
          fetchInfo.endOfTrack = fetchOk.endOfTrack;

          // Emit fetch complete event
          this.emit('fetch-complete', {
            requestId: fetchOk.requestId,
            largestGroupId: fetchOk.largestGroupId,
            largestObjectId: fetchOk.largestObjectId,
            endOfTrack: fetchOk.endOfTrack,
          } as FetchCompleteEvent);
        } else {
          log.warn('FETCH_OK for unknown fetch request', { requestId: fetchOk.requestId });
        }
        break;
      }

      case MessageType.FETCH_ERROR: {
        const fetchError = message as FetchErrorMessage;
        log.error('Received FETCH_ERROR', {
          requestId: fetchError.requestId,
          errorCode: fetchError.errorCode,
          reasonPhrase: fetchError.reasonPhrase,
        });

        const fetchInfo = this.activeFetches.get(fetchError.requestId);
        if (fetchInfo) {
          // Remove from active fetches
          this.activeFetches.delete(fetchError.requestId);
          this.fetchStreamBuffers.delete(fetchError.requestId);

          // Emit fetch error event
          this.emit('fetch-error', {
            requestId: fetchError.requestId,
            errorCode: fetchError.errorCode,
            reason: fetchError.reasonPhrase,
          } as FetchErrorEvent);
        }
        break;
      }

      case MessageType.FETCH: {
        // Handle incoming FETCH (we are the VOD publisher)
        const fetchMessage = message as FetchMessage;
        this.handleIncomingFetch(fetchMessage).catch(err => {
          log.error('Error handling incoming FETCH', { error: (err as Error).message });
        });
        break;
      }

      case MessageType.FETCH_CANCEL: {
        const fetchCancel = message as FetchCancelMessage;
        log.info('Received FETCH_CANCEL', { requestId: fetchCancel.requestId });

        // Cancel any pending fetch response
        const pendingResponse = this.pendingFetchResponses.get(fetchCancel.requestId);
        if (pendingResponse) {
          this.pendingFetchResponses.delete(fetchCancel.requestId);
          log.info('Cancelled pending fetch response', { requestId: fetchCancel.requestId });
        }
        break;
      }

      default:
        log.trace('Unhandled message type', { type: MessageType[message.type] });
    }
  }

  /**
   * Update session state.
   *
   * Every transition is mirrored into the `ConnectionStateMachine` so illegal
   * transitions are caught centrally and surfaced via metrics
   * (`moq.session.illegal_state_transition`). The high-level `SessionState`
   * vocabulary (`none`/`setup`/`ready`/`closing`/`error`) is mapped onto the
   * spec-tracking `ConnectionState` values so downstream tools that read
   * either surface stay consistent.
   */
  private setState(state: SessionState): void {
    if (this._state === state) return;
    const prev = this._state;
    this._state = state;
    // Demoted from .info to .debug (OPS-hi 1): state changes fire on every
    // subscribe / publish and were dominating hot-path log volume.
    this.sessionLog.debug('Session state changed', { from: prev, to: state });
    this.emit('state-change', state);

    // Route through the ConnectionStateMachine so any illegal transition is
    // caught and counted centrally. `forceState` is used when the FSM
    // rejects the transition — the session's public state has already
    // moved on, so we don't want to leave the FSM stuck.
    this.driveStateMachine(prev, state);

    this.metrics.counter('moq.session.state_transition', 1, {
      from: prev,
      to: state,
    });

    // §13.6.1: arm the idle/keepalive timer once we've completed SETUP and
    // disarm on any leave. Configuration may have been set before setup(),
    // in which case this is the first place we can honor it.
    if (state === 'ready') {
      this.idleTracker.start();
    } else {
      this.idleTracker.stop();
    }
  }

  /**
   * Drive the ConnectionStateMachine from a coarse SessionState transition.
   * Maps the session's 5-state vocabulary onto the spec-tracking state
   * machine and counts any transition the FSM refuses.
   */
  private driveStateMachine(from: SessionState, to: SessionState): void {
    const target = sessionStateToConnectionState(to);
    if (target === undefined) return;

    // Special handling: 'setup' represents "we've sent CLIENT_SETUP", which
    // the FSM expresses as `connecting → setup_sent`. Feed both steps when
    // arriving from a state that hasn't yet crossed `connecting`.
    if (target === 'setup_sent' && this.stateMachine.state === 'disconnected') {
      if (!this.stateMachine.transition('connecting', `session:${from}->${to}`)) {
        this.metrics.counter('moq.session.illegal_state_transition', 1, {
          from: this.stateMachine.state,
          to: 'connecting',
        });
        this.stateMachine.forceState('connecting', `session:${from}->${to}`);
      }
    }

    if (this.stateMachine.state === target) return;

    if (!this.stateMachine.transition(target, `session:${from}->${to}`)) {
      this.metrics.counter('moq.session.illegal_state_transition', 1, {
        from: this.stateMachine.state,
        to: target,
      });
      // Force the state so downstream reads of `stateMachine.state` remain
      // consistent with `_state`. The metric is the durable signal for
      // "this transition wasn't valid".
      this.stateMachine.forceState(target, `illegal:${from}->${to}`);
    }
  }

  /**
   * Public diagnostics snapshot for debugging and support telemetry. Safe to
   * call in any state; returned object is a fresh copy and JSON-serializable.
   */
  getDiagnostics(): SessionDiagnostics {
    const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
    let counterTotals: Record<string, number> = {};
    if (this.metrics instanceof InMemoryMetricsSink) {
      counterTotals = this.metrics.counterTotals();
    }
    const diag: SessionDiagnostics = {
      sessionId: this.sessionId,
      state: this._state,
      connectionState: this.stateMachine.state,
      uptimeMs: Math.max(0, now - this._createdAtMs),
      reconnectAttempts: this._reconnectAttempts,
      metrics: counterTotals,
    };
    if (this._lastCloseReason !== undefined) diag.lastCloseReason = this._lastCloseReason;
    if (this._lastCloseCode !== undefined) diag.lastCloseCode = this._lastCloseCode;
    if (this._lastConnectUrl !== undefined) diag.currentUrl = this._lastConnectUrl;
    if (this._pendingMigrationUri !== undefined) diag.pendingMigrationUri = this._pendingMigrationUri;
    return diag;
  }

  /**
   * Handle errors
   */
  private handleError(err: Error): void {
    this.setState('error');
    this.emit('error', err);
  }

  /**
   * Emit a message-sent event for the message log panel
   */
  private emitMessageSent(messageType: string, bytes: number, summary: string, details?: Record<string, unknown>): void {
    this.emit('message-sent', {
      messageType,
      timestamp: Date.now(),
      bytes,
      summary,
      details,
    } as MessageLogEvent);
  }

  /**
   * Emit a message-received event for the message log panel
   */
  private emitMessageReceived(messageType: string, bytes: number, summary: string, details?: Record<string, unknown>): void {
    this.emit('message-received', {
      messageType,
      timestamp: Date.now(),
      bytes,
      summary,
      details,
    } as MessageLogEvent);
  }

  /**
   * Emit an event
   */
  private emit(event: SessionEventType, data: unknown): void {
    const handlers = this.handlers.get(event);
    if (!handlers) return;

    for (const handler of handlers) {
      try {
        handler(data);
      } catch (err) {
        log.error('Event handler error', err as Error);
      }
    }
  }
}

