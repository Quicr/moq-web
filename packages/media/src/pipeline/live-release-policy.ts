// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview LiveReleasePolicy - Deadline-based release for live content
 *
 * Port of Kairos `live_release_policy.hpp`:
 * - Jitter buffer for network variance absorption (fixed, or adaptive via
 *   JitterEstimator, capped at maxLatency)
 * - Per-group deadlines with configurable calculation modes
 * - Catch-up mode for deep buffer recovery (counts frames queued
 *   downstream, see `PlayoutBuffer.reportDownstreamQueue`), with an
 *   optional SVC temporal-layer drop
 * - Skip-to-latest for aggressive latency control
 * - Partial group decode support
 * - TimingEstimator for GOP duration estimation
 * - Structured events (missing ranges, SVC drops, abandoned groups,
 *   catch-up batches)
 * - SVC spatial-layer catch-up drop, sticky for the rest of the group
 * - Repair awareness: catch-up backs off after an FEC / retransmission
 *   repair, and the catch-up finale prefers a primary frame
 * - Playback-clock binding (master advances, slave holds / drops)
 * - Subgroup-aware gaps: with FrameInput.subgroupId, a gap every subgroup
 *   (QUIC stream) has passed is skipped at once; a gap a subgroup may still
 *   fill is waited for, and if the deadline forces skipping it, frames that
 *   may predict from it are dropped too (`ReferenceLost`) instead of
 *   reaching the decoder.
 * - Cross-track layer dependencies: a track that dependOn()s a reference
 *   layer holds frames until the reference is released and abandons the
 *   group if it never will be.
 *
 * Used when catalog.track.isLive === true or explicitly configured.
 */

import { BaseReleasePolicy, type ReleasePolicyStats } from './release-policy.js';
import type { FrameEntry, GroupState, PlayoutBuffer } from './playout-buffer.js';
import type { TickProvider } from './tick-provider.js';
import { TimingEstimator } from './timing-estimator.js';
import { JitterEstimator, type JitterEstimatorConfig } from './jitter-estimator.js';
import { PlaybackClockBinding } from './shared-playback-clock.js';
import { makePlayoutEvent, type DropReason } from './playout-events.js';

/**
 * Live policy configuration
 * Matches the original TimingConfig from GroupArbiter / Kairos
 */
export interface LiveReleasePolicyConfig {
  // Catalog-derived hints (optional)
  /** Video framerate from catalog */
  catalogFramerate?: number;
  /** Timescale from catalog (units per second) */
  catalogTimescale?: number;

  // Core timing parameters
  /** Initial estimated GOP duration in ms (default: 1000) */
  estimatedGopDuration: number;
  /** Maximum acceptable end-to-end latency in ms (default: 500) */
  maxLatency: number;
  /** Per-frame jitter buffer delay in ms (default: 50; starting value when adaptive) */
  jitterDelay: number;
  /** Deadline extension when no keyframe available in ms (default: 200) */
  deadlineExtension: number;

  // Buffer limits (informational; the buffer enforces its own config)
  /** Maximum groups to track simultaneously (default: 4) */
  maxActiveGroups: number;
  /** Maximum frames per group (default: 120) */
  maxFramesPerGroup: number;

  // Behavior flags
  /** Allow outputting partial groups (keyframe + some P-frames) (default: true) */
  allowPartialGroupDecode: boolean;
  /** Only skip to groups that have a keyframe (default: true) */
  skipOnlyToKeyframe: boolean;
  /** Skip to latest group when a newer group arrives (aggressive catch-up, default: false) */
  skipToLatestGroup: boolean;
  /** Number of frames to wait before skipping to latest group (grace period, default: 3) */
  skipGraceFrames: number;

  // Catch-up / buffer flush settings
  /** Enable catch-up mode when buffer gets too deep (default: true) */
  enableCatchUp: boolean;
  /** Ready frames (plus frames queued downstream) that trigger catch-up mode (default: 5) */
  catchUpThreshold: number;
  /** Maximum frames to flush in a single catch-up batch (default: 30) */
  maxCatchUpFrames: number;
  /**
   * SVC-aware catch-up drop: during catch-up, non-keyframes with
   * `temporalLayerId >= threshold` (and > 0) are dropped instead of decoded
   * (`ObjectsMissing / SvcLayer`). Default: Infinity (disabled).
   */
  svcCatchUpDropThreshold: number;
  /**
   * SVC spatial-layer catch-up drop: during catch-up, frames with
   * `spatialLayerId >= threshold` (and > 0) are dropped — and keep being
   * dropped for the rest of that group even after catch-up ends, because a
   * spatial layer predicts from the same layer in earlier time steps. Output
   * returns to full resolution at the next group's keyframe. The base layer
   * is never dropped. Default: Infinity (disabled).
   */
  svcSpatialCatchUpDropThreshold: number;
  /**
   * Suppress catch-up for this long (ms) after a repaired frame arrives,
   * unless the backlog reaches twice `catchUpThreshold`: a repair releases
   * a transient burst that should play out rather than be flushed.
   * Default: 0 (disabled).
   */
  repairCatchUpBackoff: number;

