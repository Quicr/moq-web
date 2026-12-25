// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview PlayoutBuffer - Core buffering for media playback
 *
 * PlayoutBuffer handles the storage and organization of frames by group/object.
 * It delegates all release timing decisions to a ReleasePolicy, enabling
 * different playback behaviors (interactive, live streaming, VOD, audio)
 * without changing the core buffering logic.
 *
 * Design: Strategy + Composition pattern
 * - PlayoutBuffer: storage, memory management, group lifecycle, ingress
 *   validation, structured events
 * - ReleasePolicy: when to release frames, skip groups, handle deadlines
 *
 * Behavior mirrors Kairos (C++) `playout_buffer.hpp`; the shared trace
 * corpus in `__traces__/` holds both implementations to one contract.
 */

import type { ReleasePolicy, ReleasePolicyStats } from './release-policy.js';
import type { PlaybackClockBinding } from './shared-playback-clock.js';
import { MonotonicTickProvider, type TickProvider } from './tick-provider.js';
import { DeliveryMonitor, type AbrFeedback, type DeliveryMonitorConfig, type DeliveryTransition } from './delivery-monitor.js';
import {
  makePlayoutEvent,
  type BufferHealth,
  type DropReason,
  type PlayoutEvent,
  type PlayoutEventSink,
} from './playout-events.js';
import {
  MAX_SUBGROUPS_PER_GROUP,
  NO_DATAGRAMS,
  SubgroupTracker,
  isValidSubgroupId,
  type GapVerdict,
  type SubgroupResetKind,
} from './subgroup-tracker.js';
import type { DependencyVerdict, LayerDependencyMode, LayerProgress } from './layer-dependency.js';

// ============================================================
// Input bounds (every ingress value comes from the network)
// ============================================================

/**
 * Largest accepted objectId (INT32_MAX − 1), so the output cursor
 * `objectId + 1` stays a valid int32 like in Kairos. Larger IDs are
 * refused at ingress.
 */
export const MAX_OBJECT_ID = 0x7fff_fffe;

/**
 * Largest accepted LOC timestamp. MOQT varints are 62-bit, but a JS
 * number is exact only up to 2^53 − 1, so anything above is stripped.
 */
export const MAX_LOC_TIMESTAMP = Number.MAX_SAFE_INTEGER;

/** Largest normalized media time in µs (~285 years) */
export const MAX_MEDIA_TIME_US = Number.MAX_SAFE_INTEGER;

/** Default LOC timescale (µs) */
export const DEFAULT_LOC_TIMESCALE = 1_000_000;

/** Oldest upstream arrival stamp honored (ms, see FrameInput.receivedAt) */
export const MAX_ARRIVAL_AGE_MS = 60_000;

/**
 * Convert a LOC timestamp in `timescale` units to microseconds
 *
 * Splits into whole seconds and a remainder so epoch-scale timestamps
 * stay exact. Fractional inputs are floored.
 *
 * @returns undefined when the timestamp is negative, non-finite, above
 *          MAX_LOC_TIMESTAMP, or the result would exceed MAX_MEDIA_TIME_US.
 *          A missing / zero / invalid timescale is treated as µs.
 */
export function normalizeToMicros(timestamp: number, timescale?: number): number | undefined {
  if (!(timestamp >= 0) || timestamp > MAX_LOC_TIMESTAMP) {
    return undefined;
  }
  const ts = Math.floor(timestamp);
  const scale =
    timescale !== undefined && Number.isInteger(timescale) && timescale > 0 && timescale <= 0xffff_ffff
      ? timescale
      : DEFAULT_LOC_TIMESCALE;
  if (scale === DEFAULT_LOC_TIMESCALE) {
    return ts;
  }
  const seconds = Math.floor(ts / scale);
  if (seconds > Math.floor(MAX_MEDIA_TIME_US / 1_000_000)) {
    return undefined;
  }
  const remainder = ts - seconds * scale; // < 2^32, so * 1e6 stays exact
  const us = seconds * 1_000_000 + Math.floor((remainder * 1_000_000) / scale);
  return us <= MAX_MEDIA_TIME_US ? us : undefined;
}

function isValidGroupId(groupId: number): boolean {
  return Number.isSafeInteger(groupId) && groupId >= 0;
}

function isValidObjectId(objectId: number): boolean {
  return Number.isInteger(objectId) && objectId >= 0 && objectId <= MAX_OBJECT_ID;
}

/**
 * Provenance of a frame: `primary` arrived from the transport as sent;
 * `repair` was reconstructed by FEC / parity / retransmission and injected
 * with `PlayoutBuffer.addRepairedFrame`.
 */
export type FrameSource = 'primary' | 'repair';

/**
 * A single frame entry in the buffer
 */
export interface FrameEntry<T> {
  /** Frame data (codec-specific payload) */
  data: T;

  /** Group ID (GOP identifier) */
  groupId: number;

  /** Object ID within the group (frame index) */
  objectId: number;

  /** Whether this is a keyframe (IDR for video) */
  isKeyframe: boolean;

  /** Time when the frame was received (tick-provider `now()`, ms) */
  receivedAt: number;

  /** Tick counter value when the frame was received */
  receivedTick: number;

  /** LOC timestamp if available and in range (timescale units) */
  locTimestamp?: number;

  /** LOC timescale (units per second) */
  locTimescale?: number;

  /**
   * Media time in µs, normalized from the LOC timestamp at ingress, so
   * policies, the playback clock and bufferHealth() share one
   * timescale-independent value. Undefined for untimed frames.
   */
  mediaTimeUs?: number;

  /** Whether frame is discardable (from LOC Video Frame Marking) */
  isDiscardable: boolean;

  /** SVC temporal layer (0 = base) */
  temporalLayerId: number;

  /**
   * SVC spatial layer (0 = base). Used by the sticky spatial catch-up drop
   * when several spatial layers share one track; when each spatial layer is
   * its own track, link the tracks with LayerProgress instead.
   */
  spatialLayerId: number;

  /** Provenance marker */
  source: FrameSource;

  /**
   * Whether this frame should be rendered after decoding.
   * When false, frame should be decoded (to update decoder state) but not displayed.
   * Used during catch-up to flush buffered frames quickly.
   */
  shouldRender: boolean;
}

/**
 * State for a single group (GOP)
 */
export interface GroupState<T> {
  /** Group ID from MOQT */
  groupId: number;

  /** Frames indexed by objectId (sparse map for out-of-order arrival) */
  frames: Map<number, FrameEntry<T>>;

  /** Time when first frame arrived (ms) */
  firstFrameReceivedAt: number;

  /** Tick when first frame arrived */
  firstFrameReceivedTick: number;

  /** Deadline (tick) by which the group must complete (policy-owned) */
  deadlineTick: number;

  /** Deadline (ms) by which the group must complete (policy-owned) */
  deadlineTime: number;

  /** LOC timestamp of the first timed frame (-1 if none yet) */
  locTimestampBase: number;

  /** LOC timescale of the first timed frame */
  locTimescale: number;

  /** Whether a keyframe has been received */
  hasKeyframe: boolean;

  /** Highest objectId received so far (-1 if none) */
  highestObjectId: number;

  /** Next objectId to output (-1 if not started) */
  outputObjectId: number;

  /** Total frames received for this group */
  frameCount: number;

  /** Whether END_OF_GROUP signal has been received */
  endOfGroupReceived: boolean;

  /** Group status for lifecycle management */
  status: GroupStatus;

