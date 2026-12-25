// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview VodReleasePolicy - Sequential playback for VOD / DVR content
 *
 * VOD (Video On Demand) content requires different handling than live:
 *
 * - No time pressure: wait for missing frames (indefinitely for pure VOD;
 *   up to `maxWaitTimeMs` for DVR over a relay cache that may have evicted
 *   objects, after which the object or the rest of its group is abandoned
 *   according to `gapSkipMode`). A gap proven final by the subgroup
 *   frontiers (FrameInput.subgroupId) is skipped at once per `gapSkipMode`,
 *   since it can never fill; skipping one a subgroup may still fill, or one
 *   a reset subgroup may have carried, also drops the frames that predict
 *   from it (`ReferenceLost`).
 * - Cross-track layer dependencies (`PlayoutBuffer.dependOn`): frames are
 *   held for the reference layer (not an underrun), and a group whose
 *   reference is lost is abandoned (`ReferenceLost`)
 * - Sequential output: frames in (groupId, objectId) order, groups strictly
 *   in sequence (groupId + 1), starting from the first keyframe seen
 * - Pre-buffering (`minBufferFrames`) and opt-in rebuffering on underrun
 *   (`rebufferThreshold`)
 * - Complete-GOP gating (opt-in, `waitForCompleteGop`)
 * - Framerate pacing
 * - End of track: with `endGroupId` known (catalog `totalGroups - 1`) the
 *   policy reports EndOfTrack instead of an underrun when content runs out
 * - Underrun / Resumed / EndOfTrack / WaitTimeout events
 * - Pause / resume, seek, and playback-clock binding (master or slave)
 *
 * Per MSF spec: "If isLive is FALSE, [latency thresholds] MUST be ignored."
 *
 * DVR features mirror Kairos `vod_release_policy.hpp`.
 */

import { BaseReleasePolicy, type ReleasePolicyStats } from './release-policy.js';
import { isTerminalStatus, type FrameEntry, type GroupState, type PlayoutBuffer } from './playout-buffer.js';
import { PlaybackClockBinding, type SharedPlaybackClock } from './shared-playback-clock.js';
import type { TickProvider } from './tick-provider.js';
import { makePlayoutEvent, type DropReason } from './playout-events.js';

/**
 * What to abandon when a VOD wait times out
 *
 * - `group` (default): skip the rest of the group and resume at the next
 *   keyframe group. Always decodable.
 * - `object`: skip only the missing object. Lower content loss, but the
 *   decoder may show artifacts until the next keyframe unless the stream is
 *   intra-only (audio, all-I video).
 */
export type GapSkipMode = 'group' | 'object';

/**
 * Playback state machine phase
 */
export type VodPolicyPhase = 'buffering' | 'playing' | 'paused' | 'ended';

/**
 * VOD policy configuration
 */
export interface VodReleasePolicyConfig {
  /**
   * Minimum frames to buffer before starting output (default: 5)
   */
  minBufferFrames: number;

  /**
   * Re-enter pre-buffering when an underrun leaves this many or fewer frames
   * buffered (0 = never rebuffer, default). Trades one longer pause for
   * repeated micro-stalls.
   */
  rebufferThreshold: number;

  /**
   * Complete-GOP mode (default: false)
   *
   * When true, a group is not started until it is known complete
   * (END_OF_GROUP or a later group has started arriving). Either way a
   * drained group is only finished on END_OF_GROUP or once a later group
   * exists.
   */
  waitForCompleteGop: boolean;

  /**
   * Longest wait for a missing object (or missing next group) before
   * abandoning it, in ms. Default: Infinity (pure VOD). Set it for DVR /
   * time-shift over a relay cache.
   */
  maxWaitTimeMs: number;

  /** What a wait timeout abandons (default: 'group') */
  gapSkipMode: GapSkipMode;

  /**
   * Last group of a bounded track (catalog `totalGroups - 1`); enables
   * EndOfTrack. Groups are assumed numbered from 0.
   */
  endGroupId?: number;

  /**
   * Target framerate for pacing (frames per second, default 30)
   */
  targetFramerate: number;

  /**
   * Enable frame pacing (default: true): at most one frame per poll, no
   * faster than targetFramerate. When false, frames are released as soon
   * as available.
   */
  enablePacing: boolean;

