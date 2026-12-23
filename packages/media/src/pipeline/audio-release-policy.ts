// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview AudioReleasePolicy - Media-clock-scheduled release for live audio
 *
 * Port of Kairos `audio_release_policy.hpp`. The GOP-oriented live policy is
 * the wrong model for audio:
 *
 * - every audio frame is independently decodable: no keyframe gating;
 * - a missing frame must become *concealment* (Opus PLC / in-band FEC, AAC
 *   error concealment) at the moment it was due, not a wait;
 * - latency drift is corrected by playing slightly faster or slower
 *   (time-scale modification), not by dropping groups.
 *
 * Output is scheduled on the publisher's media timeline:
 *
 * ```
 *   due(frame) = anchorWall + (frame.mediaTime − anchorMedia) / rate
 * ```
 *
 * The anchor is set by the first frame (arrival + playout delay) and re-set
 * after an underrun, a trim, a rate change or a seek. Each getReadyFrames
 * call walks the schedule slot by slot (`frameDurationUs`):
 *
 * | Slot state at its due time        | Action                                  |
 * |-----------------------------------|-----------------------------------------|
 * | expected frame buffered           | release it                              |
 * | frame behind the cursor           | drop (`FrameDropped / LateArrival`)     |
 * | gap, later frame buffered         | conceal (`ObjectsMissing / Concealed`)  |
 * | nothing buffered                  | conceal up to `maxConcealment`, then    |
 * |                                   | `Underrun` and re-anchor on next arrival|
 * | gap longer than `maxConcealment`  | stop concealing, jump to the next frame |
 * | level > target + maxExcessLatency | trim / jump to the target               |
 *
 * Concealment events carry `mediaTimeUs` and `durationUs`; consecutive
 * concealed slots in one call are coalesced into one event.
 *
 * Latency control: the target is the jitter delay (adaptive by default).
 * Soft control (opt-in, `maxRateAdjust > 0`) proposes a playback rate the
 * renderer must apply with time-scale modification; hard control trims the
 * oldest frames (`FrameDropped / LatencyTrim`) when the level exceeds
 * `target + maxExcessLatency`.
 *
 * Frames without a timestamp are released in (groupId, objectId) order,
 * one per frame duration, stamped with the synthesized media time.
 *
 * Clock binding: as master every released frame advances the shared clock;
 * as slave, hold stops the batch and drop discards the frame
 * (`FrameDropped / SyncBehind`) — decode-only is meaningless for audio.
 */

import { BaseReleasePolicy, type ReleasePolicyStats } from './release-policy.js';
import type { FrameEntry, GroupState, PlayoutBuffer } from './playout-buffer.js';
import { isTerminalStatus } from './playout-buffer.js';
import type { TickProvider } from './tick-provider.js';
import { JitterEstimator, type JitterEstimatorConfig } from './jitter-estimator.js';
import { PlaybackClockBinding } from './shared-playback-clock.js';
import { makePlayoutEvent, type DropReason } from './playout-events.js';

/**
 * Audio policy configuration
 */
export interface AudioReleasePolicyConfig {
  /** Media duration of one frame in µs (Opus default 20 000; AAC = 1024 / samplerate) */
  frameDurationUs: number;
  /** Playout delay in ms (fixed, or the starting value when adaptive; default 40) */
  jitterDelay: number;
  /** Follow a JitterEstimator percentile target (default: true) */
  adaptiveJitter: boolean;
  /** Estimator tuning when adaptiveJitter is true (default: 20–300 ms) */
  jitterEstimator: Partial<JitterEstimatorConfig>;
  /** Longest run of consecutive concealed audio (ms) before declaring Underrun (default 100) */
  maxConcealment: number;
  /**
   * Maximum playback-rate deviation for soft latency control (default 0 =
   * disabled; 0.05 (±5%) is inaudible with a good TSM algorithm)
   */
  maxRateAdjust: number;
  /** |level − target| (ms) below which the rate stays at 1.0 (default 10) */
  rateDeadband: number;
  /** Rate offset per unit of relative level error (default 0.5) */
  rateGain: number;
  /** Trim when the buffered level exceeds target + this (ms, default 200) */
  maxExcessLatency: number;
}

export const DEFAULT_AUDIO_POLICY_CONFIG: Readonly<AudioReleasePolicyConfig> = {
  frameDurationUs: 20_000,
  jitterDelay: 40,
  adaptiveJitter: true,
  jitterEstimator: { minDelay: 20, maxDelay: 300 },
  maxConcealment: 100,
  maxRateAdjust: 0,
  rateDeadband: 10,
  rateGain: 0.5,
  maxExcessLatency: 200,
};