  // Deadline mode
  /**
   * Use latency-only deadline calculation (default: true for interactive use).
   * - true: deadline = maxLatency (skip quickly when behind, good for conferencing)
   * - false: deadline = gopDuration + maxLatency (wait for full GOP, good for streaming)
   */
  useLatencyDeadline: boolean;

  /**
   * Follow a JitterEstimator percentile target instead of the fixed
   * jitterDelay (which becomes the starting value). Never above maxLatency.
   * (default: false)
   */
  adaptiveJitter: boolean;

  /** Estimator tuning used when adaptiveJitter is true (ms) */
  jitterEstimator?: Partial<JitterEstimatorConfig>;

  /** Enable debug logging (default: false) */
  debug: boolean;
}

/**
 * Default live policy configuration
 */
export const DEFAULT_LIVE_POLICY_CONFIG: LiveReleasePolicyConfig = {
  estimatedGopDuration: 1000,
  maxLatency: 500,
  jitterDelay: 50,
  deadlineExtension: 200,
  maxActiveGroups: 4,
  maxFramesPerGroup: 120,
  allowPartialGroupDecode: true,
  skipOnlyToKeyframe: true,
  skipToLatestGroup: false,
  skipGraceFrames: 3,
  enableCatchUp: true,
  catchUpThreshold: 5,
  maxCatchUpFrames: 30,
  svcCatchUpDropThreshold: Number.POSITIVE_INFINITY,
  svcSpatialCatchUpDropThreshold: Number.POSITIVE_INFINITY,
  repairCatchUpBackoff: 0,
  useLatencyDeadline: true,
  adaptiveJitter: false,
  debug: false,
};

/**
 * Named latency profiles (identical to Kairos `LatencyProfile`)
 */
export type LatencyProfile = 'UltraLow' | 'Interactive' | 'LowLatencyLive' | 'LiveStreaming' | 'Broadcast';

/**
 * Profile defaults (ms). Fields not listed keep DEFAULT_LIVE_POLICY_CONFIG.
 */
export const LATENCY_PROFILES: Readonly<Record<LatencyProfile, Readonly<Partial<LiveReleasePolicyConfig>>>> = {
  UltraLow: {
    maxLatency: 50, jitterDelay: 10, estimatedGopDuration: 500, skipToLatestGroup: true,
    enableCatchUp: true, catchUpThreshold: 2, useLatencyDeadline: true, skipGraceFrames: 1,
  },
  Interactive: {
    maxLatency: 100, jitterDelay: 30, estimatedGopDuration: 1000, skipToLatestGroup: false,
    enableCatchUp: true, catchUpThreshold: 5, useLatencyDeadline: true, skipGraceFrames: 3,
  },
  LowLatencyLive: {
    maxLatency: 500, jitterDelay: 50, estimatedGopDuration: 1000, skipToLatestGroup: false,
    enableCatchUp: true, catchUpThreshold: 8, useLatencyDeadline: true, skipGraceFrames: 5,
  },
  LiveStreaming: {
    maxLatency: 2000, jitterDelay: 100, estimatedGopDuration: 2000, skipToLatestGroup: false,
    enableCatchUp: true, catchUpThreshold: 15, useLatencyDeadline: false, skipGraceFrames: 10,
  },
  Broadcast: {
    maxLatency: 5000, jitterDelay: 200, estimatedGopDuration: 2000, skipToLatestGroup: false,
    enableCatchUp: false, catchUpThreshold: 30, useLatencyDeadline: false, skipGraceFrames: 20,
  },
};

/**
 * Live policy config for a latency profile, with optional overrides
 */
export function liveConfigFromProfile(
  profile: LatencyProfile,
  overrides: Partial<LiveReleasePolicyConfig> = {},
): LiveReleasePolicyConfig {
  return sanitizeLiveConfig({ ...DEFAULT_LIVE_POLICY_CONFIG, ...LATENCY_PROFILES[profile], ...overrides });
}

function orDefault(v: number | undefined, ok: (x: number) => boolean, fallback: number): number {
  return v !== undefined && ok(v) ? v : fallback;
}

/**
 * Clamp a live config into range (degenerate values fall back to defaults)
 */