  /** Rendition bitrate (bits/s) from the group's first hinted frame */
  renditionBitrate?: number;

  /** Delivery frontier per subgroup (FrameInput.subgroupId) */
  subgroups: SubgroupTracker;
}

/**
 * Group lifecycle status
 */
export type GroupStatus =
  | 'receiving' // Actively receiving frames
  | 'active'    // Currently being output
  | 'complete'  // All frames output successfully
  | 'expired'   // Deadline burned down (policy decision)
  | 'skipped';  // Skipped (policy decision / transport unavailable)

/** True for complete / expired / skipped groups */
export function isTerminalStatus(status: GroupStatus): boolean {
  return status === 'complete' || status === 'skipped' || status === 'expired';
}

/**
 * Why a policy completes a group (see `PlayoutBuffer.completeGroup`)
 */
export type CompletionReason = 'finished' | 'skipped' | 'expired';

/**
 * Input for adding a frame to the buffer
 */
export interface FrameInput<T> {
  /** Group ID from MOQT */
  groupId: number;

  /** Object ID within the group */
  objectId: number;

  /** Frame data */
  data: T;

  /** Whether this is a keyframe */
  isKeyframe: boolean;

  /** LOC timestamp in timescale units (optional) */
  locTimestamp?: number;

  /** LOC timescale (optional, default: catalog timescale or 1,000,000) */
  locTimescale?: number;

  /** Whether frame is discardable (optional) */
  isDiscardable?: boolean;

  /** SVC temporal layer (optional, default 0) */
  temporalLayerId?: number;

  /** SVC spatial layer (optional, default 0) */
  spatialLayerId?: number;

  /**
   * MoQT subgroup the object arrived on (optional)
   *
   * A subgroup maps 1:1 to a QUIC stream, and QUIC delivers a stream in
   * order. When set, the buffer tracks how far each subgroup of the group
   * has delivered, which lets policies tell a gap that can still fill (some
   * open subgroup has not yet passed it) from one that never will.
   * Single-quality and simulcast tracks have one subgroup per group; SVC
   * tracks typically carry one temporal layer per subgroup.
   *
   * Leave unset for an object that arrived as a datagram. MoQT chooses the
   * delivery mode per object, a group may mix both, and a datagram carries
   * no subgroup ID; it can be dropped silently (delivery timeout, too large
   * for the path), so a group that has seen one never proves a gap final.
   * A value that is not a non-negative safe integer is ignored (treated as
   * unset, i.e. a datagram).
   */
  subgroupId?: number;

  /** Provenance (optional, default 'primary') */
  source?: FrameSource;

  /**
   * Rendition bitrate hint in bits/s (catalog `bitrate` / `avgBitrate`).
   * Recorded per group, stamped on GroupDropped / CatchUp / delivery
   * events; a change restarts the delivery-rate measurement so ABR
   * feedback describes the rendition actually being received.
   */
  renditionBitrate?: number;

  /**
   * Arrival time (tick-provider ms), when stamped before the buffer sees
   * the frame; clamped to [now − 60 s, now], unset means "now".
   *
   * Kairos fills this from a lock-free network-thread ring (PlayoutBridge).
   * In the browser the equivalent is a Worker → main-thread (or main →
   * Worker) postMessage producer: stamp `performance.now()` when the object
   * arrives on the receiving thread's transport callback and pass it here,
   * so jitter estimation and deadlines see true arrival time rather than
   * the time the consumer got around to draining its queue. Both threads
   * must share the clock domain of the buffer's tick provider
   * (`performance.timeOrigin`-aligned values when crossing threads).
   */
  receivedAt?: number;
}

/**
 * Buffer statistics
 */
export interface PlayoutBufferStats {
  /** Total frames received */
  framesReceived: number;

  /** Total frames output */
  framesOutput: number;

  /** Frames refused at ingress (all reasons) */
  framesDropped: number;

  /** Frames refused at ingress for any reason except the byte budget */
  droppedLateFrames: number;

  /** Frames refused because of maxBufferedBytes */
  droppedByteBudget: number;

  /** Total groups seen */
  groupsReceived: number;

  /** Groups completed successfully */
  groupsCompleted: number;

  /** Groups skipped by policy / transport */
  groupsSkipped: number;

  /** Groups whose deadline expired */
  groupsExpired: number;

  /** Catch-up batches released */
  catchUpEvents: number;

  /** Frames released decode-only during catch-up */
  framesFlushed: number;

  /** Missing objects skipped (gaps, SVC drops) */
  skippedMissingFrames: number;

  /** Deadline extensions granted by the live policy */
  deadlinesExtended: number;

  /** seekTo() calls */
  seeks: number;

  /** Underrun episodes */
  underruns: number;

  /** Accepted frames that arrived through repair (FEC / retransmission) */
  framesRepaired: number;

  /** Repaired frames released to the caller */
  repairedFramesReleased: number;

  /** Current number of tracked groups */
  activeGroupCount: number;

  /** Current active group ID */
  activeGroupId: number;
}

/** Kairos v2 name for the buffer statistics */
export type PlayoutStats = PlayoutBufferStats;

/**
 * Fraction of accepted frames that arrived through repair. A rising value
 * means the path loses more than the transport tolerates without help — a
 * leading indicator for ABR.
 */
export function repairRate(stats: Pick<PlayoutBufferStats, 'framesReceived' | 'framesRepaired'>): number {
  return stats.framesReceived === 0 ? 0 : stats.framesRepaired / stats.framesReceived;
}

/**
 * Buffer configuration
 */
export interface PlayoutBufferConfig<T = unknown> {
  /** Terminal groups are pruned once more than this many are tracked (default: 8) */
  maxGroups: number;

  /** Maximum frames per group (default: 300) */
  maxFramesPerGroup: number;

  /**
   * Hard cap on tracked groups including non-terminal ones
   * (0 = auto: max(4 × maxGroups, 64)). When reached, terminal groups are
   * reclaimed first; if that frees nothing, a frame opening a new group is
   * refused (`FrameDropped / GroupLimit`) — nothing live is evicted.
   */
  maxTrackedGroups?: number;

  /**
   * Cap on buffered payload bytes (0 = unlimited). Terminal groups are
   * reclaimed first, then the incoming frame is refused
   * (`FrameDropped / ByteBudget`).
   */
  maxBufferedBytes?: number;

  /**
   * Payload size in bytes, for maxBufferedBytes and bufferHealth().
   * Default: `byteLength` of ArrayBuffer / typed arrays / DataView,
   * `length` of strings, 0 otherwise.
   */
  payloadSize?: (data: T) => number;

  /** Clock for receive times, deadlines and events (default: the policy's, else monotonic) */
  tickProvider?: TickProvider;

  /** Catalog framerate (adds one frame interval to bufferHealth's duration) */
  catalogFramerate?: number;

  /** Catalog timescale, used when a frame carries no locTimescale */
  catalogTimescale?: number;

  /**
   * MoQT subgroups per group, when the publisher's layout is known
   * (0 = unknown, the default; Kairos `TimingConfig::subgroupsPerGroup`)
   *
   * 1 for single-quality and simulcast tracks; the number of temporal layers
   * for an SVC track that sends one temporal layer per subgroup. Together
   * with FrameInput.subgroupId it lets a policy prove a gap final as soon as
   * every subgroup has delivered past it, instead of waiting out the
   * deadline. With 0, subgroups not yet seen in a group could still carry a
   * missing object, so a gap is never proven final (it is still recognized
   * as pending). At most MAX_SUBGROUPS_PER_GROUP; see
   * validatePlayoutBufferConfig. The constructor treats an invalid value as 0.
   */
  subgroupsPerGroup?: number;

