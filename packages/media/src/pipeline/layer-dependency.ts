// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Cross-track decode dependencies for spatial SVC
 *
 * Port of Kairos `layer_dependency.hpp`. When each spatial layer is
 * published as its own track (S0, S1, ...), a frame of S1 can depend on a
 * frame of S0 that travels in another subscription, on other streams, at
 * another priority. Each track keeps its own PlayoutBuffer; the reference
 * track publishes its release progress into a LayerProgress, and the
 * dependent track's policy asks it, per frame, whether what the frame
 * predicts from has been released (`ready`), may still be (`wait`), or
 * never will be (`lost`).
 *
 * ```typescript
 * const s0Progress = new LayerProgress();
 * s0.publishProgress(s0Progress);              // base track
 * s1.dependOn(s0Progress, 'keyframe');         // K-SVC
 * // each render tick: pull S0 first, then S1
 * ```
 *
 * Chains compose: S2 depends on S1's progress, which reflects S1's own
 * dependency on S0. Both buffers must be driven from the same thread.
 */

/**
 * What a dependent-layer frame predicts from in the reference track
 *
 * - `keyframe` — K-SVC (L*T*_KEY): the first frame of each group predicts
 *   from the reference layer's keyframe of the same group; later frames only
 *   from their own layer. The whole group needs that one keyframe.
 * - `every-frame` — full SVC (L*T*): every frame also predicts from the
 *   reference frame of the same instant (matched by media time), so a
 *   reference loss breaks the dependent layer from that instant to the
 *   group end.
 */
export type LayerDependencyMode = 'keyframe' | 'every-frame';

/**
 * Can a dependent frame be decoded?
 *
 * - `ready`: everything it predicts from has been released
 * - `wait`: the reference track may still release it
 * - `lost`: the reference was dropped or passed: it can never decode
 */
export type DependencyVerdict = 'ready' | 'wait' | 'lost';

/** "Nothing yet" for media times (Kairos uses INT64_MIN) */
const NONE = Number.NEGATIVE_INFINITY;

interface Entry {
  groupId: number;
  releasedThroughUs: number;
  lossAfterUs: number;
  keyReleased: boolean;
  lossKnown: boolean;
  dropped: boolean;
}

function freshEntry(groupId: number): Entry {
  return { groupId, releasedThroughUs: NONE, lossAfterUs: NONE, keyReleased: false, lossKnown: false, dropped: false };
}

function isValidGroupId(groupId: number): boolean {
  return Number.isSafeInteger(groupId) && groupId >= 0;
}

/**
 * Release progress of a reference-layer track
 *
 * Written by the reference track's PlayoutBuffer (see
 * `PlayoutBuffer.publishProgress`) and read by dependent tracks. A buffer
 * releases in (group, object) order, so "released a frame of group h" also
 * means every group below h is resolved.
 *
 * Fixed-size history of the last HISTORY groups (slot `groupId % HISTORY`);
 * a dependent group older than that whose entry was overwritten is reported
 * `lost`, which is safe (it is dropped, never decoded against a missing
 * reference) and only happens when the dependent track lags by more than
 * HISTORY groups.
 *
 * Group ids outside [0, Number.MAX_SAFE_INTEGER] are ignored by the writer
 * side (a buffer never produces them).
 */
export class LayerProgress {
  static readonly HISTORY = 32;

  private history: (Entry | null)[] = new Array<Entry | null>(LayerProgress.HISTORY).fill(null);
  private resolvedBelowId = 0;

  // ------------------------------------------------------------
  // Writer side (reference track's buffer)
  // ------------------------------------------------------------

  /** A frame of `groupId` left the buffer (rendered or decode-only) */
  onReleased(groupId: number, isKeyframe: boolean, mediaUs?: number): void {
    if (!isValidGroupId(groupId)) return;
    const e = this.entry(groupId);
    if (isKeyframe) e.keyReleased = true;
    if (mediaUs !== undefined && mediaUs > e.releasedThroughUs) e.releasedThroughUs = mediaUs;
    if (groupId > this.resolvedBelowId) this.resolvedBelowId = groupId;
  }

  /**
   * Objects of `groupId` were skipped or discarded: frames after the last
   * released instant no longer have a complete reference.
   */
  onObjectsMissing(groupId: number): void {
    if (!isValidGroupId(groupId)) return;
    LayerProgress.markLoss(this.entry(groupId));
  }

  /** The group finished normally (every frame released or final) */
  onGroupFinished(groupId: number): void {
    this.resolveThrough(groupId);
  }

  /** The group was abandoned (skipped, expired, unavailable) */
  onGroupDropped(groupId: number): void {
    if (!isValidGroupId(groupId)) return;
    const e = this.entry(groupId);
    e.dropped = true;
    LayerProgress.markLoss(e);
    this.resolveThrough(groupId);
  }

  /** The reference track sought to `groupId`: everything below is gone */
  onSeek(groupId: number): void {
    if (!isValidGroupId(groupId)) return;
    this.history.fill(null);
    this.resolvedBelowId = groupId;
  }

  reset(): void {
    this.history.fill(null);
    this.resolvedBelowId = 0;
  }

  // ------------------------------------------------------------
  // Reader side (dependent track's policy)
  // ------------------------------------------------------------

  /**
   * Can a dependent frame of `groupId` at `mediaUs` decode?
   *
   * In `every-frame` mode a frame without media time is matched at group
   * granularity (as in `keyframe` mode).
   */
  verdict(groupId: number, mediaUs: number | undefined, mode: LayerDependencyMode): DependencyVerdict {
    const e = this.find(groupId);
    if (!e || !e.keyReleased) {
      return (e && e.dropped) || groupId < this.resolvedBelowId ? 'lost' : 'wait';
    }
    if (mode === 'keyframe' || mediaUs === undefined) {
      return 'ready';
    }
    if (e.lossKnown && mediaUs > e.lossAfterUs) {
      return 'lost';
    }
    if (e.releasedThroughUs >= mediaUs || groupId < this.resolvedBelowId) {
      return 'ready';
    }
    return 'wait';
  }

  /** Groups below this id are resolved in the reference track */
  resolvedBelow(): number {
    return this.resolvedBelowId;
  }

  private entry(groupId: number): Entry {
    const slot = groupId % LayerProgress.HISTORY;
    let e = this.history[slot];
    if (!e || e.groupId !== groupId) {
      e = freshEntry(groupId);
      this.history[slot] = e;
    }
    return e;
  }

  private find(groupId: number): Entry | null {
    if (!isValidGroupId(groupId)) return null;
    const e = this.history[groupId % LayerProgress.HISTORY];
    return e && e.groupId === groupId ? e : null;
  }

  private static markLoss(e: Entry): void {
    if (!e.lossKnown) {
      e.lossKnown = true;
      e.lossAfterUs = e.releasedThroughUs;
    }
  }

  private resolveThrough(groupId: number): void {
    if (isValidGroupId(groupId) && groupId + 1 > this.resolvedBelowId) {
      this.resolvedBelowId = groupId + 1;
    }
  }
}