export function sanitizeLiveConfig(c: LiveReleasePolicyConfig): LiveReleasePolicyConfig {
  const d = DEFAULT_LIVE_POLICY_CONFIG;
  const positive = (x: number) => x > 0 && Number.isFinite(x);
  const nonNegative = (x: number) => x >= 0 && Number.isFinite(x);
  return {
    ...c,
    estimatedGopDuration: orDefault(c.estimatedGopDuration, positive, d.estimatedGopDuration),
    maxLatency: orDefault(c.maxLatency, positive, d.maxLatency),
    jitterDelay: orDefault(c.jitterDelay, nonNegative, d.jitterDelay),
    deadlineExtension: orDefault(c.deadlineExtension, nonNegative, d.deadlineExtension),
    skipGraceFrames: Math.floor(orDefault(c.skipGraceFrames, nonNegative, d.skipGraceFrames)),
    catchUpThreshold: Math.max(1, Math.floor(orDefault(c.catchUpThreshold, positive, d.catchUpThreshold))),
    maxCatchUpFrames: Math.max(1, Math.floor(orDefault(c.maxCatchUpFrames, positive, d.maxCatchUpFrames))),
    svcCatchUpDropThreshold: c.svcCatchUpDropThreshold >= 1
      ? c.svcCatchUpDropThreshold
      : d.svcCatchUpDropThreshold,
    svcSpatialCatchUpDropThreshold: c.svcSpatialCatchUpDropThreshold >= 1
      ? c.svcSpatialCatchUpDropThreshold
      : d.svcSpatialCatchUpDropThreshold,
    repairCatchUpBackoff: orDefault(c.repairCatchUpBackoff, nonNegative, d.repairCatchUpBackoff),
  };
}

/**
 * Live policy statistics
 */
export interface LivePolicyStats extends ReleasePolicyStats {
  framesReceived: number;
  framesOutput: number;
  droppedLateFrames: number;
  skippedMissingFrames: number;
  groupsReceived: number;
  groupsCompleted: number;
  groupsExpired: number;
  groupsSkipped: number;
  deadlinesExtended: number;
  catchUpEvents: number;
  framesFlushed: number;
  estimatedGopDuration: number;
  avgOutputLatency: number;
  maxOutputLatency: number;
  /** Effective per-frame jitter delay (ms, adaptive or fixed) */
  jitterDelay: number;
  adaptiveJitter: boolean;
  jitterRfc3550Ms: number;
  jitterQuantileMs: number;
  syncHolds: number;
  syncDrops: number;
  /** Frames dropped by the sticky spatial-layer rule */
  svcSpatialDrops: number;
  /** True while the active group is under the sticky spatial drop */
  svcSpatialDropActive: boolean;
  /** Fraction of accepted frames that arrived through repair */
  repairRate: number;
  /** Catch-ups suppressed by the repair backoff */
  catchUpRepairBackoffs: number;
  /** Gaps skipped at once because every subgroup passed them (Kairos `gaps_final_skipped`) */
  gapsFinalSkipped: number;
  /** Pending gaps skipped under deadline pressure (Kairos `gaps_forced_pending`) */
  gapsForcedPending: number;
  /** Frames dropped because a frame they predict from is gone (Kairos `reference_lost_drops`) */
  referenceLostDrops: number;
  /** Walks stopped to wait for the reference layer (Kairos `dependency_holds`) */
  dependencyHolds: number;
  /** Groups abandoned because the reference layer lost them (Kairos `dependency_lost_groups`) */
  dependencyLostGroups: number;
}

/**
 * LiveReleasePolicy - Full-featured deadline-based frame release
 */
export class LiveReleasePolicy<T> extends BaseReleasePolicy<T> {
  readonly name = 'live';

  private config: LiveReleasePolicyConfig;
  private readonly preferredTicks?: TickProvider;
  private ticks!: TickProvider;
  private timingEstimator: TimingEstimator;
  private jitterEstimator: JitterEstimator | null = null;
  private jitterDelay: number;
  private stats: LivePolicyStats;
  private clock = PlaybackClockBinding.none();

  // Skip-to-latest tracking
  private pendingSkipGroupId = -1;
  private pendingSkipFrameCount = 0;

  // Sticky spatial drop: the group under it (-1 = none)
  private spatialDropGroup = -1;
  private spatialDrops = 0;

  // Repair backoff
  private lastRepairAt = 0;
  private sawRepair = false;
  private repairBackoffs = 0;

  // Reference-loss layer drop: the group under it (-1 = none) and the
  // lowest temporal layer dropped
  private layerDropGroup = -1;
  private layerDropFrom = 0;
  // Keyframe-mode dependency: group already cleared by the reference (-1 = none)
  private dependencyReadyGroup = -1;
  private finalGapSkips = 0;
  private forcedGapSkips = 0;
  private referenceLostDrops = 0;
  private dependencyHolds = 0;
  private dependencyLosses = 0;

  // Reusable scratch for coalescing skipped objectIds (no per-call allocation)
  private missingFirst = -1;
  private missingLast = -1;
  private missingReason: DropReason = 'DeadlinePressure';

  /**
   * @param config - Policy configuration
   * @param tickProvider - Optional clock; a buffer built without its own
   *                       `tickProvider` adopts it
   */
  constructor(
    config: Partial<LiveReleasePolicyConfig> = {},
    tickProvider?: TickProvider
  ) {
    super();
    this.config = sanitizeLiveConfig({ ...DEFAULT_LIVE_POLICY_CONFIG, ...config });
    this.preferredTicks = tickProvider;
    this.timingEstimator = new TimingEstimator({
      initialGopDuration: this.config.estimatedGopDuration,
      catalogFramerate: this.config.catalogFramerate,
      catalogTimescale: this.config.catalogTimescale,
    });
    this.jitterDelay = this.config.jitterDelay;
    if (this.config.adaptiveJitter) {
      this.jitterEstimator = new JitterEstimator({
        ...this.config.jitterEstimator,
        initialDelay: this.config.jitterDelay,
      });
      this.jitterDelay = this.boundedJitter(this.jitterEstimator.targetDelay());
    }
    this.stats = this.createInitialStats();
    this.debug = this.config.debug;
  }