  /**
   * The track may deliver objects as datagrams (default false; Kairos
   * `TimingConfig::datagramObjects`)
   *
   * MoQT picks the delivery mode per object, so a publisher can send small
   * enhancement-layer frames as datagrams and the rest on subgroup streams.
   * A datagram can be dropped without notice, so a gap in a group that may
   * carry one is never proven final. The buffer learns this from the first
   * object without a subgroup ID; set it to cover a group whose datagrams
   * are all lost.
   */
  datagramObjects?: boolean;

  /** DeliveryMonitor tuning (see `PlayoutBuffer.abrFeedback`) */
  delivery?: Partial<DeliveryMonitorConfig>;

  /** Called when the event sink throws (default: console.error). The buffer stays consistent. */
  onEventSinkError?: (error: unknown, event: Readonly<PlayoutEvent>) => void;

  /** Enable debug logging */
  debug: boolean;

  /** Optional callback for debug logs */
  debugLogCallback?: (message: string, data?: Record<string, unknown>) => void;
}

/**
 * Default buffer configuration
 */
export const DEFAULT_BUFFER_CONFIG: PlayoutBufferConfig = {
  maxGroups: 8,
  maxFramesPerGroup: 300,
  maxTrackedGroups: 0,
  maxBufferedBytes: 0,
  debug: false,
};

function defaultPayloadSize(data: unknown): number {
  if (typeof data === 'string') return data.length;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return data.byteLength;
  return 0;
}

/**
 * Why a buffer configuration is invalid, or '' when it is valid (Kairos
 * `TimingConfig::validationError` for the buffer-level fields). The
 * PlayoutBuffer constructor never throws: it sanitizes instead.
 */
export function playoutBufferConfigError(config: Partial<PlayoutBufferConfig<unknown>>): string {
  const n = config.subgroupsPerGroup;
  if (n !== undefined && !(Number.isInteger(n) && n >= 0)) return 'subgroupsPerGroup must be a non-negative integer';
  if (n !== undefined && n > MAX_SUBGROUPS_PER_GROUP) return 'subgroupsPerGroup exceeds MAX_SUBGROUPS_PER_GROUP';
  return '';
}

/** True when playoutBufferConfigError() reports nothing */
export function validatePlayoutBufferConfig(config: Partial<PlayoutBufferConfig<unknown>>): boolean {
  return playoutBufferConfigError(config) === '';
}

function positiveInt(v: number | undefined, fallback: number): number {
  return v !== undefined && v >= 1 ? Math.floor(v) : fallback;
}

function nonNegativeInt(v: number | undefined): number {
  return v !== undefined && v > 0 ? Math.floor(v) : 0;
}

/**
 * PlayoutBuffer - Core media frame buffering
 *
 * Handles storage and organization of frames. All release timing
 * decisions are delegated to the configured ReleasePolicy.
 *
 * @typeParam T - Frame data type (e.g., VideoBufferData, AudioBufferData)
 *
 * @example
 * ```typescript
 * const buffer = new PlayoutBuffer(new VodReleasePolicy());
 * buffer.setEventSink((e) => log(e.kind, e.reason, e.groupId));
 *
 * buffer.addFrame({ groupId: 10, objectId: 0, data: frameData, isKeyframe: true });
 *
 * for (const frame of buffer.getReadyFrames()) {
 *   decoder.decode(frame.data);
 * }
 * ```
 */
export class PlayoutBuffer<T> {
  private groups: Map<number, GroupState<T>> = new Map();
  /** Group IDs in ascending order (kept in sync with `groups`) */
  private sortedIds: number[] = [];
  private activeGroupId = -1;
  private policy: ReleasePolicy<T>;
  private config: PlayoutBufferConfig<T>;
  private stats: PlayoutBufferStats;
  private readonly ticks: TickProvider;
  private readonly payloadSize: (data: T) => number;
  private readonly maxTrackedGroups: number;
  private readonly maxBufferedBytes: number;
  private readonly subgroupsPerGroup: number;

  private syncCounter = 0;
  private groupFloor = 0;
  /** Never-seen groups below this id were retired and are refused */
  private retiredBelow = 0;
  private endOfTrack = false;
  private readonly delivery: DeliveryMonitor;
  private renditionBaseline: PlayoutBufferStats;
  private bufferedBytes = 0;
  private downstreamQueued = 0;
  private underrun = false;
  private inCallback = false;
  private eventSink: PlayoutEventSink | null = null;
  /** Published release progress (reference track) */
  private progress: LayerProgress | null = null;
  /** Consumed release progress (dependent track) */
  private reference: LayerProgress | null = null;
  private dependencyMode: LayerDependencyMode = 'keyframe';
  /**
   * Lowest temporal layer seen on a datagram object of this track
   * (NO_DATAGRAMS until one arrives); later groups assume datagrams.
   */
  private datagramLayer = NO_DATAGRAMS;

  constructor(
    policy: ReleasePolicy<T>,
    config: Partial<PlayoutBufferConfig<T>> = {}
  ) {
    this.policy = policy;
    const merged = { ...DEFAULT_BUFFER_CONFIG, ...config } as PlayoutBufferConfig<T>;
    merged.maxGroups = positiveInt(merged.maxGroups, DEFAULT_BUFFER_CONFIG.maxGroups);
    merged.maxFramesPerGroup = positiveInt(merged.maxFramesPerGroup, DEFAULT_BUFFER_CONFIG.maxFramesPerGroup);
    merged.maxTrackedGroups = nonNegativeInt(merged.maxTrackedGroups);
    merged.maxBufferedBytes = nonNegativeInt(merged.maxBufferedBytes);
    this.config = merged;
    this.maxTrackedGroups = merged.maxTrackedGroups > 0
      ? Math.max(merged.maxTrackedGroups, merged.maxGroups)
      : Math.max(merged.maxGroups * 4, 64);
    this.maxBufferedBytes = merged.maxBufferedBytes;
    const sg = merged.subgroupsPerGroup;
    merged.subgroupsPerGroup = sg !== undefined && Number.isInteger(sg) && sg >= 0 && sg <= MAX_SUBGROUPS_PER_GROUP
      ? sg
      : 0;
    this.subgroupsPerGroup = merged.subgroupsPerGroup;
    this.payloadSize = merged.payloadSize ?? defaultPayloadSize;
    this.ticks = merged.tickProvider ?? policy.getTickProvider?.() ?? new MonotonicTickProvider();
    this.stats = this.createInitialStats();
    this.renditionBaseline = { ...this.stats };
    this.delivery = new DeliveryMonitor(merged.delivery);

    // Initialize policy with buffer reference
    this.policy.initialize(this);
  }

  /**
   * Debug log helper
   */
  private log(msg: string, data?: Record<string, unknown>): void {
    if (!this.config.debug) return;

    const prefix = `[PlayoutBuffer:${this.policy.name}]`;
    if (this.config.debugLogCallback) {
      this.config.debugLogCallback(`${prefix} ${msg}`, data);
    } else if (data) {
      console.log(prefix, msg, data);
    } else {
      console.log(prefix, msg);
    }
  }

  // ============================================================
  // Ingress
  // ============================================================