/** Largest |media offset| (µs) converted to wall time (~12 days) */
const MAX_OFFSET_US = 2 ** 40;

function finiteAtLeast(v: number | undefined, min: number, fallback: number): number {
  return v !== undefined && Number.isFinite(v) && v >= min ? v : fallback;
}

/**
 * Clamp an audio config into range: a zero / negative frame duration would
 * make the concealment walk spin forever.
 */
export function sanitizeAudioConfig(partial: Partial<AudioReleasePolicyConfig> = {}): AudioReleasePolicyConfig {
  const d = DEFAULT_AUDIO_POLICY_CONFIG;
  const frameUs = partial.frameDurationUs;
  const rate = partial.maxRateAdjust;
  const excess = partial.maxExcessLatency;
  return {
    frameDurationUs: frameUs !== undefined && Number.isFinite(frameUs)
      ? Math.min(Math.max(Math.round(frameUs), 100), 1_000_000)
      : d.frameDurationUs,
    jitterDelay: finiteAtLeast(partial.jitterDelay, 0, d.jitterDelay),
    adaptiveJitter: partial.adaptiveJitter ?? d.adaptiveJitter,
    jitterEstimator: { ...d.jitterEstimator, ...partial.jitterEstimator },
    maxConcealment: finiteAtLeast(partial.maxConcealment, 0, d.maxConcealment),
    maxRateAdjust: rate !== undefined && rate >= 0 && rate < 0.5 ? rate : d.maxRateAdjust,
    rateDeadband: finiteAtLeast(partial.rateDeadband, 0, d.rateDeadband),
    rateGain: finiteAtLeast(partial.rateGain, 0, d.rateGain),
    maxExcessLatency: excess !== undefined && Number.isFinite(excess) && excess > 0 ? excess : d.maxExcessLatency,
  };
}

/**
 * Audio policy statistics
 */
export interface AudioPolicyStats extends ReleasePolicyStats {
  jitterDelay: number;
  bufferLevelMs: number;
  playbackRate: number;
  concealedFrames: number;
  lateDrops: number;
  latencyTrims: number;
  syncHolds: number;
  syncDrops: number;
  jitterRfc3550Ms: number;
}

/**
 * Live audio release policy (see file docs)
 *
 * @example
 * ```typescript
 * const buffer = new PlayoutBuffer(new AudioReleasePolicy({ frameDurationUs: 20_000 }));
 * buffer.setEventSink((e) => {
 *   if (e.kind === 'ObjectsMissing' && e.reason === 'Concealed') {
 *     decoder.conceal(e.mediaTimeUs!, e.durationUs);
 *   }
 * });
 * ```
 */
export class AudioReleasePolicy<T> extends BaseReleasePolicy<T> {
  readonly name = 'audio';

  private readonly config: AudioReleasePolicyConfig;
  private readonly frameUs: number;
  private ticks!: TickProvider;
  private readonly jitterEstimator: JitterEstimator | null = null;
  private jitterDelay: number;

  private anchored = false;
  private started = false;
  private anchorWall = 0;
  private anchorMediaUs = 0;
  private nextMediaUs = 0;
  private rate = 1;
  private concealedRunUs = 0;
  private levelUs = 0;
  /** Highest media time ever buffered (O(1) level computation); -1 = none */
  private newestMediaUs = -1;

  private clock = PlaybackClockBinding.none();

  private concealedFrames = 0;
  private lateDrops = 0;
  private trims = 0;
  private syncHolds = 0;
  private syncDrops = 0;

  // Result of peekNext() (instance fields: no per-slot allocation)
  private peekGroup: GroupState<T> | null = null;
  private peekOid = -1;

  // Concealment coalescing for the current getReadyFrames call
  private concealStartUs = 0;
  private concealDurationUs = 0;
  private concealCount = 0;

  constructor(config: Partial<AudioReleasePolicyConfig> = {}) {
    super();
    this.config = sanitizeAudioConfig(config);
    this.frameUs = this.config.frameDurationUs;
    this.jitterDelay = this.config.jitterDelay;
    if (this.config.adaptiveJitter) {
      this.jitterEstimator = new JitterEstimator({
        ...this.config.jitterEstimator,
        initialDelay: this.config.jitterDelay,
      });
      this.jitterDelay = this.jitterEstimator.targetDelay();
    }
  }

  initialize(buffer: PlayoutBuffer<T>): void {
    super.initialize(buffer);
    this.ticks = buffer.getTickProvider();
  }