  getTickProvider(): TickProvider | undefined {
    return this.preferredTicks;
  }

  initialize(buffer: PlayoutBuffer<T>): void {
    super.initialize(buffer);
    this.ticks = buffer.getTickProvider();
  }

  onGroupCreated(groupId: number, group: GroupState<T>): void {
    this.stats.groupsReceived++;
    const gopDurationMs = this.timingEstimator.getEstimatedGopDuration();
    const deadlineMs = this.config.useLatencyDeadline
      ? this.config.maxLatency
      : gopDurationMs + this.config.maxLatency;
    group.deadlineTick = this.ticks.currentTick + this.ticks.msToTicks(deadlineMs);
    group.deadlineTime = this.ticks.now() + deadlineMs;
    this.log('NEW GROUP', { groupId, deadlineMs, activeGroupId: this.buffer.getActiveGroupId() });
  }

  onFrameAdded(frame: FrameEntry<T>, group: GroupState<T>): void {
    this.stats.framesReceived++;

    if (frame.isKeyframe) {
      this.timingEstimator.onKeyframe(group.groupId, frame.locTimestamp, frame.locTimescale ?? group.locTimescale);
    }

    if (frame.source === 'repair') {
      this.lastRepairAt = frame.receivedAt;
      this.sawRepair = true;
    }

    if (this.jitterEstimator && frame.mediaTimeUs !== undefined && frame.source === 'primary') {
      this.jitterEstimator.observe(frame.receivedAt, frame.mediaTimeUs);
      this.jitterDelay = this.boundedJitter(this.jitterEstimator.targetDelay());
    }

    // A lower-id group that just arrived takes over, so frames stay in
    // strict (groupId, objectId) decode order.
    const activeGroupId = this.buffer.getActiveGroupId();
    if (activeGroupId >= 0 && group.groupId < activeGroupId) {
      const oldActive = this.buffer.getGroup(activeGroupId);
      if (oldActive && oldActive.status === 'active') {
        oldActive.status = 'receiving';
      }
      this.buffer.setActiveGroupId(group.groupId);
      group.status = 'active';
    }

    if (this.config.skipToLatestGroup && group.groupId > this.buffer.getActiveGroupId()) {
      this.trackSkipToLatest(group);
    }
  }

  onEndOfGroup(groupId: number, group: GroupState<T>): void {
    if (groupId === this.buffer.getActiveGroupId() && group.frames.size === 0 && group.outputObjectId >= 0) {
      this.finishGroup(groupId);
      this.promoteNextGroup();
    }
  }