  /**
   * Legacy `setSyncClock` role: master drives the clock, slave follows it
   * (default true). Prefer `attachClock(PlaybackClockBinding...)`.
   */
  isMaster: boolean;

  /** Enable debug logging */
  debug: boolean;
}

/**
 * Default VOD policy configuration
 */
export const DEFAULT_VOD_POLICY_CONFIG: VodReleasePolicyConfig = {
  minBufferFrames: 5, // Small initial buffer - start quickly
  rebufferThreshold: 0, // Disabled - let frames play as they arrive, no rebuffering pauses
  waitForCompleteGop: false, // Don't wait for complete GOP - stream frames as they arrive
  maxWaitTimeMs: Infinity,
  gapSkipMode: 'group',
  targetFramerate: 30,
  enablePacing: true,
  isMaster: true, // Default to master (video); set false for slave (audio)
  debug: false,
};

/**
 * Clamp a VOD config into range (pacing divides by the frame interval)
 */
export function sanitizeVodConfig(partial: Partial<VodReleasePolicyConfig> = {}): VodReleasePolicyConfig {
  const c = { ...DEFAULT_VOD_POLICY_CONFIG, ...partial };
  const fps = c.targetFramerate;
  return {
    ...c,
    minBufferFrames: c.minBufferFrames >= 0 ? Math.floor(c.minBufferFrames) : DEFAULT_VOD_POLICY_CONFIG.minBufferFrames,
    rebufferThreshold: c.rebufferThreshold > 0 ? Math.floor(c.rebufferThreshold) : 0,
    maxWaitTimeMs: c.maxWaitTimeMs >= 0 ? c.maxWaitTimeMs : Infinity,
    gapSkipMode: c.gapSkipMode === 'object' ? 'object' : 'group',
    endGroupId: c.endGroupId !== undefined && Number.isSafeInteger(c.endGroupId) && c.endGroupId >= 0
      ? c.endGroupId
      : undefined,
    targetFramerate: fps >= 1 && fps <= 1000 ? fps : 30,
  };
}

/**
 * VOD Release Policy Statistics
 */
export interface VodPolicyStats extends ReleasePolicyStats {
  /** Groups completed naturally (END_OF_GROUP, drain, or next group) */
  groupsCompletedNaturally: number;

  /** Times the cursor started waiting for a missing frame */
  waitedForFrames: number;

  /** Frames output total */
  framesOutput: number;

  /** Current GOP being output */
  currentGopId: number;

  /** Frames held due to being ahead of sync clock */
  framesHeld: number;

  /** Frames dropped due to being behind sync clock */
  framesDroppedSync: number;

  /** Waits abandoned after maxWaitTimeMs */
  waitTimeouts: number;

  /** Underruns that re-entered pre-buffering */
  rebuffers: number;

  /** Gaps skipped at once because every subgroup passed them (Kairos `gaps_final_skipped`) */
  gapsFinalSkipped: number;

  /** Walks stopped to wait for the reference layer (Kairos `dependency_holds`) */
  dependencyHolds: number;

  /** Groups abandoned because the reference layer lost them (Kairos `dependency_lost_groups`) */
  dependencyLostGroups: number;

  /** Current phase */
  phase: VodPolicyPhase;
}

/**
 * VodReleasePolicy - Sequential frame release for VOD content
 *
 * @example
 * ```typescript
 * const policy = new VodReleasePolicy({ maxWaitTimeMs: 2000, endGroupId: 99 });
 * const buffer = new PlayoutBuffer(policy);
 *
 * buffer.addFrame({ groupId: 5, objectId: 3, ... });
 * buffer.addFrame({ groupId: 5, objectId: 0, ... }); // keyframe
 * buffer.addFrame({ groupId: 5, objectId: 1, ... });
 *
 * // Outputs in order: 0, 1, then waits for 2 (up to 2 s)
 * const ready = buffer.getReadyFrames();
 * ```
 */
export class VodReleasePolicy<T> extends BaseReleasePolicy<T> {
  readonly name = 'vod';

  private config: VodReleasePolicyConfig;
  private stats: VodPolicyStats;
  private ticks!: TickProvider;
  private phase: VodPolicyPhase = 'buffering';
  private phaseBeforePause: VodPolicyPhase = 'buffering';

