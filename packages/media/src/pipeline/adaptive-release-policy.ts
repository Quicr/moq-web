// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview AdaptiveReleasePolicy - Self-tuning release policy
 *
 * When no catalog or explicit configuration is available, this policy
 * observes frame arrival patterns and adapts its behavior:
 *
 * - Starts conservative (buffering mode)
 * - Detects VOD vs Live based on arrival patterns
 * - Adapts jitter buffer and skip behavior accordingly
 *
 * Heuristics:
 * - High arrival rate (>> realtime) → VOD behavior
 * - Out-of-order groups → VOD (parallel fetch)
 * - Otherwise → Live (with jitter buffer; optionally adaptive)
 *
 * The embedded live / VOD branches are simplified versions of the concrete
 * policies (no catch-up, no pacing). Port of Kairos
 * `adaptive_release_policy.hpp`.
 *
 * NO GUARANTEES - this is best-effort when proper configuration is unavailable.
 */

import { BaseReleasePolicy, type ReleasePolicyStats } from './release-policy.js';
import { isTerminalStatus, type FrameEntry, type GroupState, type PlayoutBuffer } from './playout-buffer.js';
import type { DropReason } from './playout-events.js';
import type { TickProvider } from './tick-provider.js';
import { JitterEstimator, type JitterEstimatorConfig } from './jitter-estimator.js';

/**
 * Adaptive policy configuration
 */
export interface AdaptiveReleasePolicyConfig {
  /** Minimum frames to observe before choosing a mode (default: 5) */
  initialBufferFrames: number;

  /** Observation window for pattern detection (frames, default 30) */
  observationWindow: number;

  /** If frames arrive this much faster than realtime, assume VOD (default 2) */
  vodArrivalRateThreshold: number;

  /** Inter-frame interval stddev (ms) that suggests live jitter (default 50) */
  liveJitterVarianceThreshold: number;

  /** Number of out-of-order groups that forces VOD inference (default: 2) */
  vodOutOfOrderGroupsThreshold: number;

  /** Base jitter delay for live mode (ms, default 100; starting value when adaptive) */
  liveJitterDelayMs: number;

  /** Max latency for live mode before skipping gaps (ms, default 500) */
  liveMaxLatencyMs: number;

  /** Let the live branch's jitter delay follow a JitterEstimator (default false) */
  adaptiveJitter: boolean;

  /** Estimator tuning used when adaptiveJitter is true (ms) */
  jitterEstimator?: Partial<JitterEstimatorConfig>;

  /** Enable debug logging */
  debug: boolean;
}

/**
 * Default adaptive policy configuration
 */
export const DEFAULT_ADAPTIVE_POLICY_CONFIG: AdaptiveReleasePolicyConfig = {
  initialBufferFrames: 5,
  observationWindow: 30,
  vodArrivalRateThreshold: 2.0,  // 2x realtime = VOD
  liveJitterVarianceThreshold: 50,  // 50ms variance = live
  vodOutOfOrderGroupsThreshold: 2,
  liveJitterDelayMs: 100,
  liveMaxLatencyMs: 500,
  adaptiveJitter: false,
  debug: false,
};

/**
 * Detected content behavior mode
 */
export type DetectedMode = 'buffering' | 'vod' | 'live';

/**
 * Adaptive policy statistics
 */
export interface AdaptivePolicyStats extends ReleasePolicyStats {
  detectedMode: DetectedMode;
  framesObserved: number;
  framesOutput: number;
  modeChanges: number;
  estimatedFramerate: number;
  arrivalRateRatio: number;
  interFrameVariance: number;
  groupsOutOfOrder: number;
  jitterDelay: number;
}

/**
 * AdaptiveReleasePolicy - Self-tuning based on observed patterns
 *
 * @example
 * ```typescript
 * const buffer = new PlayoutBuffer(new AdaptiveReleasePolicy());
 * // Observes the first frames, then switches to vod or live behavior
 * ```
 */
export class AdaptiveReleasePolicy<T> extends BaseReleasePolicy<T> {
  readonly name = 'adaptive';

  private config: AdaptiveReleasePolicyConfig;
  private ticks!: TickProvider;
  private detectedMode: DetectedMode = 'buffering';
  private modeChangeCount = 0;
  private framesObserved = 0;
  private framesOutput = 0;

  // Observation windows (bounded by observationWindow)
  private arrivalTimes: number[] = [];
  private interFrameDeltas: number[] = [];
  private lastGroupSeen = -1;
  private groupsOutOfOrder = 0;
  private avgArrivalIntervalMs = 0;
  private arrivalVarianceMs = 0;
  private arrivalRateVsRealtime = 1;