  getReadyFrames(maxFrames: number): FrameEntry<T>[] {
    const result: FrameEntry<T>[] = [];

    this.updateGroupStates();

    let activeGroup = this.buffer.getGroup(this.buffer.getActiveGroupId());
    if (!activeGroup || activeGroup.status !== 'active') {
      this.promoteNextGroup();
      activeGroup = this.buffer.getGroup(this.buffer.getActiveGroupId());
      if (!activeGroup || activeGroup.status !== 'active') {
        return result;
      }
    }

    const now = this.ticks.now();
    const bufferStats = this.buffer.getMutableStats();
    const readyCount = this.countReadyFrames(activeGroup, now);
    // Frames already queued downstream (decoder / renderer) are latency
    // too, so they count toward the catch-up threshold.
    const backlog = readyCount + this.buffer.getDownstreamQueued();
    let inCatchUp = this.config.enableCatchUp && readyCount > 0 && backlog >= this.config.catchUpThreshold;
    if (inCatchUp && this.inRepairBackoff(now) && backlog < 2 * this.config.catchUpThreshold) {
      // A repair just released a transient burst: let it play out.
      this.repairBackoffs++;
      inCatchUp = false;
    }
    if (inCatchUp) {
      this.stats.catchUpEvents++;
      bufferStats.catchUpEvents++;
    }
    const effectiveMax = inCatchUp ? Math.min(readyCount, this.config.maxCatchUpFrames) : maxFrames;

    const group = activeGroup;
    const groupId = group.groupId;
    this.missingFirst = -1;
    let abandoned = false;
    // Walk the frames that exist (not the objectId range).
    let expected = group.outputObjectId < 0 ? 0 : group.outputObjectId;
    while (result.length < effectiveMax) {
      const objId = this.buffer.nextObjectId(group, expected);
      if (objId < 0) break;
      if (objId > expected) {
        // The whole gap [expected, objId) is final iff its last object is:
        // subgroup frontiers only rule out lower ids.
        const gap = this.buffer.gapVerdict(group, objId - 1);
        if (gap.state === 'final' && expected === 0) {
          // The keyframe will never arrive: nothing in the group can
          // decode, so stop waiting for it now.
          this.abandonActiveGroup(group, 'ReferenceLost');
          abandoned = true;
          break;
        }
        let referenceLoss = false;
        if (gap.state === 'final') {
          this.finalGapSkips++;
          referenceLoss = gap.mayBeLost;
        } else {
          if (this.shouldWaitForMissingFrame(group, expected)) {
            break;
          }
          if (gap.state === 'pending') {
            this.forcedGapSkips++; // skipping objects still in flight
            referenceLoss = true;
          }
        }
        if (referenceLoss) {
          // A missing base-layer frame is referenced by the rest of the
          // group; a missing layer-L frame by frames at layers >= L until
          // the next frame below L (a temporal switch-up point).
          if (gap.minLayer === 0) {
            this.abandonActiveGroup(group, 'ReferenceLost');
            abandoned = true;
            break;
          }
          this.startLayerDrop(groupId, gap.minLayer);
        }
        const skipped = objId - expected;
        this.stats.skippedMissingFrames += skipped;
        bufferStats.skippedMissingFrames += skipped;
        // Reported only once a later object is actually released past it —
        // until then the gap may still fill in.
        if (this.missingFirst < 0) this.missingFirst = expected;
        this.missingLast = objId - 1;
        this.missingReason = gap.state === 'final' ? 'TransportUnavailable' : 'DeadlinePressure';
      }
      expected = objId + 1;

      const frame = group.frames.get(objId)!;

      if (this.layerDropGroup === groupId) {
        if (frame.isKeyframe || frame.temporalLayerId < this.layerDropFrom) {
          this.layerDropGroup = -1; // predicts only from intact layers
        } else {
          this.referenceLostDrops++;
          this.stats.skippedMissingFrames++;
          bufferStats.skippedMissingFrames++;
          this.flushMissing(groupId);
          this.buffer.discardFrame(group, objId);
          group.outputObjectId = objId + 1;
          this.buffer.reportMissing(groupId, objId, objId, 'ReferenceLost');
          continue;
        }
      }

      // Spatial SVC drop, sticky for the rest of the group: layer S predicts
      // from layer S in earlier time steps, so once one layer-S frame is gone
      // every later one until the next keyframe is undecodable.
      if (
        frame.spatialLayerId !== 0 &&
        frame.spatialLayerId >= this.config.svcSpatialCatchUpDropThreshold &&
        (inCatchUp || this.spatialDropGroup === groupId)
      ) {
        this.spatialDropGroup = groupId;
        this.spatialDrops++;
        this.stats.skippedMissingFrames++;
        bufferStats.skippedMissingFrames++;
        this.flushMissing(groupId);
        this.buffer.discardFrame(group, objId);
        group.outputObjectId = objId + 1;
        this.buffer.reportMissing(groupId, objId, objId, 'SvcLayer');
        continue;
      }

      // SVC-aware catch-up drop: a frame at or above the threshold layer has
      // no dependents in the kept substream. Keyframes anchor the chain.
      if (
        inCatchUp &&
        !frame.isKeyframe &&
        frame.temporalLayerId !== 0 &&
        frame.temporalLayerId >= this.config.svcCatchUpDropThreshold
      ) {
        this.stats.skippedMissingFrames++;
        bufferStats.skippedMissingFrames++;
        this.flushMissing(groupId);
        this.buffer.discardFrame(group, objId);
        group.outputObjectId = objId + 1;
        this.buffer.reportMissing(groupId, objId, objId, 'SvcLayer');
        continue;
      }

      if (!inCatchUp && frame.receivedAt + this.jitterDelay > now) {
        break;
      }

      if (this.buffer.hasLayerDependency() && this.dependencyReadyGroup !== groupId) {
        const dep = this.buffer.dependencyVerdict(groupId, frame.mediaTimeUs);
        if (dep === 'wait') {
          this.dependencyHolds++;
          break;
        }
        if (dep === 'lost') {
          this.dependencyLosses++;
          this.abandonActiveGroup(group, 'ReferenceLost');
          abandoned = true;
          break;
        }
        if (this.buffer.layerDependencyMode() === 'keyframe') {
          this.dependencyReadyGroup = groupId; // one keyframe covers the group
        }
      }

      let render = true;
      if (frame.mediaTimeUs !== undefined && this.clock.role === 'slave') {
        const decision = this.clock.check(frame.mediaTimeUs);
        if (decision === 'hold') {
          this.stats.syncHolds++;
          break;
        }
        if (decision === 'drop') {
          this.stats.syncDrops++;
          if (this.clock.dropAction === 'discard') {
            this.flushMissing(groupId);
            this.buffer.discardFrame(group, objId);
            group.outputObjectId = objId + 1;
            this.buffer.reportMissing(groupId, objId, objId, 'SyncBehind');
            continue;
          }
          render = false;
        }
      }

      this.flushMissing(groupId);
      const taken = this.buffer.takeFrame(group, objId);
      taken.shouldRender = render;
      result.push(taken);
      group.outputObjectId = objId + 1;
      this.stats.framesOutput++;
      this.updateLatencyStats(now - taken.receivedAt);
    }

    if (inCatchUp && result.length > 1) {
      this.markCatchUpBatch(result, group);
    }

    if (this.clock.role === 'master') {
      for (const f of result) {
        if (f.mediaTimeUs !== undefined) this.clock.onReleased(f.mediaTimeUs);
      }
    }

    if (!abandoned) {
      this.checkGroupCompletion(group);
    }
    return result;
  }