  onFrameAdded(frame: FrameEntry<T>, _group: GroupState<T>): void {
    const media = frame.mediaTimeUs;
    if (media !== undefined && media > this.newestMediaUs) {
      this.newestMediaUs = media;
    }
    if (this.jitterEstimator && media !== undefined && frame.source === 'primary') {
      this.jitterEstimator.observe(frame.receivedAt, media);
      this.jitterDelay = this.jitterEstimator.targetDelay();
    }
    if (!this.anchored) {
      this.anchor(frame.receivedAt + this.jitterDelay, media ?? this.nextMediaUs);
      this.anchored = true;
      this.started = false;
    } else if (!this.started && media !== undefined && media < this.anchorMediaUs) {
      // Reordered arrival during pre-roll: start from the earliest frame,
      // keeping the wall-clock start.
      this.anchorMediaUs = this.nextMediaUs = media;
    }
  }

  onEndOfGroup(_groupId: number, _group: GroupState<T>): void {
    // Drained groups are completed at egress.
  }

  getReadyFrames(maxFrames: number): FrameEntry<T>[] {
    const result: FrameEntry<T>[] = [];
    if (!this.anchored) {
      return result;
    }
    const now = this.ticks.now();
    this.controlLatency(now);
    this.concealCount = 0;

    const half = Math.trunc(this.frameUs / 2);
    while (result.length < maxFrames) {
      this.peekNext();
      const group = this.peekGroup;
      const oid = this.peekOid;
      const media = group ? group.frames.get(oid)!.mediaTimeUs : undefined;

      if (group && media !== undefined && media + half < this.nextMediaUs) {
        this.lateDrops++;
        this.buffer.discardFrame(group, oid);
        this.emitDrop(group.groupId, oid, 'LateArrival');
        continue;
      }

      if (this.wallFor(this.nextMediaUs) > now) {
        break;
      }

      if (group && (media === undefined || media <= this.nextMediaUs + half)) {
        if (media !== undefined && this.clock.role === 'slave') {
          const decision = this.clock.check(media);
          if (decision === 'hold') {
            this.syncHolds++;
            break;
          }
          if (decision === 'drop') {
            this.syncDrops++;
            this.nextMediaUs = media + this.frameUs;
            this.buffer.discardFrame(group, oid);
            this.emitDrop(group.groupId, oid, 'SyncBehind');
            continue;
          }
        }
        this.flushConcealment();
        result.push(this.release(group, oid));
        continue;
      }

      // The slot is empty: a gap before a buffered frame, or starvation.
      if (this.concealedRunUs >= this.config.maxConcealment * 1000) {
        this.flushConcealment();
        if (!group) {
          this.buffer.signalUnderrun();
          this.anchored = false;
          this.started = false;
          break;
        }
        // Long gap with data beyond it: stop concealing and jump.
        this.anchor(now, media!);
        this.concealedRunUs = 0;
        continue;
      }
      if (this.concealCount === 0) this.concealStartUs = this.nextMediaUs;
      this.concealDurationUs += this.frameUs;
      this.concealCount++;
      this.concealedFrames++;
      this.concealedRunUs += this.frameUs;
      this.nextMediaUs += this.frameUs;
    }
    this.flushConcealment();
    return result;
  }

  tick(_nowMs: number): void {
    // Scheduling happens at egress.
  }

  reset(): void {
    this.anchored = this.started = false;
    this.anchorWall = 0;
    this.anchorMediaUs = this.nextMediaUs = 0;
    this.rate = 1;
    this.concealedRunUs = 0;
    this.levelUs = 0;
    this.newestMediaUs = -1;
    this.concealedFrames = this.lateDrops = this.trims = this.syncHolds = this.syncDrops = 0;
    if (this.jitterEstimator) {
      this.jitterEstimator.reset();
      this.jitterDelay = this.jitterEstimator.targetDelay();
    }
  }

  onSeek(_groupId: number): void {
    this.anchored = this.started = false;
    this.rate = 1;
    this.concealedRunUs = 0;
    this.levelUs = 0;
    this.newestMediaUs = -1;
  }

  attachClock(binding: PlaybackClockBinding): boolean {
    this.clock = binding;
    return true;
  }

  targetDelayMs(): number {
    return this.jitterDelay;
  }