  // Live branch
  private lastDeadlineGroupId = -1;
  private groupDeadline = 0;
  private readonly jitterEstimator: JitterEstimator | null = null;
  private jitterDelay: number;

  constructor(config: Partial<AdaptiveReleasePolicyConfig> = {}) {
    super();
    this.config = { ...DEFAULT_ADAPTIVE_POLICY_CONFIG, ...config };
    this.config.initialBufferFrames = Math.max(1, Math.floor(this.config.initialBufferFrames) || 1);
    this.config.observationWindow = Math.max(
      this.config.initialBufferFrames,
      Math.floor(this.config.observationWindow) || DEFAULT_ADAPTIVE_POLICY_CONFIG.observationWindow,
    );
    this.debug = this.config.debug;
    this.jitterDelay = Math.max(0, this.config.liveJitterDelayMs || 0);
    if (this.config.adaptiveJitter) {
      this.jitterEstimator = new JitterEstimator({
        ...this.config.jitterEstimator,
        initialDelay: this.config.liveJitterDelayMs,
      });
      this.jitterDelay = this.jitterEstimator.targetDelay();
    }
  }

  initialize(buffer: PlayoutBuffer<T>): void {
    super.initialize(buffer);
    this.ticks = buffer.getTickProvider();
  }

  onFrameAdded(frame: FrameEntry<T>, group: GroupState<T>): void {
    const now = this.ticks.now();
    this.recordArrival(now);
    if (this.jitterEstimator && frame.mediaTimeUs !== undefined && frame.source === 'primary') {
      this.jitterEstimator.observe(frame.receivedAt, frame.mediaTimeUs);
      this.jitterDelay = this.jitterEstimator.targetDelay();
    }
    this.trackGroupOrder(group.groupId);
    this.framesObserved++;

    // Switch active to a lower-id group when it arrives late (parallel
    // QUIC streams or out-of-order fetch).
    const activeGroupId = this.buffer.getActiveGroupId();
    if (activeGroupId >= 0 && group.groupId < activeGroupId) {
      const oldActive = this.buffer.getGroup(activeGroupId);
      if (oldActive && oldActive.status === 'active') {
        oldActive.status = 'receiving';
      }
      this.buffer.setActiveGroupId(group.groupId);
      group.status = 'active';
    }

    if (this.lastDeadlineGroupId !== group.groupId) {
      this.groupDeadline = now + this.config.liveMaxLatencyMs;
      this.lastDeadlineGroupId = group.groupId;
    }

    if (this.detectedMode === 'buffering' && this.framesObserved >= this.config.initialBufferFrames) {
      this.analyzeAndAdapt();
    } else if (this.detectedMode !== 'buffering' && this.framesObserved % 60 === 0) {
      // Occasional re-evaluation keeps the mode responsive if the stream
      // character changes mid-flight (e.g. live → DVR seek).
      this.analyzeAndAdapt();
    }
  }

  onEndOfGroup(groupId: number, group: GroupState<T>): void {
    if (groupId === this.buffer.getActiveGroupId() && group.frames.size === 0 && group.outputObjectId >= 0) {
      this.buffer.completeGroup(groupId, 'finished');
      this.promoteNextGroup();
    }
  }

  getReadyFrames(maxFrames: number): FrameEntry<T>[] {
    let result: FrameEntry<T>[];
    switch (this.detectedMode) {
      case 'buffering':
        if (this.framesObserved < this.config.initialBufferFrames) return [];
        this.analyzeAndAdapt();
        if (this.detectedMode === 'buffering') return [];
        return this.getReadyFrames(maxFrames);
      case 'vod':
        result = this.getVodFrames(maxFrames);
        break;
      case 'live':
        result = this.getLiveFrames(maxFrames);
        break;
    }
    this.framesOutput += result.length;
    return result;
  }

  tick(_nowMs: number): void {
    if (this.detectedMode !== 'live' || this.lastDeadlineGroupId < 0) return;
    if (this.ticks.now() <= this.groupDeadline) return;
    const g = this.buffer.getGroup(this.buffer.getActiveGroupId());
    if (g && g.frames.size === 0) {
      const next = this.buffer.findNextKeyframeGroup(g.groupId);
      if (next) {
        this.buffer.completeGroup(g.groupId, 'skipped', 'DeadlinePressure');
        this.buffer.setActiveGroupId(next.groupId);
        next.status = 'active';
      }
    }
  }