  tick(_nowMs: number): void {
    this.updateGroupStates();
  }

  getStats(): LivePolicyStats {
    return {
      ...this.stats,
      estimatedGopDuration: this.timingEstimator.getEstimatedGopDuration(),
      jitterDelay: this.jitterDelay,
      adaptiveJitter: this.jitterEstimator !== null,
      jitterRfc3550Ms: this.jitterEstimator?.rfc3550JitterMs() ?? 0,
      jitterQuantileMs: this.jitterEstimator?.quantileMs() ?? 0,
      svcSpatialDrops: this.spatialDrops,
      svcSpatialDropActive: this.buffer !== undefined && this.spatialDropGroup >= 0
        && this.spatialDropGroup === this.buffer.getActiveGroupId(),
      repairRate: this.buffer?.repairRate() ?? 0,
      catchUpRepairBackoffs: this.repairBackoffs,
      gapsFinalSkipped: this.finalGapSkips,
      gapsForcedPending: this.forcedGapSkips,
      referenceLostDrops: this.referenceLostDrops,
      dependencyHolds: this.dependencyHolds,
      dependencyLostGroups: this.dependencyLosses,
    };
  }

  reset(): void {
    this.stats = this.createInitialStats();
    this.timingEstimator.reset();
    if (this.jitterEstimator) {
      this.jitterEstimator.reset();
      this.jitterDelay = this.boundedJitter(this.jitterEstimator.targetDelay());
    }
    this.pendingSkipGroupId = -1;
    this.pendingSkipFrameCount = 0;
    this.spatialDropGroup = -1;
    this.spatialDrops = 0;
    this.repairBackoffs = 0;
    this.sawRepair = false;
    this.layerDropGroup = -1;
    this.dependencyReadyGroup = -1;
    this.finalGapSkips = 0;
    this.forcedGapSkips = 0;
    this.referenceLostDrops = 0;
    this.dependencyHolds = 0;
    this.dependencyLosses = 0;
  }

  /**
   * Position-dependent state only: GOP and network-jitter estimates
   * describe the stream and the path, which a seek does not change.
   */
  onSeek(_groupId: number): void {
    this.pendingSkipGroupId = -1;
    this.pendingSkipFrameCount = 0;
    this.spatialDropGroup = -1;
    this.layerDropGroup = -1;
    this.dependencyReadyGroup = -1;
  }

  attachClock(binding: PlaybackClockBinding): boolean {
    this.clock = binding;
    return true;
  }

  targetDelayMs(): number {
    return this.jitterDelay;
  }

  /** Effective per-frame jitter delay (ms, adaptive or fixed) */
  getCurrentJitterDelay(): number {
    return this.jitterDelay;
  }

  /** The adaptive jitter estimator, or null when adaptiveJitter is off */
  getJitterEstimator(): JitterEstimator | null {
    return this.jitterEstimator;
  }

  /** The GOP-duration estimator */
  getTimingEstimator(): TimingEstimator {
    return this.timingEstimator;
  }

  /** The sanitized configuration in effect */
  getConfig(): Readonly<LiveReleasePolicyConfig> {
    return this.config;
  }

  // ============================================================
  // Private implementation
  // ============================================================

  /**
   * An adaptive delay above the group deadline budget would expire every
   * group before its frames became eligible; cap it at maxLatency.
   */
  private boundedJitter(delayMs: number): number {
    return Math.min(delayMs, this.config.maxLatency);
  }

  private inRepairBackoff(now: number): boolean {
    return this.sawRepair && this.config.repairCatchUpBackoff > 0
      && now < this.lastRepairAt + this.config.repairCatchUpBackoff;
  }

  /** Report the pending missing run with the reason of its latest gap */
  private flushMissing(groupId: number): void {
    if (this.missingFirst >= 0) {
      this.buffer.reportMissing(groupId, this.missingFirst, this.missingLast, this.missingReason);
      this.missingFirst = -1;
    }
  }

  private startLayerDrop(groupId: number, fromLayer: number): void {
    if (this.layerDropGroup !== groupId || fromLayer < this.layerDropFrom) {
      this.layerDropFrom = fromLayer; // widen, never narrow, within a group
    }
    this.layerDropGroup = groupId;
  }