  getStats(): AudioPolicyStats {
    return {
      policyName: this.name,
      jitterDelay: this.jitterDelay,
      bufferLevelMs: this.levelUs / 1000,
      playbackRate: this.rate,
      concealedFrames: this.concealedFrames,
      lateDrops: this.lateDrops,
      latencyTrims: this.trims,
      syncHolds: this.syncHolds,
      syncDrops: this.syncDrops,
      jitterRfc3550Ms: this.jitterEstimator?.rfc3550JitterMs() ?? 0,
    };
  }

  // ============================================================
  // Audio-specific API
  // ============================================================

  /**
   * Playback rate the renderer should apply (1.0 = nominal). Always 1.0
   * unless `maxRateAdjust > 0`; > 1 means play faster (buffer above target).
   */
  getPlaybackRate(): number {
    return this.rate;
  }

  /** Media time queued beyond the next slot (ms, last computed) */
  getBufferLevel(): number {
    return Math.trunc(this.levelUs / 1000);
  }

  /** Media time of the next slot to be played (µs) */
  getPlayoutPositionUs(): number {
    return this.nextMediaUs;
  }

  isPlaying(): boolean {
    return this.anchored && this.started;
  }

  getConcealedFrames(): number {
    return this.concealedFrames;
  }

  getLateDrops(): number {
    return this.lateDrops;
  }

  getLatencyTrims(): number {
    return this.trims;
  }

  /** The sanitized configuration in effect */
  getConfig(): Readonly<AudioReleasePolicyConfig> {
    return this.config;
  }

  /** The adaptive jitter estimator, or null when adaptiveJitter is off */
  getJitterEstimator(): JitterEstimator | null {
    return this.jitterEstimator;
  }

  // ============================================================
  // Private implementation
  // ============================================================

  private anchor(wall: number, mediaUs: number): void {
    this.anchorWall = wall;
    this.anchorMediaUs = mediaUs;
    this.nextMediaUs = mediaUs;
  }

  private wallFor(mediaUs: number): number {
    const offsetUs = Math.min(Math.max((mediaUs - this.anchorMediaUs) / this.rate, -MAX_OFFSET_US), MAX_OFFSET_US);
    return this.anchorWall + offsetUs / 1000;
  }

  /** Lowest (groupId, objectId) buffered frame in a non-terminal group */
  private peekNext(): void {
    for (const gid of this.buffer.getSortedGroupIds()) {
      const g = this.buffer.getGroup(gid)!;
      if (!isTerminalStatus(g.status) && g.frames.size > 0) {
        this.peekGroup = g;
        this.peekOid = this.buffer.nextObjectId(g, g.outputObjectId < 0 ? 0 : g.outputObjectId);
        if (this.peekOid < 0) this.peekOid = this.buffer.nextObjectId(g, 0);
        return;
      }
    }
    this.peekGroup = null;
    this.peekOid = -1;
  }

  private release(group: GroupState<T>, oid: number): FrameEntry<T> {
    const gid = group.groupId;
    const f = this.buffer.takeFrame(group, oid);
    if (f.mediaTimeUs === undefined) {
      f.mediaTimeUs = this.nextMediaUs;
    }
    this.nextMediaUs = f.mediaTimeUs + this.frameUs;
    this.concealedRunUs = 0;
    this.started = true;
    group.outputObjectId = oid + 1;
    this.buffer.setActiveGroupId(gid);
    this.completeDrainedGroups(gid);
    if (this.clock.role === 'master') {
      this.clock.onReleased(f.mediaTimeUs);
    }
    this.buffer.signalResumed();
    return f;
  }

  /**
   * Groups at or below `gid` that are empty can never contribute again:
   * anything still arriving for them would be behind the cursor. They are
   * then retired eagerly: with one Opus frame per group, keeping up to
   * maxGroups terminal shells would make every peekNext() scan walk them.
   */
  private completeDrainedGroups(gid: number): void {
    for (const id of this.buffer.getSortedGroupIds()) {
      if (id > gid) break;
      const g = this.buffer.getGroup(id)!;
      if (!isTerminalStatus(g.status) && g.frames.size === 0 && (id < gid || g.endOfGroupReceived)) {
        this.buffer.completeGroup(id, 'finished');
      }
    }
    this.buffer.retireTerminalPrefix();
  }

  private flushConcealment(): void {
    if (this.concealCount === 0) {
      return;
    }
    if (this.buffer.hasEventSink()) {
      this.buffer.emit(makePlayoutEvent('ObjectsMissing', {
        reason: 'Concealed',
        count: this.concealCount,
        mediaTimeUs: this.concealStartUs,
        durationUs: this.concealDurationUs,
      }));
    }
    this.concealCount = 0;
    this.concealDurationUs = 0;
  }