  /**
   * Add a frame to the buffer
   *
   * @param input - Frame input with groupId, objectId, data, etc.
   * @returns true if frame was accepted, false if refused (an event with
   *          the reason is raised when a sink is installed)
   */
  addFrame(input: FrameInput<T>): boolean {
    if (this.inCallback) {
      return false;
    }
    const { groupId, objectId } = input;

    this.ticks.tick();
    this.stats.framesReceived++;
    if (++this.syncCounter >= 100) {
      this.ticks.sync();
      this.syncCounter = 0;
    }

    if (!isValidGroupId(groupId) || !isValidObjectId(objectId)) {
      return this.refuse(groupId, objectId, 'InvalidInput');
    }

    if (groupId < this.groupFloor) {
      return this.refuse(groupId, objectId, 'Seek');
    }

    const frameBytes = this.payloadSize(input.data);
    if (
      this.maxBufferedBytes > 0 &&
      this.exceedsByteBudget(this.bufferedBytes, frameBytes) &&
      !this.makeRoomFor(frameBytes)
    ) {
      return this.refuse(groupId, objectId, 'ByteBudget');
    }

    let group = this.groups.get(groupId);
    let newlyCreated = false;
    if (!group) {
      if (groupId < this.retiredBelow) {
        return this.refuse(groupId, objectId, 'LateArrival');
      }
      if (this.groups.size >= this.maxTrackedGroups && !this.pruneForNewGroup()) {
        return this.refuse(groupId, objectId, 'GroupLimit');
      }
      group = this.createGroup(groupId);
      this.stats.groupsReceived++;
      newlyCreated = true;
      this.log('NEW GROUP', { groupId, activeGroupId: this.activeGroupId, isKeyframe: input.isKeyframe });
    }

    if (isTerminalStatus(group.status)) {
      return this.refuse(groupId, objectId, 'LateArrival');
    }

    // The stream delivered this object whether or not it is kept below
    // (duplicate, behind the cursor, group full), so its subgroup frontier
    // advances. Repairs arrive outside any stream; a primary object without
    // a subgroup came as a datagram.
    if ((input.source ?? 'primary') === 'primary') {
      const layer = input.temporalLayerId ?? 0;
      if (isValidSubgroupId(input.subgroupId)) {
        group.subgroups.observe(input.subgroupId, objectId, layer);
      } else {
        group.subgroups.observeDatagram(layer);
        this.datagramLayer = Math.min(this.datagramLayer, layer);
      }
    }

    // Objects behind the group's output cursor can never be released;
    // keeping them would pin the group open (it only completes empty).
    if (group.outputObjectId >= 0 && objectId < group.outputObjectId) {
      return this.refuse(groupId, objectId, 'LateArrival');
    }

    if (group.frameCount >= this.config.maxFramesPerGroup) {
      return this.refuse(groupId, objectId, 'GroupFull');
    }

    if (group.frames.has(objectId)) {
      return this.refuse(groupId, objectId, 'Duplicate');
    }

    const timescale = input.locTimescale ?? this.config.catalogTimescale ?? DEFAULT_LOC_TIMESCALE;
    let locTimestamp = input.locTimestamp;
    let mediaTimeUs: number | undefined;
    if (locTimestamp !== undefined) {
      // Out-of-range timestamps are stripped, not trusted: the frame is
      // kept but treated as untimed everywhere downstream.
      mediaTimeUs = normalizeToMicros(locTimestamp, timescale);
      if (mediaTimeUs === undefined) {
        locTimestamp = undefined;
      }
    }

    const now = this.ticks.now();
    let receivedAt = now;
    if (input.receivedAt !== undefined && input.receivedAt === input.receivedAt) {
      // Stamped upstream: never in the future, and a stale stamp cannot
      // push deadlines arbitrarily far back.
      receivedAt = Math.min(Math.max(input.receivedAt, now - MAX_ARRIVAL_AGE_MS), now);
    }
    const source = input.source ?? 'primary';

    const frameEntry: FrameEntry<T> = {
      data: input.data,
      groupId,
      objectId,
      isKeyframe: input.isKeyframe,
      receivedAt,
      receivedTick: this.ticks.currentTick,
      locTimestamp,
      locTimescale: locTimestamp !== undefined ? input.locTimescale : undefined,
      mediaTimeUs,
      isDiscardable: input.isDiscardable ?? false,
      temporalLayerId: input.temporalLayerId ?? 0,
      spatialLayerId: input.spatialLayerId ?? 0,
      source,
      shouldRender: true,
    };

    group.frames.set(objectId, frameEntry);
    this.bufferedBytes += frameBytes;
    group.frameCount++;
    if (objectId > group.highestObjectId) {
      group.highestObjectId = objectId;
    }
    if (input.isKeyframe) {
      group.hasKeyframe = true;
    }
    if (locTimestamp !== undefined && group.locTimestampBase < 0) {
      group.locTimestampBase = locTimestamp;
      group.locTimescale = timescale;
    }
    const bitrate = input.renditionBitrate;
    if (bitrate !== undefined && group.renditionBitrate === undefined) {
      group.renditionBitrate = bitrate;
    }
    if (source === 'repair') {
      this.stats.framesRepaired++;
    } else if (mediaTimeUs !== undefined) {
      this.observeDelivery(receivedAt, mediaTimeUs, bitrate);
    }

    // Activate first group
    if (this.activeGroupId < 0) {
      this.activeGroupId = groupId;
      group.status = 'active';
    }

    if (newlyCreated) {
      this.policy.onGroupCreated?.(groupId, group);
      this.pruneOldGroups();
    }
    this.policy.onFrameAdded(frameEntry, group);

    return true;
  }

  /**
   * Inject a repaired frame (FEC / parity / retransmission)
   *
   * Stamps `source = 'repair'` and forwards to addFrame; the frame passes
   * the same ingress validation. Adaptive jitter estimators ignore repair
   * frames (their arrival time says nothing about network jitter).
   */
  addRepairedFrame(input: FrameInput<T>): boolean {
    return this.addFrame({ ...input, source: 'repair' });
  }

  /**
   * Mark a group as complete (END_OF_GROUP received)
   */
  markGroupComplete(groupId: number): void {
    if (this.inCallback) return;
    const group = this.groups.get(groupId);
    if (!group) return;

    group.endOfGroupReceived = true;
    this.log('GROUP MARKED COMPLETE', {
      groupId,
      framesRemaining: group.frames.size,
      outputObjectId: group.outputObjectId,
    });

    this.policy.onEndOfGroup(groupId, group);
  }

  /**
   * Signal that a group is unavailable at the relay / publisher
   *
   * Use when the transport confirms the group will never arrive. The
   * buffer creates a terminal (skipped) shell so the active-group cursor
   * advances past it instead of waiting for its deadline. If the group
   * already exists it is marked skipped and its frames are discarded.
   * Raises `GroupDropped / TransportUnavailable`.
   */
  skipGroup(groupId: number): void {
    if (this.inCallback || !isValidGroupId(groupId)) return;
    const existing = this.groups.get(groupId);
    if (!existing) {
      const g = this.createGroup(groupId);
      // Pretend it had a keyframe so keyframe-group lookups can route around it.
      g.hasKeyframe = true;
      g.endOfGroupReceived = true;
      g.status = 'skipped';
      this.stats.groupsReceived++;
      this.stats.groupsSkipped++;
      this.progress?.onGroupDropped(groupId);
      this.emitGroupDropped(g, 'TransportUnavailable', 0);
      this.policy.onGroupCreated?.(groupId, g);
      if (groupId === this.activeGroupId) {
        this.policy.onEndOfGroup(groupId, g);
      }
      return;
    }
    if (!isTerminalStatus(existing.status)) {
      existing.endOfGroupReceived = true;
      existing.status = 'skipped';
      this.stats.groupsSkipped++;
      this.progress?.onGroupDropped(groupId);
      const discarded = this.discardAllFrames(existing);
      this.emitGroupDropped(existing, 'TransportUnavailable', discarded);
      this.policy.onEndOfGroup(groupId, existing);
    }
  }