  /**
   * Abandon the active group because what it predicts from is gone, and
   * move to the next group that can start decoding.
   */
  private abandonActiveGroup(group: GroupState<T>, reason: DropReason): void {
    this.skipGroup(group.groupId, reason);
    if (this.layerDropGroup === group.groupId) this.layerDropGroup = -1;
    const next = this.buffer.findNextKeyframeGroup(group.groupId);
    if (next) {
      this.activate(next);
    } else {
      this.promoteNextGroup();
    }
  }

  /**
   * Every catch-up frame still reaches the decoder (the reference chain
   * stays intact); only one is rendered, newest first by preference:
   * 1. non-discardable primary — what the publisher sent and considered important;
   * 2. non-discardable repaired — reconstructed content may be lower fidelity;
   * 3. the newest frame, so the user still sees progress.
   */
  private markCatchUpBatch(result: FrameEntry<T>[], group: GroupState<T>): void {
    const groupId = group.groupId;
    let finale = -1;
    let repairedFinale = -1;
    for (let i = result.length - 1; i >= 0 && finale < 0; i--) {
      if (result[i].isDiscardable) continue;
      if (result[i].source === 'primary') finale = i;
      else if (repairedFinale < 0) repairedFinale = i;
    }
    if (finale < 0) finale = repairedFinale >= 0 ? repairedFinale : result.length - 1;
    for (let i = 0; i < result.length; i++) {
      result[i].shouldRender = i === finale;
    }
    const flushed = result.length - 1;
    this.stats.framesFlushed += flushed;
    this.buffer.getMutableStats().framesFlushed += flushed;
    if (this.buffer.hasEventSink()) {
      this.buffer.emit(makePlayoutEvent('CatchUp', {
        groupId,
        firstObjectId: result[0].objectId,
        lastObjectId: result[result.length - 1].objectId,
        count: result.length,
        renditionBitrate: group.renditionBitrate,
      }));
    }
    this.log('CATCH-UP', { groupId, frames: result.length });
  }

  private finishGroup(groupId: number): void {
    this.buffer.completeGroup(groupId, 'finished');
    this.stats.groupsCompleted++;
  }

  private skipGroup(groupId: number, detail: DropReason = 'None'): void {
    this.buffer.completeGroup(groupId, 'skipped', detail);
    this.stats.groupsSkipped++;
  }

  private updateGroupStates(): void {
    const now = this.ticks.now();

    if (this.pendingSkipGroupId >= 0 && this.config.skipToLatestGroup) {
      this.executeSkipToLatest();
    }

    for (const gid of this.buffer.getSortedGroupIds()) {
      const g = this.buffer.getGroup(gid)!;
      if (g.status !== 'receiving' && g.status !== 'active') continue;
      if (now > g.deadlineTime) {
        const activeGroupId = this.buffer.getActiveGroupId();
        if (gid === activeGroupId) {
          this.handleExpiredActiveGroup(g, now);
        } else if (gid < activeGroupId) {
          this.buffer.completeGroup(gid, 'expired', 'DeadlinePressure');
          this.stats.groupsExpired++;
        }
      }
    }
  }

  private handleExpiredActiveGroup(group: GroupState<T>, now: number): void {
    this.log('DEADLINE EXPIRED', {
      groupId: group.groupId,
      hasKeyframe: group.hasKeyframe,
      outputObjectId: group.outputObjectId,
      framesRemaining: group.frames.size,
      endOfGroupReceived: group.endOfGroupReceived,
    });

    if (group.endOfGroupReceived && group.frames.size === 0) {
      this.finishGroup(group.groupId);
      this.promoteNextGroup();
      return;
    }

    const nextGroup = this.buffer.findNextKeyframeGroup(group.groupId);
    if (nextGroup && nextGroup.frameCount >= 3 && group.frames.size === 0) {
      this.skipGroup(group.groupId);
      this.activate(nextGroup);
      return;
    }

    if (
      this.config.allowPartialGroupDecode &&
      group.hasKeyframe &&
      group.outputObjectId >= 0 &&
      group.frames.size > 0
    ) {
      this.extendDeadline(group, now);
      return;
    }

    if (this.config.skipOnlyToKeyframe && nextGroup) {
      this.skipGroup(group.groupId);
      this.activate(nextGroup);
      return;
    }

    if (group.frames.size > 0 || !group.endOfGroupReceived) {
      this.extendDeadline(group, now);
    } else {
      this.finishGroup(group.groupId);
      this.promoteNextGroup();
    }
  }

  private activate(group: GroupState<T>): void {
    this.buffer.setActiveGroupId(group.groupId);
    group.status = 'active';
  }

  private extendDeadline(group: GroupState<T>, now: number): void {
    group.deadlineTime = now + this.config.deadlineExtension;
    group.deadlineTick = this.ticks.currentTick + this.ticks.msToTicks(this.config.deadlineExtension);
    this.stats.deadlinesExtended++;
    this.buffer.getMutableStats().deadlinesExtended++;
  }