  private emitDrop(groupId: number, objectId: number, reason: DropReason): void {
    if (!this.buffer.hasEventSink()) {
      return;
    }
    this.buffer.emit(makePlayoutEvent('FrameDropped', {
      reason,
      groupId,
      firstObjectId: objectId,
      lastObjectId: objectId,
      count: 1,
    }));
  }

  /** Exact newest buffered media time (slow path, O(frames)); -1 if none */
  private scanNewestMedia(): number {
    let hi = -1;
    for (const g of this.buffer.getAllGroups().values()) {
      if (isTerminalStatus(g.status)) continue;
      for (const f of g.frames.values()) {
        if (f.mediaTimeUs !== undefined && f.mediaTimeUs > hi) hi = f.mediaTimeUs;
      }
    }
    return hi;
  }

  private levelFor(newest: number): number {
    return newest >= 0 ? Math.max(0, newest + this.frameUs - this.nextMediaUs) : 0;
  }

  private controlLatency(now: number): void {
    let newest = this.newestMediaUs;
    this.levelUs = this.levelFor(newest);
    const targetUs = this.jitterDelay * 1000;

    // Hard ceiling: drop the oldest audio down to the target. The level is a
    // media span, so a long gap in front of buffered audio counts too and is
    // jumped rather than concealed.
    const ceilingUs = targetUs + this.config.maxExcessLatency * 1000;
    if (this.started && newest >= 0 && this.levelUs > ceilingUs) {
      // The O(1) high-water mark can be stale if the newest frame was
      // discarded externally (e.g. skipGroup); confirm before trimming.
      this.newestMediaUs = newest = this.scanNewestMedia();
      this.levelUs = this.levelFor(newest);
    }
    if (this.started && newest >= 0 && this.levelUs > ceilingUs) {
      this.trimTo(now, newest, targetUs);
      return;
    }

    if (this.config.maxRateAdjust <= 0 || !this.started || targetUs <= 0) {
      return;
    }
    const errUs = this.levelUs - targetUs;
    let newRate = 1;
    if (Math.abs(errUs) > this.config.rateDeadband * 1000) {
      const rel = errUs / targetUs;
      const max = this.config.maxRateAdjust;
      newRate = 1 + Math.min(Math.max(this.config.rateGain * rel, -max), max);
    }
    if (newRate !== this.rate) {
      // Re-anchor at the current position so elapsed media time is not
      // rescaled by the new rate.
      this.anchorWall = this.wallFor(this.nextMediaUs);
      this.anchorMediaUs = this.nextMediaUs;
      this.rate = newRate;
    }
  }

  private trimTo(now: number, newest: number, targetUs: number): void {
    const jumpedFromUs = this.nextMediaUs;
    let trimmed = 0;
    let firstTrimmed: number | undefined;
    let trimGroup = -1;
    for (;;) {
      this.peekNext();
      const group = this.peekGroup;
      const media = group ? group.frames.get(this.peekOid)!.mediaTimeUs : undefined;
      if (!group || media === undefined || newest + this.frameUs - media <= targetUs) {
        break;
      }
      if (firstTrimmed === undefined) {
        firstTrimmed = media;
        trimGroup = group.groupId;
      }
      this.buffer.discardFrame(group, this.peekOid);
      trimmed++;
    }
    this.peekNext();
    const nextMedia = this.peekGroup ? this.peekGroup.frames.get(this.peekOid)!.mediaTimeUs : undefined;
    if (nextMedia === undefined) {
      return;
    }
    this.anchor(now, nextMedia);
    this.concealedRunUs = 0;
    this.trims++;
    this.levelUs = newest + this.frameUs - this.nextMediaUs;
    if (!this.buffer.hasEventSink()) {
      return;
    }
    if (trimmed > 0) {
      this.buffer.emit(makePlayoutEvent('FrameDropped', {
        reason: 'LatencyTrim',
        groupId: trimGroup,
        count: trimmed,
        mediaTimeUs: firstTrimmed,
        durationUs: trimmed * this.frameUs,
      }));
    }
    // Media span skipped without frames (the gap in front of them).
    const gapEndUs = firstTrimmed ?? this.nextMediaUs;
    if (gapEndUs > jumpedFromUs) {
      this.buffer.emit(makePlayoutEvent('ObjectsMissing', {
        reason: 'LatencyTrim',
        mediaTimeUs: jumpedFromUs,
        durationUs: gapEndUs - jumpedFromUs,
        count: Math.trunc((gapEndUs - jumpedFromUs) / this.frameUs),
      }));
    }
  }
}