  /**
   * A MoQT subgroup of a group finished normally (its QUIC stream delivered FIN)
   *
   * Nothing more arrives on it, and it carried nothing above its last
   * object, so it no longer holds a gap open (see FrameInput.subgroupId).
   * Ignored for a group the buffer has not seen or has already finished.
   */
  markSubgroupComplete(groupId: number, subgroupId: number): void {
    this.closeSubgroup(groupId, subgroupId, false);
  }

  /**
   * A MoQT subgroup of a group was cut off (RESET_STREAM, or the relay
   * abandoned it)
   *
   * With `'abandoned'` (the default; MoQT DELIVERY_TIMEOUT) objects it had
   * not delivered are lost: frames predicting from them are dropped
   * (`ReferenceLost`) rather than decoded against a missing reference. With
   * `'resumable'` (the subscription continues: resumed after a pause, or a
   * relay skipping ahead) they are waited for. When the subgroup's next
   * stream starts, the objects it skipped are lost. Report every reset: a
   * new stream is recognized only after one.
   */
  markSubgroupReset(groupId: number, subgroupId: number, kind: SubgroupResetKind = 'abandoned'): void {
    this.closeSubgroup(groupId, subgroupId, true, kind);
  }

  // ============================================================
  // Playout control
  // ============================================================

  /**
   * Move the playout position to `groupId` (trick play / DVR seek / jump-to-live)
   *
   * - Every group below `groupId` is discarded (one `Seeked` event reports
   *   how many buffered frames went with them).
   * - A seek floor is installed: in-flight frames for groups below
   *   `groupId` are refused (`FrameDropped / Seek`).
   * - Groups at or above `groupId` that were prefetched are kept; the
   *   lowest non-terminal one becomes active.
   * - The policy's `onSeek` hook drops position-dependent timing state.
   *
   * A shared playback clock is *not* reset here (other tracks of the
   * render group are seeked separately); reset it once per render group.
   */
  seekTo(groupId: number): void {
    if (this.inCallback || !isValidGroupId(groupId)) return;
    let discarded = 0;
    let keep = 0;
    for (const gid of this.sortedIds) {
      const g = this.groups.get(gid)!;
      if (gid < groupId) {
        discarded += this.discardAllFrames(g);
        this.groups.delete(gid);
      } else {
        if (g.status === 'active') g.status = 'receiving';
        this.sortedIds[keep++] = gid;
      }
    }
    this.sortedIds.length = keep;
    this.groupFloor = groupId;
    this.retiredBelow = Math.min(this.retiredBelow, groupId);
    this.progress?.onSeek(groupId);
    this.delivery.restart();
    this.endOfTrack = false;
    this.activeGroupId = -1;
    for (const gid of this.sortedIds) {
      const g = this.groups.get(gid)!;
      if (!isTerminalStatus(g.status)) {
        this.activeGroupId = gid;
        g.status = 'active';
        break;
      }
    }
    this.stats.seeks++;
    this.underrun = false;
    if (this.eventSink) {
      this.deliver(makePlayoutEvent('Seeked', {
        reason: 'Seek',
        groupId,
        count: discarded,
        at: this.ticks.now(),
      }));
    }
    if (this.policy.onSeek) {
      this.policy.onSeek(groupId);
    } else {
      this.policy.reset();
    }
  }

  /**
   * Jump to the newest buffered group whose keyframe (object 0) has
   * arrived — the "go live" button.
   *
   * @returns the group sought to, or -1 if none is buffered (nothing changes)
   */
  seekToLatestKeyframe(): number {
    for (let i = this.sortedIds.length - 1; i >= 0; i--) {
      const g = this.groups.get(this.sortedIds[i])!;
      if (!isTerminalStatus(g.status) && g.frames.get(0)?.isKeyframe) {
        this.seekTo(g.groupId);
        return g.groupId;
      }
    }
    return -1;
  }

  /** Lowest group ID currently accepted (raised by seekTo) */
  getSeekFloor(): number {
    return this.groupFloor;
  }

  /**
   * Report how many frames are queued downstream of the buffer (decoder
   * input queue, render queue). The live policy counts them toward its
   * catch-up threshold: latency accumulating in the decoder is still
   * latency. Call before getReadyFrames with e.g. `VideoDecoder.decodeQueueSize`.
   */
  reportDownstreamQueue(frames: number): void {
    this.downstreamQueued = frames > 0 ? Math.floor(frames) : 0;
  }

  getDownstreamQueued(): number {
    return this.downstreamQueued;
  }

  /**
   * Bind the policy to a shared playback clock
   * @returns true if the policy supports clock synchronization
   */
  attachClock(binding: PlaybackClockBinding): boolean {
    return this.policy.attachClock?.(binding) ?? false;
  }

  // ============================================================
  // Cross-track layer dependencies (spatial SVC, one track per layer)
  // ============================================================

  /**
   * Publish this track's release progress for dependent layers
   *
   * Every released frame, missing range, finished / dropped group and seek
   * is recorded in `progress` (null stops publishing). See LayerProgress.
   */
  publishProgress(progress: LayerProgress | null): void {
    this.progress = progress;
  }

  /**
   * Make this track's frames wait for a reference layer
   *
   * The policy holds a frame while `reference` reports `wait` and abandons
   * the rest of its group (`GroupDropped / ReferenceLost`) on `lost`. null
   * removes the dependency. Pull the reference track before this one on
   * each tick.
   *
   * @returns false (and no change) if `reference` is this buffer's own
   *          published progress, which would wait on itself forever
   */
  dependOn(reference: LayerProgress | null, mode: LayerDependencyMode = 'keyframe'): boolean {
    if (reference && reference === this.progress) {
      return false;
    }
    this.reference = reference;
    this.dependencyMode = mode;
    return true;
  }

  hasLayerDependency(): boolean {
    return this.reference !== null;
  }

  layerDependencyMode(): LayerDependencyMode {
    return this.dependencyMode;
  }

  /**
   * Can a frame of `groupId` at `mediaUs` decode, given the reference
   * layer? `ready` when there is no dependency.
   */
  dependencyVerdict(groupId: number, mediaUs: number | undefined): DependencyVerdict {
    return this.reference ? this.reference.verdict(groupId, mediaUs, this.dependencyMode) : 'ready';
  }

  /**
   * Can missing object `objectId` of `group` still arrive?
   *
   * From the group's subgroup frontiers and `subgroupsPerGroup`.
   */
  gapVerdict(group: GroupState<T>, objectId: number): GapVerdict {
    return group.subgroups.verdict(objectId, this.subgroupsPerGroup);
  }

  /** Subgroups per group in effect (0 = unknown) */
  getSubgroupsPerGroup(): number {
    return this.subgroupsPerGroup;
  }

  // ============================================================
  // Events & health
  // ============================================================