  getStats(): AdaptivePolicyStats {
    return {
      policyName: this.name,
      detectedMode: this.detectedMode,
      framesObserved: this.framesObserved,
      framesOutput: this.framesOutput,
      modeChanges: this.modeChangeCount,
      estimatedFramerate: this.avgArrivalIntervalMs > 0 ? 1000 / this.avgArrivalIntervalMs : 0,
      arrivalRateRatio: this.arrivalRateVsRealtime,
      interFrameVariance: this.arrivalVarianceMs,
      groupsOutOfOrder: this.groupsOutOfOrder,
      jitterDelay: this.jitterDelay,
    };
  }

  reset(): void {
    this.detectedMode = 'buffering';
    this.modeChangeCount = 0;
    this.framesObserved = 0;
    this.framesOutput = 0;
    this.arrivalTimes = [];
    this.interFrameDeltas = [];
    this.lastGroupSeen = -1;
    this.groupsOutOfOrder = 0;
    this.lastDeadlineGroupId = -1;
    this.avgArrivalIntervalMs = 0;
    this.arrivalVarianceMs = 0;
    this.arrivalRateVsRealtime = 1;
    if (this.jitterEstimator) {
      this.jitterEstimator.reset();
      this.jitterDelay = this.jitterEstimator.targetDelay();
    }
  }

  /**
   * Keep the detected mode and arrival statistics (the stream type does not
   * change on seek); restart the per-group deadline.
   */
  onSeek(_groupId: number): void {
    this.lastDeadlineGroupId = -1;
    this.lastGroupSeen = -1;
  }

  targetDelayMs(): number {
    return this.detectedMode === 'live' ? this.jitterDelay : 0;
  }

  /** Get the currently detected mode */
  getDetectedMode(): DetectedMode {
    return this.detectedMode;
  }

  // ============================================================
  // Observation
  // ============================================================

  private recordArrival(now: number): void {
    const window = this.config.observationWindow;
    if (this.arrivalTimes.length > 0) {
      this.interFrameDeltas.push(now - this.arrivalTimes[this.arrivalTimes.length - 1]);
      if (this.interFrameDeltas.length > window) this.interFrameDeltas.shift();
    }
    this.arrivalTimes.push(now);
    if (this.arrivalTimes.length > window) this.arrivalTimes.shift();
  }

  private trackGroupOrder(groupId: number): void {
    if (this.lastGroupSeen >= 0 && groupId < this.lastGroupSeen) {
      this.groupsOutOfOrder++;
    }
    if (groupId > this.lastGroupSeen) {
      this.lastGroupSeen = groupId;
    }
  }

  private analyzeAndAdapt(): void {
    const deltas = this.interFrameDeltas;
    if (deltas.length < 2) {
      return;
    }
    let sum = 0;
    for (const d of deltas) sum += d;
    const avg = sum / deltas.length;
    this.avgArrivalIntervalMs = avg;
    let varianceSum = 0;
    for (const d of deltas) varianceSum += (d - avg) * (d - avg);
    this.arrivalVarianceMs = Math.sqrt(varianceSum / deltas.length);

    // How long we observed vs how long realtime playback of these frames
    // would take at the stream's own average interval.
    const n = this.arrivalTimes.length;
    const arrivalSpanMs = this.arrivalTimes[n - 1] - this.arrivalTimes[0];
    const realtimeSpanMs = avg * (n - 1);
    this.arrivalRateVsRealtime = arrivalSpanMs > 0 ? realtimeSpanMs / arrivalSpanMs : 1;

    const previous = this.detectedMode;
    if (this.arrivalRateVsRealtime > this.config.vodArrivalRateThreshold) {
      this.detectedMode = 'vod';
    } else if (this.groupsOutOfOrder >= this.config.vodOutOfOrderGroupsThreshold) {
      this.detectedMode = 'vod';
    } else {
      // High variance → live with jitter; otherwise live is the safe default.
      this.detectedMode = 'live';
    }

    if (previous !== this.detectedMode) {
      this.modeChangeCount++;
      this.lastDeadlineGroupId = -1;
      this.log('MODE CHANGED', {
        from: previous,
        to: this.detectedMode,
        arrivalRate: this.arrivalRateVsRealtime.toFixed(2),
        variance: this.arrivalVarianceMs.toFixed(1),
        outOfOrder: this.groupsOutOfOrder,
      });
    }
  }

  // ============================================================
  // Mode-specific frame retrieval
  // ============================================================