  // Strict sequential ordering: the next group to play. -1 until the first
  // keyframe is seen (handles mid-stream starts, DVR, late join).
  private nextExpectedGroup = -1;
  private initialized = false;

  // Frame pacing
  private frameDurationMs: number;
  private lastFrameReleaseTime = 0;

  // FPS tracking for diagnostics
  private fpsWindowStart = 0;
  private fpsWindowFrames = 0;

  // Wait-timeout bookkeeping: the (group, object) the cursor is blocked on
  // (object -1 = the group itself is missing) and when the block started.
  private waitGroupId = -1;
  private waitObjectId = -1;
  private waitStart = 0;

  // A/V sync
  private clock = PlaybackClockBinding.none();
  private legacySyncClock: SharedPlaybackClock | null = null;
  private syncHeld = false;

  // Keyframe-mode dependency: group already cleared by the reference (-1 = none)
  private dependencyReadyGroup = -1;
  // Reference-loss layer drop: the group under it (-1 = none) and the
  // lowest temporal layer dropped
  private layerDropGroup = -1;
  private layerDropFrom = 0;

  constructor(config: Partial<VodReleasePolicyConfig> = {}) {
    super();
    this.config = sanitizeVodConfig(config);
    this.debug = this.config.debug ?? false;
    this.stats = this.createInitialStats();
    this.frameDurationMs = 1000 / this.config.targetFramerate;
    this.log('Created', { config: this.config, frameDurationMs: this.frameDurationMs });
  }

  initialize(buffer: PlayoutBuffer<T>): void {
    super.initialize(buffer);
    this.ticks = buffer.getTickProvider();
  }

  /**
   * Set the shared playback clock for A/V sync (legacy API)
   *
   * Master (`isMaster`) advances the clock with each released frame's media
   * time; slave holds frames that are ahead and discards frames too far
   * behind. Equivalent to `attachClock` with a master / slave('discard')
   * binding.
   */
  setSyncClock(clock: SharedPlaybackClock | null): void {
    this.legacySyncClock = clock;
    if (!clock) {
      this.clock = PlaybackClockBinding.none();
      return;
    }
    this.clock = this.config.isMaster
      ? PlaybackClockBinding.master(clock.asMaster())
      : PlaybackClockBinding.slave(clock.asSlave(), 'discard');
    this.log('Sync clock set', { renderGroup: clock.renderGroup, isMaster: this.config.isMaster });
  }

  /**
   * Get the clock set with setSyncClock
   */
  getSyncClock(): SharedPlaybackClock | null {
    return this.legacySyncClock;
  }

  attachClock(binding: PlaybackClockBinding): boolean {
    this.clock = binding;
    this.legacySyncClock = null;
    return true;
  }

  onFrameAdded(frame: FrameEntry<T>, group: GroupState<T>): void {
    // Initialize from the first keyframe received
    if (!this.initialized && frame.isKeyframe && frame.objectId === 0) {
      this.nextExpectedGroup = frame.groupId;
      this.initialized = true;
      this.log('INITIALIZED from first keyframe', { startingGroup: frame.groupId });
    }

    // Only activate the EXPECTED group (strict sequential order), even if
    // the buffer auto-activated a different group (parallel QUIC streams).
    if (frame.isKeyframe && frame.objectId === 0 && frame.groupId === this.nextExpectedGroup) {
      const activeGroupId = this.buffer.getActiveGroupId();
      if (activeGroupId !== frame.groupId) {
        const wrongGroup = activeGroupId >= 0 ? this.buffer.getGroup(activeGroupId) : undefined;
        if (wrongGroup && wrongGroup.status === 'active') {
          wrongGroup.status = 'receiving';
        }
        this.activate(group);
        this.log('ACTIVATED EXPECTED GROUP', { groupId: frame.groupId, previousActiveGroup: activeGroupId });
      }
    }
  }

  onEndOfGroup(groupId: number, group: GroupState<T>): void {
    if (groupId === this.buffer.getActiveGroupId() && group.frames.size === 0) {
      this.completeAndPromote(group);
    }
  }

