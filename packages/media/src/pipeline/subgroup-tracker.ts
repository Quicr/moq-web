// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview SubgroupTracker - per-group delivery frontier of each MoQT
 * subgroup (QUIC stream)
 *
 * Port of Kairos `SubgroupTracker` / `GapState` / `GapVerdict`
 * (`frame_entry.hpp`). A MoQT subgroup maps 1:1 to a QUIC stream, and QUIC
 * delivers a stream in order, so once subgroup s has delivered object o it
 * can never deliver an object below o. That lets a policy tell a gap that
 * can still fill (some open subgroup has not yet passed it) from one that
 * never will.
 */

/**
 * Most MoQT subgroups tracked per group (Kairos `kMaxSubgroupsPerGroup`)
 *
 * One per temporal layer covers every WebRTC-SVC scalability mode (at most
 * three temporal layers) with room to spare. A group that names more falls
 * back to timing-only gap handling.
 */
export const MAX_SUBGROUPS_PER_GROUP = 8;

/**
 * Can a missing object of a group still arrive?
 *
 * - `unknown`: no subgroup information, only timing can decide
 * - `pending`: some subgroup that could carry the object is still open
 * - `final`: every subgroup has passed the object or ended: it never arrives
 */
export type GapState = 'unknown' | 'pending' | 'final';

/**
 * Verdict on a missing object, from the subgroup frontiers
 *
 * - `final` with `mayBeLost === false`: every subgroup delivered past the
 *   object while still open, so it was never published (MoQT allows gaps in
 *   object IDs). Nothing can predict from it; skip it freely.
 * - `final` with `mayBeLost === true`: a subgroup that could have carried it
 *   was reset, so a frame others predict from may be gone.
 * - `pending`: still in flight. Skipping it anyway (deadline pressure) is a
 *   possible reference loss.
 *
 * `minLayer` is the lowest temporal layer the object could belong to
 * (pending, or final with mayBeLost); 0 when an unseen subgroup could
 * carry it.
 */
export interface GapVerdict {
  state: GapState;
  minLayer: number;
  mayBeLost: boolean;
}

const UNKNOWN: Readonly<GapVerdict> = Object.freeze({ state: 'unknown', minLayer: 0, mayBeLost: false });

/** Marker for "no layer yet" while computing minLayer (Kairos kNoLayer) */
const NO_LAYER = 0xff;

/** True for a subgroup id the tracker accepts (non-negative safe integer) */
export function isValidSubgroupId(id: number | undefined): id is number {
  return id !== undefined && Number.isSafeInteger(id) && id >= 0;
}

interface Entry {
  id: number;
  highest: number;
  temporalLayer: number;
  hasObjects: boolean;
  closed: boolean;
  truncated: boolean;
}

/**
 * Per-group delivery frontier of each MoQT subgroup (QUIC stream)
 *
 * A missing object is final once every subgroup has delivered past it or
 * ended and, when the subgroup count is known, every subgroup has been
 * seen. A subgroup that ended normally (FIN) carried nothing above its last
 * object; one that was reset may have.
 *
 * Fixed capacity (MAX_SUBGROUPS_PER_GROUP); a group naming more subgroups is
 * marked overflowed and reports `unknown` from then on, falling back to
 * timing-only gap handling.
 */
export class SubgroupTracker {
  static readonly CAPACITY = MAX_SUBGROUPS_PER_GROUP;

  private readonly entries: Entry[] = [];
  private overflow = false;

  /** Record a primary object delivered on `subgroupId` */
  observe(subgroupId: number, objectId: number, temporalLayer: number): void {
    const e = this.findOrAdd(subgroupId);
    if (!e) return;
    if (!e.hasObjects) {
      e.hasObjects = true;
      e.temporalLayer = temporalLayer;
      e.highest = objectId;
    } else if (objectId > e.highest) {
      e.highest = objectId; // in-order stream: frontier only rises
    }
  }

  /**
   * Record that `subgroupId` ended: it delivers nothing more
   *
   * @param truncated - true for a reset (RESET_STREAM, abandoned by the
   *                    relay), false for a normal FIN
   */
  close(subgroupId: number, truncated: boolean): void {
    const e = this.findOrAdd(subgroupId);
    if (!e) return;
    e.closed = true;
    e.truncated = e.truncated || truncated;
  }

  /**
   * Can object `objectId` still arrive, and could it matter?
   *
   * @param expectedSubgroups - subgroups per group if known (0 = unknown)
   */
  verdict(objectId: number, expectedSubgroups: number): GapVerdict {
    const count = this.entries.length;
    if (count === 0 || this.overflow) {
      return { ...UNKNOWN };
    }
    let pending = false;
    let lost = false;
    let layer = NO_LAYER;
    for (const e of this.entries) {
      if (e.hasObjects && e.highest >= objectId) {
        continue; // passed it: cannot carry it
      }
      if (e.closed && !e.truncated) {
        continue; // finished cleanly below it
      }
      if (e.closed) lost = true;
      else pending = true;
      layer = Math.min(layer, e.hasObjects ? e.temporalLayer : 0);
    }
    if (count < expectedSubgroups || (pending && expectedSubgroups === 0)) {
      return { state: 'pending', minLayer: 0, mayBeLost: false }; // an unseen subgroup could carry it
    }
    if (pending) {
      return { state: 'pending', minLayer: layer, mayBeLost: false };
    }
    if (expectedSubgroups === 0) {
      return { ...UNKNOWN }; // every seen subgroup passed it, but the set may be incomplete
    }
    return lost
      ? { state: 'final', minLayer: layer, mayBeLost: true }
      : { state: 'final', minLayer: 0, mayBeLost: false };
  }

  /** Subgroups tracked so far */
  size(): number {
    return this.entries.length;
  }

  /** True once the group named more than CAPACITY subgroups */
  overflowed(): boolean {
    return this.overflow;
  }

  private findOrAdd(id: number): Entry | null {
    for (const e of this.entries) {
      if (e.id === id) return e;
    }
    if (this.entries.length === SubgroupTracker.CAPACITY) {
      this.overflow = true;
      return null;
    }
    const e: Entry = { id, highest: 0, temporalLayer: 0, hasObjects: false, closed: false, truncated: false };
    this.entries.push(e);
    return e;
  }
}