  /**
   * Install (or clear, with null) the event sink
   *
   * The sink runs synchronously. Calls back into the buffer from inside
   * it are refused. If it throws, the error goes to `onEventSinkError`
   * and the buffer stays consistent.
   */
  setEventSink(sink: PlayoutEventSink | null): void {
    if (this.inCallback) return; // never replace the sink while it runs
    this.eventSink = sink;
  }

  /** True when an event sink is installed (policies test before building events) */
  hasEventSink(): boolean {
    return this.eventSink !== null;
  }

  /**
   * Snapshot of occupancy in frames, bytes and media time (ms)
   */
  bufferHealth(): BufferHealth {
    let frames = 0;
    let groups = 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (const g of this.groups.values()) {
      if (g.frames.size === 0) continue;
      frames += g.frames.size;
      groups++;
      for (const f of g.frames.values()) {
        if (f.mediaTimeUs !== undefined) {
          if (f.mediaTimeUs < lo) lo = f.mediaTimeUs;
          if (f.mediaTimeUs > hi) hi = f.mediaTimeUs;
        }
      }
    }
    const hasMediaTiming = lo <= hi;
    let bufferedDurationMs = 0;
    if (hasMediaTiming) {
      let spanUs = hi - lo;
      const fps = this.config.catalogFramerate;
      if (fps !== undefined && fps > 0) {
        spanUs += Math.trunc(1_000_000 / fps);
      }
      bufferedDurationMs = Math.trunc(spanUs / 1000);
    }
    const targetDelayMs = this.policy.targetDelayMs?.() ?? 0;
    return {
      frames,
      bytes: this.bufferedBytes,
      groups,
      bufferedDurationMs,
      targetDelayMs,
      hasMediaTiming,
      underrun: this.underrun,
      fillRatio: targetDelayMs > 0 ? bufferedDurationMs / targetDelayMs : 0,
    };
  }

  /**
   * ABR input for the rendition currently being received: delivery state
   * and ratio, buffer level, and loss counters since the rendition started
   */
  abrFeedback(): AbrFeedback {
    const h = this.bufferHealth();
    const s = this.stats;
    const b = this.renditionBaseline;
    const framesReceived = s.framesReceived - b.framesReceived;
    const framesDropped = (s.droppedLateFrames - b.droppedLateFrames) + (s.droppedByteBudget - b.droppedByteBudget);
    const framesSkipped = s.skippedMissingFrames - b.skippedMissingFrames;
    return {
      renditionBitrate: this.delivery.renditionBitrate(),
      delivery: this.delivery.state(),
      deliveryRatio: this.delivery.ratio(),
      bufferedDurationMs: h.bufferedDurationMs,
      targetDelayMs: h.targetDelayMs,
      framesReceived,
      framesDropped,
      framesSkipped,
      groupsDropped: (s.groupsSkipped - b.groupsSkipped) + (s.groupsExpired - b.groupsExpired),
      catchUps: s.catchUpEvents - b.catchUpEvents,
      underruns: s.underruns - b.underruns,
      renditionSwitches: this.delivery.renditionSwitches(),
      lossRatio: framesReceived === 0 ? 0 : (framesDropped + framesSkipped) / framesReceived,
    };
  }

  /** The delivery-rate monitor (read-only use) */
  getDeliveryMonitor(): DeliveryMonitor {
    return this.delivery;
  }

  /** Fraction of accepted frames that arrived through repair */
  repairRate(): number {
    return repairRate(this.stats);
  }

  /** Buffered payload bytes (incremental counter) */
  getBufferedBytes(): number {
    return this.bufferedBytes;
  }

  /**
   * Recompute buffered bytes from scratch and resynchronize the counter
   *
   * The counter is maintained by takeFrame / discardFrame. A custom policy
   * that deletes from `group.frames` directly leaves it high; the byte
   * budget calls this before refusing a frame.
   */
  recomputeBufferedBytes(): number {
    let total = 0;
    for (const g of this.groups.values()) {
      for (const f of g.frames.values()) {
        total += this.payloadSize(f.data);
      }
    }
    this.bufferedBytes = total;
    return total;
  }

  // ============================================================
  // Egress
  // ============================================================

  /**
   * Get frames ready for output
   *
   * Delegates to the release policy to determine which frames are ready.
   *
   * @param maxFrames - Maximum frames to return (default: 5; policies may
   *                    return more during catch-up)
   * @returns Array of frames ready for decoding
   */
  getReadyFrames(maxFrames = 5): FrameEntry<T>[] {
    if (this.inCallback) return [];
    const frames = this.policy.getReadyFrames(maxFrames > 0 ? maxFrames : 0);
    this.pollDelivery();
    this.stats.framesOutput += frames.length;
    return frames;
  }

  /**
   * Periodic tick for policy to check deadlines/timeouts
   *
   * Call this regularly (e.g., every frame or on a timer) to allow
   * policies with time-based logic to update state.
   */
  tick(): void {
    if (this.inCallback) return;
    this.policy.tick(this.ticks.now());
    this.pollDelivery();
  }

  // ============================================================
  // Accessors for ReleasePolicy to query and modify buffer state
  // ============================================================

  /** The buffer's clock (shared with the policy) */
  getTickProvider(): TickProvider {
    return this.ticks;
  }

  /** Mutable stats, for policies that maintain buffer-level counters */
  getMutableStats(): PlayoutBufferStats {
    return this.stats;
  }

  /** Get current active group ID */
  getActiveGroupId(): number {
    return this.activeGroupId;
  }

  /** Set active group ID (used by policy during group transitions) */
  setActiveGroupId(groupId: number): void {
    this.activeGroupId = groupId;
    this.stats.activeGroupId = groupId;
  }

  /** Get a specific group's state */
  getGroup(groupId: number): GroupState<T> | undefined {
    return this.groups.get(groupId);
  }

  /** Get all groups (for policy iteration; insertion order) */
  getAllGroups(): Map<number, GroupState<T>> {
    return this.groups;
  }

  /** Get number of tracked groups */
  getGroupCount(): number {
    return this.groups.size;
  }

  /** Get all group IDs currently in buffer (ascending, copy) */
  getGroupIds(): number[] {
    return this.sortedIds.slice();
  }

  /**
   * Group IDs in ascending order (live view — do not mutate, and do not
   * hold across calls that add or remove groups)
   */
  getSortedGroupIds(): readonly number[] {
    return this.sortedIds;
  }

  /**
   * Find next group after the given groupId that has a keyframe
   * Handles gaps in groupId sequence (parallel QUIC streams)
   */
  findNextKeyframeGroup(afterGroupId: number): GroupState<T> | null {
    for (const gid of this.sortedIds) {
      if (gid <= afterGroupId) continue;
      const g = this.groups.get(gid)!;
      if (g.hasKeyframe && (g.status === 'receiving' || g.status === 'active')) {
        return g;
      }
    }
    return null;
  }

  /**
   * Lowest-id non-terminal group after `afterGroupId` (ignores keyframes)
   */
  findNextGroup(afterGroupId: number): GroupState<T> | null {
    for (const gid of this.sortedIds) {
      if (gid <= afterGroupId) continue;
      const g = this.groups.get(gid)!;
      if (g.status === 'receiving' || g.status === 'active') {
        return g;
      }
    }
    return null;
  }