  private trackSkipToLatest(group: GroupState<T>): void {
    if (!group.hasKeyframe) {
      return;
    }
    if (this.pendingSkipGroupId < 0 || group.groupId > this.pendingSkipGroupId) {
      this.pendingSkipGroupId = group.groupId;
      this.pendingSkipFrameCount = 1;
    } else if (group.groupId === this.pendingSkipGroupId) {
      this.pendingSkipFrameCount++;
    }
    if (this.pendingSkipFrameCount >= this.config.skipGraceFrames) {
      this.executeSkipToLatest();
    }
  }

  private executeSkipToLatest(): void {
    const targetGroup = this.buffer.getGroup(this.pendingSkipGroupId);
    if (!targetGroup || !targetGroup.hasKeyframe) {
      return;
    }
    const keyframe = targetGroup.frames.get(0);
    if (!keyframe) {
      return;
    }
    if (keyframe.receivedTick + this.ticks.msToTicks(this.jitterDelay) > this.ticks.currentTick) {
      return;
    }

    this.log('SKIP TO LATEST', {
      fromGroup: this.buffer.getActiveGroupId(),
      toGroup: this.pendingSkipGroupId,
      frameCount: this.pendingSkipFrameCount,
    });

    const activeGroupId = this.buffer.getActiveGroupId();
    for (const gid of this.buffer.getSortedGroupIds()) {
      if (gid < activeGroupId) continue;
      if (gid >= this.pendingSkipGroupId) break;
      const g = this.buffer.getGroup(gid)!;
      if (g.status === 'active' || g.status === 'receiving') {
        this.skipGroup(gid, 'SkipToLatest');
      }
    }
    this.activate(targetGroup);
    this.pendingSkipGroupId = -1;
    this.pendingSkipFrameCount = 0;
  }

  private checkGroupCompletion(group: GroupState<T>): void {
    if (group.frames.size > 0 || group.outputObjectId < 0) {
      return;
    }
    const nextGroup = this.buffer.findNextKeyframeGroup(this.buffer.getActiveGroupId());
    if (group.endOfGroupReceived || nextGroup) {
      this.finishGroup(group.groupId);
      if (nextGroup) {
        this.activate(nextGroup);
      } else {
        this.promoteNextGroup();
      }
    }
  }

  private shouldWaitForMissingFrame(group: GroupState<T>, objectId: number): boolean {
    const now = this.ticks.currentTick;
    const timeUntilDeadline = group.deadlineTick > now ? group.deadlineTick - now : 0;
    const jitterTicks = this.ticks.msToTicks(this.jitterDelay);

    if (timeUntilDeadline > jitterTicks * 2) {
      return true; // plenty of time
    }
    // A keyframe (objectId 0) is always waited for; otherwise skip under pressure.
    return objectId === 0;
  }

  private countReadyFrames(group: GroupState<T>, now: number): number {
    let count = 0;
    let expected = group.outputObjectId < 0 ? 0 : group.outputObjectId;
    for (let oid = this.buffer.nextObjectId(group, expected); oid >= 0; oid = this.buffer.nextObjectId(group, expected)) {
      // Count across gaps every subgroup has passed (they never fill), but
      // never across a missing keyframe.
      if (oid !== expected && (expected === 0 || this.buffer.gapVerdict(group, oid - 1).state !== 'final')) {
        break;
      }
      if (group.frames.get(oid)!.receivedAt + this.jitterDelay > now) break;
      count++;
      expected = oid + 1;
    }
    return count;
  }

  private updateLatencyStats(latencyMs: number): void {
    if (latencyMs > this.stats.maxOutputLatency) {
      this.stats.maxOutputLatency = latencyMs;
    }
    const alpha = 0.1;
    this.stats.avgOutputLatency = (1 - alpha) * this.stats.avgOutputLatency + alpha * latencyMs;
  }

  private createInitialStats(): LivePolicyStats {
    return {
      policyName: this.name,
      framesReceived: 0,
      framesOutput: 0,
      droppedLateFrames: 0,
      skippedMissingFrames: 0,
      groupsReceived: 0,
      groupsCompleted: 0,
      groupsExpired: 0,
      groupsSkipped: 0,
      deadlinesExtended: 0,
      catchUpEvents: 0,
      framesFlushed: 0,
      estimatedGopDuration: this.config.estimatedGopDuration,
      avgOutputLatency: 0,
      maxOutputLatency: 0,
      jitterDelay: this.config.jitterDelay,
      adaptiveJitter: this.config.adaptiveJitter,
      jitterRfc3550Ms: 0,
      jitterQuantileMs: 0,
      syncHolds: 0,
      syncDrops: 0,
      svcSpatialDrops: 0,
      svcSpatialDropActive: false,
      repairRate: 0,
      catchUpRepairBackoffs: 0,
      gapsFinalSkipped: 0,
      gapsForcedPending: 0,
      referenceLostDrops: 0,
      dependencyHolds: 0,
      dependencyLostGroups: 0,
    };
  }
}