  private activeGroupOrPromote(): GroupState<T> | undefined {
    let g = this.buffer.getGroup(this.buffer.getActiveGroupId());
    if (!g || g.status !== 'active') {
      this.promoteNextGroup();
      g = this.buffer.getGroup(this.buffer.getActiveGroupId());
      if (!g || g.status !== 'active') return undefined;
    }
    return g;
  }

  /** VOD: sequential output, no jitter delay, wait for gaps (unless final) */
  private getVodFrames(maxFrames: number): FrameEntry<T>[] {
    const result: FrameEntry<T>[] = [];
    const g = this.activeGroupOrPromote();
    if (!g) return result;
    let startObj = g.outputObjectId < 0 ? 0 : g.outputObjectId;
    while (result.length < maxFrames) {
      const oid = this.buffer.nextObjectId(g, startObj);
      if (oid < 0) break;
      if (oid !== startObj) {
        // Wait for the gap unless every subgroup has passed it.
        if (!this.skippableGap(g, startObj, oid)) {
          break;
        }
        this.buffer.reportMissing(g.groupId, startObj, oid - 1, 'TransportUnavailable');
        startObj = oid;
        // Past the gap for good, even if the frame after it is held.
        g.outputObjectId = startObj;
      }
      if (!this.dependencyAllows(g, g.frames.get(oid)!)) break;
      result.push(this.buffer.takeFrame(g, oid));
      g.outputObjectId = startObj + 1;
      ++startObj;
    }
    this.checkGroupCompletion(g);
    return result;
  }

  /** Live: jitter delay; under deadline pressure, skip missing non-keyframes */
  private getLiveFrames(maxFrames: number): FrameEntry<T>[] {
    const result: FrameEntry<T>[] = [];
    const g = this.activeGroupOrPromote();
    if (!g) return result;

    const now = this.ticks.now();
    const underPressure = now > this.groupDeadline - this.jitterDelay;
    let missFirst = -1;
    let missLast = -1;
    let missReason: DropReason = 'DeadlinePressure';
    let expected = g.outputObjectId < 0 ? 0 : g.outputObjectId;
    while (result.length < maxFrames) {
      const oid = this.buffer.nextObjectId(g, expected);
      if (oid < 0) break;
      if (oid > expected) {
        const final = this.skippableGap(g, expected, oid);
        if (!final && (!underPressure || expected === 0)) break;
        // Skip the whole missing span at once under pressure, or at once
        // when no subgroup can still deliver it
        if (missFirst < 0) missFirst = expected;
        missLast = oid - 1;
        missReason = final ? 'TransportUnavailable' : 'DeadlinePressure';
      }
      expected = oid + 1;
      const frame = g.frames.get(oid)!;
      if (frame.receivedAt + this.jitterDelay > now && !underPressure) {
        break;
      }
      if (!this.dependencyAllows(g, frame)) {
        break;
      }
      if (missFirst >= 0) {
        this.buffer.reportMissing(g.groupId, missFirst, missLast, missReason);
        missFirst = -1;
      }
      result.push(this.buffer.takeFrame(g, oid));
      g.outputObjectId = oid + 1;
    }
    this.checkGroupCompletion(g);
    return result;
  }

  /**
   * A gap [from, to) that never fills and held nothing anything predicts
   * from (never a missing keyframe). Other gaps keep the timing rules; this
   * policy has no layer-drop machinery.
   */
  private skippableGap(g: GroupState<T>, from: number, to: number): boolean {
    if (from === 0) return false;
    const v = this.buffer.gapVerdict(g, to - 1);
    return v.state === 'final' && !v.mayBeLost;
  }

  /**
   * Cross-track layer gate. @returns false to stop the walk: the frame is
   * held for its reference layer, or its group was abandoned.
   */
  private dependencyAllows(g: GroupState<T>, f: FrameEntry<T>): boolean {
    if (!this.buffer.hasLayerDependency()) {
      return true;
    }
    const dep = this.buffer.dependencyVerdict(g.groupId, f.mediaTimeUs);
    if (dep === 'ready') {
      return true;
    }
    if (dep === 'lost') {
      this.buffer.completeGroup(g.groupId, 'skipped', 'ReferenceLost');
      this.promoteNextGroup();
    }
    return false;
  }

  private checkGroupCompletion(group: GroupState<T>): void {
    if (isTerminalStatus(group.status)) {
      return; // abandoned during the walk
    }
    if (group.frames.size === 0 && group.outputObjectId >= 0) {
      if (group.endOfGroupReceived || this.buffer.findNextGroup(group.groupId) !== null) {
        this.buffer.completeGroup(group.groupId, 'finished');
        this.promoteNextGroup();
      }
    }
  }
}