  /**
   * Mark a group terminal and update stats
   *
   * @param reason - 'finished' bumps groupsCompleted, 'skipped' groupsSkipped,
   *                 'expired' groupsExpired
   * @param detail - Why a skipped / expired group was abandoned. Defaults to
   *                 KeyframeResync (skipped) or DeadlinePressure (expired).
   *
   * Skipped and expired groups release their remaining frames immediately
   * and raise a `GroupDropped` event.
   */
  completeGroup(groupId: number, reason: CompletionReason, detail: DropReason = 'None'): void {
    const group = this.groups.get(groupId);
    if (!group) return;

    this.log('GROUP COMPLETED', { groupId, reason });
    if (reason === 'finished') {
      group.status = 'complete';
      this.stats.groupsCompleted++;
      this.progress?.onGroupFinished(groupId);
      return;
    }
    if (reason === 'skipped') {
      group.status = 'skipped';
      this.stats.groupsSkipped++;
      if (detail === 'None') detail = 'KeyframeResync';
    } else {
      group.status = 'expired';
      this.stats.groupsExpired++;
      if (detail === 'None') detail = 'DeadlinePressure';
    }
    this.progress?.onGroupDropped(groupId);
    const mediaTimeUs = this.eventSink ? this.firstMediaTime(group) : undefined;
    const discarded = this.discardAllFrames(group);
    this.emitGroupDropped(group, detail, discarded, mediaTimeUs);
  }

  /**
   * Lowest buffered objectId ≥ `from` in `group`, or -1
   *
   * Walks existing keys, never the ID range: a peer announcing objectId
   * 2^31 must not make a release loop spin over the gap.
   */
  nextObjectId(group: GroupState<T>, from: number): number {
    if (group.frames.has(from)) return from;
    let best = -1;
    for (const oid of group.frames.keys()) {
      if (oid >= from && (best < 0 || oid < best)) best = oid;
    }
    return best;
  }

  /**
   * Remove a frame from a group for release (policy egress primitive);
   * keeps the byte counter exact. The frame must exist.
   */
  takeFrame(group: GroupState<T>, objectId: number): FrameEntry<T> {
    const f = group.frames.get(objectId)!;
    group.frames.delete(objectId);
    this.bufferedBytes -= Math.min(this.bufferedBytes, this.payloadSize(f.data));
    if (f.source === 'repair') this.stats.repairedFramesReleased++;
    this.progress?.onReleased(group.groupId, f.isKeyframe, f.mediaTimeUs);
    return f;
  }

  /** Drop a frame from a group without releasing it */
  discardFrame(group: GroupState<T>, objectId: number): void {
    const f = group.frames.get(objectId);
    if (!f) return;
    group.frames.delete(objectId);
    this.bufferedBytes -= Math.min(this.bufferedBytes, this.payloadSize(f.data));
  }

  /**
   * Deliver an event to the installed sink (no-op without one)
   *
   * Policies call this for events only they can detect. Underrun / Resumed
   * are de-duplicated per episode; prefer signalUnderrun / signalResumed,
   * which track the episode without allocating an event.
   */
  emit(event: PlayoutEvent): void {
    if (event.kind === 'Underrun') {
      if (this.underrun) return;
      this.underrun = true;
      this.stats.underruns++;
    } else if (event.kind === 'Resumed') {
      if (!this.underrun) return;
      this.underrun = false;
    } else if (event.kind === 'EndOfTrack') {
      this.endOfTrack = true; // a finished track is not "falling behind"
    }
    if (!this.eventSink) return;
    if (event.at === 0) event.at = this.ticks.now();
    this.deliver(event);
  }

  /** Open an Underrun episode (one event per episode) */
  signalUnderrun(): void {
    if (this.underrun) return;
    this.underrun = true;
    this.stats.underruns++;
    if (this.eventSink) this.deliver(makePlayoutEvent('Underrun', { at: this.ticks.now() }));
  }

  /** Close an Underrun episode */
  signalResumed(): void {
    if (!this.underrun) return;
    this.underrun = false;
    if (this.eventSink) this.deliver(makePlayoutEvent('Resumed', { at: this.ticks.now() }));
  }

  /**
   * Report that objects [first, last] of a group will never be released
   */
  reportMissing(groupId: number, firstObjectId: number, lastObjectId: number, reason: DropReason): void {
    this.progress?.onObjectsMissing(groupId);
    if (!this.eventSink) return;
    this.deliver(makePlayoutEvent('ObjectsMissing', {
      reason,
      groupId,
      firstObjectId,
      lastObjectId,
      count: lastObjectId - firstObjectId + 1,
      at: this.ticks.now(),
    }));
  }

  /** True while an Underrun episode is open */
  inUnderrun(): boolean {
    return this.underrun;
  }

  /**
   * Prune terminal groups (lowest first) while more than `maxGroups` are tracked
   */
  pruneOldGroups(): void {
    if (this.groups.size <= this.config.maxGroups) return;
    let keep = 0;
    for (const gid of this.sortedIds) {
      const g = this.groups.get(gid)!;
      if (this.groups.size > this.config.maxGroups && isTerminalStatus(g.status)) {
        this.discardAllFrames(g);
        this.groups.delete(gid);
      } else {
        this.sortedIds[keep++] = gid;
      }
    }
    this.sortedIds.length = keep;
  }

  /**
   * Erase terminal groups from the low end (eager pruning; policy-facing)
   *
   * Removes every terminal group below the first non-terminal one and below
   * the active group, and raises a watermark so a frame for a never-seen
   * group below the removed range is refused as `LateArrival` (it could
   * only be stale). Policies with short-lived groups (one Opus frame per
   * group) call this after completing groups, keeping per-release scans
   * O(1). `seekTo` lowers the watermark again.
   *
   * @returns number of groups removed
   */
  retireTerminalPrefix(): number {
    let removed = 0;
    while (removed < this.sortedIds.length) {
      const gid = this.sortedIds[removed];
      const g = this.groups.get(gid)!;
      if (!isTerminalStatus(g.status) || (this.activeGroupId >= 0 && gid >= this.activeGroupId)) {
        break;
      }
      this.discardAllFrames(g);
      this.groups.delete(gid);
      this.retiredBelow = Math.max(this.retiredBelow, gid + 1);
      removed++;
    }
    if (removed > 0) this.sortedIds.splice(0, removed);
    return removed;
  }

  /** Never-seen groups below this id are refused (0 = none retired) */
  getRetiredBelow(): number {
    return this.retiredBelow;
  }

  /** Get buffer statistics */
  getStats(): PlayoutBufferStats {
    return {
      ...this.stats,
      activeGroupCount: this.groups.size,
      activeGroupId: this.activeGroupId,
    };
  }

  /** Get combined stats (buffer + policy) */
  getCombinedStats(): PlayoutBufferStats & ReleasePolicyStats {
    return {
      ...this.getStats(),
      ...this.policy.getStats(),
    };
  }

  /** Get the current release policy */
  getPolicy(): ReleasePolicy<T> {
    return this.policy;
  }

  /** Get policy name */
  getPolicyName(): string {
    return this.policy.name;
  }

  /** Reset the buffer */
  reset(): void {
    if (this.inCallback) return;
    this.groups.clear();
    this.sortedIds.length = 0;
    this.activeGroupId = -1;
    this.syncCounter = 0;
    this.groupFloor = 0;
    this.retiredBelow = 0;
    this.bufferedBytes = 0;
    this.downstreamQueued = 0;
    this.underrun = false;
    this.endOfTrack = false;
    this.delivery.reset();
    this.stats = this.createInitialStats();
    this.renditionBaseline = { ...this.stats };
    this.progress?.reset();
    this.datagramLayer = NO_DATAGRAMS;
    this.ticks.reset();
    this.policy.reset();
  }