  getReadyFrames(maxFrames: number): FrameEntry<T>[] {
    if (this.phase === 'paused' || this.phase === 'ended' || !this.initialized) {
      return [];
    }
    const now = this.ticks.now();

    if (this.phase === 'buffering') {
      const total = this.totalBufferedFrames();
      if (total < this.config.minBufferFrames && !this.tailFullyBuffered(total)) {
        return [];
      }
      this.phase = 'playing';
      this.log('PLAYBACK STARTED', { bufferedFrames: total });
    }

    let budget = maxFrames;
    if (this.config.enablePacing) {
      // Ideal timestamps (last release + frame duration), not the wall
      // clock, avoid drift between the poll interval and the frame cadence.
      if (this.lastFrameReleaseTime > 0 && now < this.lastFrameReleaseTime) {
        return [];
      }
      budget = Math.min(maxFrames, 1);
    }

    const result: FrameEntry<T>[] = [];
    // A wait timeout abandons the active group; keep going with the next one
    // in the same call (bounded by the number of buffered groups).
    this.syncHeld = false;
    for (let attempts = this.buffer.getGroupCount() + 1; attempts > 0; attempts--) {
      let g = this.buffer.getGroup(this.buffer.getActiveGroupId());
      if (!g || g.status !== 'active') {
        if (!this.tryActivateNextSequentialGroup(now)) break;
        g = this.buffer.getGroup(this.buffer.getActiveGroupId())!;
      }
      if (!this.gopGateOpen(g)) {
        break;
      }
      if (!this.releaseFrom(g, budget, now, result) || result.length >= budget || this.getPhase() === 'ended') {
        break;
      }
    }

    if (result.length > 0) {
      if (this.config.enablePacing) {
        this.lastFrameReleaseTime = (this.lastFrameReleaseTime || now) + this.frameDurationMs * result.length;
      }
      this.stats.framesOutput += result.length;
      this.stats.currentGopId = this.buffer.getActiveGroupId();
      this.updateFpsTracking(now, result.length);
      this.buffer.signalResumed();
    } else {
      // No frames: reset pacing so the next frame releases immediately
      // (no pacing debt when frames arrive slowly).
      this.lastFrameReleaseTime = 0;
      if (this.phase === 'playing' && !this.syncHeld) {
        this.handleUnderrun();
      }
    }
    return result;
  }

  tick(_nowMs: number): void {
    // Wait timeouts are evaluated at egress, where the blocked object is known.
  }

  getStats(): VodPolicyStats {
    return { ...this.stats, phase: this.phase };
  }

  reset(): void {
    this.stats = this.createInitialStats();
    this.clearWait();
    this.nextExpectedGroup = -1;
    this.initialized = false;
    this.phase = this.paused ? 'paused' : 'buffering';
    this.phaseBeforePause = 'buffering';
    this.lastFrameReleaseTime = 0;
    this.fpsWindowStart = 0;
    this.fpsWindowFrames = 0;
    this.dependencyReadyGroup = -1;
    this.layerDropGroup = -1;
    // Legacy: reset the clock set with setSyncClock (A/V sync after seek)
    this.legacySyncClock?.reset();
  }

  /**
   * Re-preroll from the new position; keep counters and framerate. The
   * cursor waits for the target group's keyframe.
   */
  onSeek(groupId: number): void {
    const active = this.buffer.getActiveGroupId();
    this.nextExpectedGroup = active >= 0 ? active : groupId;
    this.initialized = true;
    this.phase = this.paused ? 'paused' : 'buffering';
    this.phaseBeforePause = 'buffering';
    this.lastFrameReleaseTime = 0;
    this.clearWait();
    this.dependencyReadyGroup = -1;
    this.layerDropGroup = -1;
  }

  targetDelayMs(): number {
    return Math.round(this.frameDurationMs * this.config.minBufferFrames);
  }

  /**
   * Pause frame release
   */
  override pause(): void {
    if (this.phase === 'ended') return;
    if (this.phase !== 'paused') this.phaseBeforePause = this.phase;
    this.phase = 'paused';
    super.pause();
  }