  // ============================================================
  // Private helpers
  // ============================================================

  private refuse(groupId: number, objectId: number, reason: DropReason): false {
    this.stats.framesDropped++;
    if (reason === 'ByteBudget') {
      this.stats.droppedByteBudget++;
    } else {
      this.stats.droppedLateFrames++;
    }
    if (this.eventSink) {
      this.deliver(makePlayoutEvent('FrameDropped', {
        reason,
        groupId,
        firstObjectId: objectId,
        lastObjectId: objectId,
        count: 1,
        at: this.ticks.now(),
      }));
    }
    return false;
  }

  private observeDelivery(arrivalMs: number, mediaTimeUs: number, bitrate: number | undefined): void {
    const switches = this.delivery.renditionSwitches();
    const hadBitrate = this.delivery.renditionBitrate() !== undefined;
    const t = this.delivery.observe(arrivalMs, mediaTimeUs, bitrate);
    if (this.delivery.renditionSwitches() !== switches || (!hadBitrate && bitrate !== undefined)) {
      // Attribute counters to the new rendition, starting with this frame
      // (already counted in framesReceived).
      this.renditionBaseline = { ...this.stats };
      this.renditionBaseline.framesReceived--;
    }
    this.emitDelivery(t);
  }

  private pollDelivery(): void {
    if (this.endOfTrack) return;
    this.emitDelivery(this.delivery.poll(this.ticks.now()));
  }

  private emitDelivery(t: DeliveryTransition): void {
    if (t === 'none' || !this.eventSink) return;
    this.deliver(makePlayoutEvent(t === 'fell-behind' ? 'FallingBehind' : 'DeliveryRecovered', {
      renditionBitrate: this.delivery.renditionBitrate(),
      deliveryRatio: this.delivery.ratio(),
      at: this.ticks.now(),
    }));
  }

  private deliver(event: PlayoutEvent): void {
    const sink = this.eventSink;
    if (!sink) return;
    this.inCallback = true;
    try {
      sink(event);
    } catch (error) {
      if (this.config.onEventSinkError) {
        this.config.onEventSinkError(error, event);
      } else {
        console.error('[PlayoutBuffer] event sink threw', error);
      }
    } finally {
      this.inCallback = false;
    }
  }

  private emitGroupDropped(
    g: GroupState<T>,
    reason: DropReason,
    discarded: number,
    mediaTimeUs?: number,
  ): void {
    if (!this.eventSink) return;
    this.deliver(makePlayoutEvent('GroupDropped', {
      reason,
      groupId: g.groupId,
      firstObjectId: g.outputObjectId < 0 ? 0 : g.outputObjectId,
      lastObjectId: g.endOfGroupReceived && g.frameCount > 0 ? g.highestObjectId : -1,
      count: discarded,
      mediaTimeUs,
      renditionBitrate: g.renditionBitrate,
      at: this.ticks.now(),
    }));
  }

  private firstMediaTime(g: GroupState<T>): number | undefined {
    let bestOid = -1;
    let media: number | undefined;
    for (const f of g.frames.values()) {
      if (f.mediaTimeUs !== undefined && (bestOid < 0 || f.objectId < bestOid)) {
        bestOid = f.objectId;
        media = f.mediaTimeUs;
      }
    }
    return media;
  }

  private closeSubgroup(
    groupId: number,
    subgroupId: number,
    truncated: boolean,
    kind: SubgroupResetKind = 'abandoned'
  ): void {
    if (this.inCallback || !isValidSubgroupId(subgroupId)) return;
    const group = this.groups.get(groupId);
    if (!group || isTerminalStatus(group.status)) {
      return;
    }
    group.subgroups.close(subgroupId, truncated, kind);
  }

  private createGroup(groupId: number): GroupState<T> {
    const now = this.ticks.now();
    const group: GroupState<T> = {
      groupId,
      frames: new Map(),
      firstFrameReceivedAt: now,
      firstFrameReceivedTick: this.ticks.currentTick,
      deadlineTick: 0,
      deadlineTime: now,
      locTimestampBase: -1,
      locTimescale: DEFAULT_LOC_TIMESCALE,
      hasKeyframe: false,
      highestObjectId: -1,
      outputObjectId: -1,
      frameCount: 0,
      endOfGroupReceived: false,
      status: 'receiving',
      subgroups: new SubgroupTracker(),
    };
    // A track that uses datagrams may lose one of this group before any
    // arrives: keep its gaps pending from the start.
    if (this.datagramLayer !== NO_DATAGRAMS) {
      group.subgroups.observeDatagram(this.datagramLayer);
    } else if (this.config.datagramObjects) {
      group.subgroups.observeDatagram(0);
    }
    this.groups.set(groupId, group);
    this.insertSortedId(groupId);
    return group;
  }

  private insertSortedId(groupId: number): void {
    const ids = this.sortedIds;
    let hi = ids.length;
    if (hi === 0 || ids[hi - 1] < groupId) {
      ids.push(groupId);
      return;
    }
    let lo = 0;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ids[mid] < groupId) lo = mid + 1;
      else hi = mid;
    }
    ids.splice(lo, 0, groupId);
  }

  private discardAllFrames(g: GroupState<T>): number {
    const n = g.frames.size;
    for (const f of g.frames.values()) {
      this.bufferedBytes -= Math.min(this.bufferedBytes, this.payloadSize(f.data));
    }
    g.frames.clear();
    return n;
  }

  private exceedsByteBudget(current: number, frameBytes: number): boolean {
    return frameBytes > this.maxBufferedBytes || current > this.maxBufferedBytes - frameBytes;
  }

  /** Drop every terminal group */
  private dropTerminalGroups(): void {
    let keep = 0;
    for (const gid of this.sortedIds) {
      const g = this.groups.get(gid)!;
      if (isTerminalStatus(g.status)) {
        this.discardAllFrames(g);
        this.groups.delete(gid);
      } else {
        this.sortedIds[keep++] = gid;
      }
    }
    this.sortedIds.length = keep;
  }

  /** Group cap: drop every terminal group. @returns true if a slot opened. */
  private pruneForNewGroup(): boolean {
    this.dropTerminalGroups();
    return this.groups.size < this.maxTrackedGroups;
  }

  /** Byte budget: resync the counter, then drop terminal groups. */
  private makeRoomFor(frameBytes: number): boolean {
    if (!this.exceedsByteBudget(this.recomputeBufferedBytes(), frameBytes)) {
      return true;
    }
    this.dropTerminalGroups();
    return !this.exceedsByteBudget(this.bufferedBytes, frameBytes);
  }

  private createInitialStats(): PlayoutBufferStats {
    return {
      framesReceived: 0,
      framesOutput: 0,
      framesDropped: 0,
      droppedLateFrames: 0,
      droppedByteBudget: 0,
      groupsReceived: 0,
      groupsCompleted: 0,
      groupsSkipped: 0,
      groupsExpired: 0,
      catchUpEvents: 0,
      framesFlushed: 0,
      skippedMissingFrames: 0,
      deadlinesExtended: 0,
      seeks: 0,
      underruns: 0,
      framesRepaired: 0,
      repairedFramesReleased: 0,
      activeGroupCount: 0,
      activeGroupId: -1,
    };
  }
}