  /**
   * Resume from pause; re-enters pre-buffering if the buffer drained
   */
  override resume(): void {
    super.resume();
    if (this.phase !== 'paused') return;
    this.phase = this.phaseBeforePause === 'playing' && this.totalBufferedFrames() < this.config.minBufferFrames
      ? 'buffering'
      : this.phaseBeforePause;
    this.lastFrameReleaseTime = 0;
    this.clearWait(); // time spent paused must not count toward maxWaitTimeMs
  }

  /** Current phase */
  getPhase(): VodPolicyPhase {
    return this.phase;
  }

  /** The sanitized configuration in effect */
  getConfig(): Readonly<VodReleasePolicyConfig> {
    return this.config;
  }

  /**
   * Update target framerate at runtime (e.g. parsed from the first keyframe)
   */
  setTargetFramerate(fps: number): void {
    if (fps >= 1 && fps <= 1000) {
      this.config.targetFramerate = fps;
      this.frameDurationMs = 1000 / fps;
    }
  }

  /** Set / update the last group of the track (EndOfTrack detection) */
  setEndGroupId(groupId: number | undefined): void {
    this.config.endGroupId = groupId !== undefined && Number.isSafeInteger(groupId) && groupId >= 0
      ? groupId
      : undefined;
  }

  // ============================================================
  // Private helpers
  // ============================================================

  private activate(group: GroupState<T>): void {
    this.buffer.setActiveGroupId(group.groupId);
    group.status = 'active';
  }

  /**
   * Releases from `g` in order, walking existing frames (a gap is the span
   * between consecutive keys, handled as one wait / one report however wide).
   * @returns true if `g` was abandoned on a wait timeout
   */
  private releaseFrom(g: GroupState<T>, budget: number, now: number, result: FrameEntry<T>[]): boolean {
    let expected = g.outputObjectId < 0 ? 0 : g.outputObjectId;
    while (result.length < budget) {
      const oid = this.buffer.nextObjectId(g, expected);
      if (oid < 0) break;
      if (oid > expected) {
        // Every subgroup has passed the gap or ended: it never fills.
        const gap = this.buffer.gapVerdict(g, oid - 1);
        const final = gap.state === 'final';
        if (!final && !this.waitTimedOut(g.groupId, expected, now)) {
          return false; // VOD: wait for the missing frame(s)
        }
        this.clearWait();
        if (final) {
          this.stats.gapsFinalSkipped++;
        } else {
          this.stats.waitTimeouts++;
        }
        const reason: DropReason = final ? 'TransportUnavailable' : 'WaitTimeout';
        // Skipping objects still in flight, or ones a reset subgroup may
        // have carried, can remove a frame others predict from.
        const referenceLoss = gap.state === 'pending' || gap.mayBeLost;
        // A keyframe that never arrives leaves nothing decodable.
        if (this.config.gapSkipMode === 'group' || (final && expected === 0)
          || (referenceLoss && gap.minLayer === 0)) {
          this.abandonGroup(g, referenceLoss && this.config.gapSkipMode === 'object' ? 'ReferenceLost' : reason);
          return true;
        }
        if (referenceLoss) {
          this.startLayerDrop(g.groupId, gap.minLayer);
        }
        this.buffer.reportMissing(g.groupId, expected, oid - 1, reason);
        g.outputObjectId = oid;
      }
      expected = oid + 1;

      const frame = g.frames.get(oid)!;

      if (this.layerDropGroup === g.groupId) {
        if (frame.isKeyframe || frame.temporalLayerId < this.layerDropFrom) {
          this.layerDropGroup = -1;
        } else {
          this.buffer.discardFrame(g, oid);
          g.outputObjectId = oid + 1;
          this.buffer.reportMissing(g.groupId, oid, oid, 'ReferenceLost');
          continue;
        }
      }

      if (this.buffer.hasLayerDependency() && this.dependencyReadyGroup !== g.groupId) {
        const dep = this.buffer.dependencyVerdict(g.groupId, frame.mediaTimeUs);
        if (dep === 'wait') {
          this.stats.dependencyHolds++;
          this.syncHeld = true; // held by the reference layer, not starved
          return false;
        }
        if (dep === 'lost') {
          this.stats.dependencyLostGroups++;
          this.abandonGroup(g, 'ReferenceLost');
          return true;
        }
        if (this.buffer.layerDependencyMode() === 'keyframe') {
          this.dependencyReadyGroup = g.groupId;
        }
      }
      let render = true;
      if (frame.mediaTimeUs !== undefined && this.clock.role === 'slave') {
        const decision = this.clock.check(frame.mediaTimeUs);
        if (decision === 'hold') {
          this.stats.framesHeld++;
          this.syncHeld = true;
          return false;
        }
        if (decision === 'drop') {
          this.stats.framesDroppedSync++;
          if (this.clock.dropAction === 'discard') {
            this.buffer.discardFrame(g, oid);
            g.outputObjectId = oid + 1;
            this.buffer.reportMissing(g.groupId, oid, oid, 'SyncBehind');
            continue;
          }
          render = false;
        }
      }

      this.clearWait();
      const taken = this.buffer.takeFrame(g, oid);
      taken.shouldRender = render;
      result.push(taken);
      g.outputObjectId = oid + 1;
      if (this.clock.role === 'master' && taken.mediaTimeUs !== undefined) {
        this.clock.onReleased(taken.mediaTimeUs);
      }
    }
    this.checkGroupCompletion(g);
    return false;
  }

  private waitTimedOut(groupId: number, objectId: number, now: number): boolean {
    if (this.waitGroupId !== groupId || this.waitObjectId !== objectId) {
      this.waitGroupId = groupId;
      this.waitObjectId = objectId;
      this.waitStart = now;
      this.stats.waitedForFrames++;
      return this.config.maxWaitTimeMs === 0;
    }
    return now - this.waitStart >= this.config.maxWaitTimeMs;
  }

  private clearWait(): void {
    this.waitGroupId = -1;
    this.waitObjectId = -1;
  }

  private startLayerDrop(groupId: number, fromLayer: number): void {
    if (this.layerDropGroup !== groupId || fromLayer < this.layerDropFrom) {
      this.layerDropFrom = fromLayer;
    }
    this.layerDropGroup = groupId;
  }

  /** Abandon the rest of `g` and resume at a decodable point */
  private abandonGroup(g: GroupState<T>, reason: DropReason): void {
    this.buffer.completeGroup(g.groupId, 'skipped', reason);
    if (this.layerDropGroup === g.groupId) this.layerDropGroup = -1;
    if (this.checkEnded(g.groupId)) {
      return;
    }
    const next = this.buffer.findNextKeyframeGroup(g.groupId);
    this.nextExpectedGroup = next ? next.groupId : g.groupId + 1;
    if (next) {
      this.activate(next);
    } else {
      this.tryActivateNextSequentialGroup(this.ticks.now());
    }
  }

  private handleUnderrun(): void {
    const end = this.config.endGroupId;
    if (end !== undefined) {
      const last = this.buffer.getGroup(end);
      if (last && isTerminalStatus(last.status)) {
        return; // content is over, not starved
      }
    }
    this.buffer.signalUnderrun();
    if (this.config.rebufferThreshold > 0 && this.totalBufferedFrames() <= this.config.rebufferThreshold) {
      this.phase = 'buffering';
      this.stats.rebuffers++;
      this.log('REBUFFER TRIGGERED', { threshold: this.config.rebufferThreshold });
    }
  }

  /** Complete-GOP gate for a group that has not started output yet */
  private gopGateOpen(g: GroupState<T>): boolean {
    if (!this.config.waitForCompleteGop || g.outputObjectId >= 0) {
      return true;
    }
    return g.endOfGroupReceived || this.hasLaterGroup(g.groupId);
  }

  private hasLaterGroup(groupId: number): boolean {
    const ids = this.buffer.getSortedGroupIds();
    return ids.length > 0 && ids[ids.length - 1] > groupId;
  }

  /**
   * True when the final group is fully buffered, so pre-roll may start with
   * fewer than minBufferFrames (short clip / tail after a seek)
   */
  private tailFullyBuffered(total: number): boolean {
    const end = this.config.endGroupId;
    if (end === undefined) {
      return false;
    }
    const last = this.buffer.getGroup(end);
    return !!last && last.endOfGroupReceived && total > 0;
  }

  /** Transition to ended when `groupId` is the last group. @returns true if ended. */
  private checkEnded(groupId: number): boolean {
    const end = this.config.endGroupId;
    if (end === undefined || groupId < end) {
      return false;
    }
    this.phase = 'ended';
    if (this.buffer.hasEventSink()) {
      this.buffer.emit(makePlayoutEvent('EndOfTrack', { groupId }));
    }
    this.log('END OF TRACK', { groupId });
    return true;
  }

  private checkGroupCompletion(group: GroupState<T>): void {
    if (group.frames.size > 0 || group.outputObjectId < 0) {
      return;
    }
    // Finished on END_OF_GROUP or once a later group has started arriving;
    // finishing on a momentary drain would refuse the group's remaining
    // objects (LateArrival) whenever they arrive slower than they are pulled.
    if (group.endOfGroupReceived || this.hasLaterGroup(group.groupId)) {
      this.completeAndPromote(group);
    }
  }

  private completeAndPromote(group: GroupState<T>): void {
    const groupId = group.groupId;
    if (!isTerminalStatus(group.status)) {
      this.buffer.completeGroup(groupId, 'finished');
      this.stats.groupsCompletedNaturally++;
    }
    if (group.endOfGroupReceived && this.checkEnded(groupId)) {
      return;
    }
    // Move to the next SEQUENTIAL group (groupId + 1), never any available group
    this.nextExpectedGroup = groupId + 1;
    this.tryActivateNextSequentialGroup(this.ticks.now());
  }

  private tryActivateNextSequentialGroup(now: number): boolean {
    if (!this.initialized || this.nextExpectedGroup < 0) {
      return false;
    }
    const ids = this.buffer.getSortedGroupIds();
    const highest = ids.length > 0 ? ids[ids.length - 1] : -1;
    for (let guard = ids.length + 1; guard > 0; guard--) {
      const expected = this.buffer.getGroup(this.nextExpectedGroup);
      if (expected && isTerminalStatus(expected.status)) {
        // Skipped shell (transport-unavailable) or abandoned: move past it
        if (this.checkEnded(expected.groupId)) return false;
        this.nextExpectedGroup++;
        continue;
      }
      if (expected && expected.hasKeyframe) {
        this.activate(expected);
        this.log('ACTIVATED NEXT SEQUENTIAL GROUP', { groupId: this.nextExpectedGroup });
        return true;
      }
      // Expected group (or its keyframe) not here yet. DVR: give up after
      // maxWaitTimeMs if later content exists.
      if (highest > this.nextExpectedGroup && this.config.maxWaitTimeMs !== Infinity
        && this.waitTimedOut(this.nextExpectedGroup, -1, now)) {
        this.stats.waitTimeouts++;
        this.clearWait();
        if (expected) {
          this.buffer.completeGroup(expected.groupId, 'skipped', 'WaitTimeout');
        }
        const next = this.buffer.findNextKeyframeGroup(this.nextExpectedGroup);
        if (!next) return false;
        this.nextExpectedGroup = next.groupId;
        continue;
      }
      return false;
    }
    return false;
  }

  private totalBufferedFrames(): number {
    let total = 0;
    for (const group of this.buffer.getAllGroups().values()) {
      total += group.frames.size;
    }
    return total;
  }

  private updateFpsTracking(now: number, frameCount: number): void {
    if (!this.debug) return;
    this.fpsWindowFrames += frameCount;
    if (this.fpsWindowStart === 0) {
      this.fpsWindowStart = now;
    } else if (now - this.fpsWindowStart >= 1000) {
      const actualFps = (this.fpsWindowFrames * 1000) / (now - this.fpsWindowStart);
      this.log('FPS', { actual: actualFps.toFixed(1), target: this.config.targetFramerate });
      this.fpsWindowStart = now;
      this.fpsWindowFrames = 0;
    }
  }

  private createInitialStats(): VodPolicyStats {
    return {
      policyName: this.name,
      groupsCompletedNaturally: 0,
      waitedForFrames: 0,
      framesOutput: 0,
      currentGopId: -1,
      framesHeld: 0,
      framesDroppedSync: 0,
      waitTimeouts: 0,
      rebuffers: 0,
      gapsFinalSkipped: 0,
      dependencyHolds: 0,
      dependencyLostGroups: 0,
      phase: 'buffering',
    };
  }
}
