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
 * Why a subgroup's stream was reset, as far as the subscriber knows
 *
 * - `abandoned`: the subgroup will not resume: objects it had not delivered
 *   are lost. MoQT DELIVERY_TIMEOUT (the publisher SHOULD NOT reopen it).
 * - `resumable`: the subgroup may continue on a new stream: a paused
 *   subscription resumed (the sender MUST reset on pause and MAY open a new
 *   stream on resume), or a relay forwarding an object that is not the next
 *   one. Missing objects are waited for (bounded by the deadline); when the
 *   new stream starts, whatever it skipped is lost.
 */
export type SubgroupResetKind = 'abandoned' | 'resumable';

/**
 * Verdict on a missing object, from the subgroup frontiers
 *
 * - `final` with `mayBeLost === false`: every subgroup delivered past the
 *   object while still open, so it was never published (MoQT allows gaps in
 *   object IDs). Nothing can predict from it; skip it freely. Never reported
 *   for a group that carries datagram objects.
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

/** No datagram object seen (layer sentinel for datagram tracking, Kairos kNoDatagrams) */
export const NO_DATAGRAMS = 0xff;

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
  /** Reset, but may reopen on a new stream */
  resumable: boolean;
  /** [lostFrom, lostTo) skipped by a new stream */
  hasLost: boolean;
  lostFrom: number;
  lostTo: number;
}

/**
 * Per-group delivery frontier of each MoQT subgroup (QUIC stream)
 *
 * A missing object is final once every subgroup has delivered past it or
 * ended and, when the subgroup count is known, every subgroup has been
 * seen. A subgroup that ended normally (FIN) carried nothing above its last
 * object; one that was reset may have.
 *
 * A subgroup that delivers again after its stream ended continues on a new
 * stream, and a new stream only moves forward: after a pause or a relay skip
 * it starts at a later object, so the objects between the old frontier and
 * its first object were published but never forwarded. They are recorded as
 * a lost range, a possible reference loss. This needs every reset reported
 * (markSubgroupReset); a frontier that jumps on what looks like the same
 * stream is taken as a gap in the IDs. Datagram objects belong to no
 * subgroup and can be dropped without notice, so a group that carries them
 * keeps every gap pending.
 *
 * Fixed capacity (MAX_SUBGROUPS_PER_GROUP); a group naming more subgroups is
 * marked overflowed and reports `unknown` from then on, falling back to
 * timing-only gap handling.
 */
export class SubgroupTracker {
  static readonly CAPACITY = MAX_SUBGROUPS_PER_GROUP;

  private readonly entries: Entry[] = [];
  private overflow = false;
  private datagrams = false;
  private datagramLayer = NO_DATAGRAMS;

  /** Record a primary object delivered on `subgroupId` */
  observe(subgroupId: number, objectId: number, temporalLayer: number): void {
    const e = this.findOrAdd(subgroupId);
    if (!e) return;
    if (e.closed) {
      // Ended, yet delivering: a new stream for the same subgroup.
      // It skipped everything between the old frontier and here.
      const from = e.hasObjects ? e.highest + 1 : 0;
      if (objectId > from) {
        e.lostFrom = e.hasLost ? Math.min(e.lostFrom, from) : from;
        e.lostTo = e.hasLost ? Math.max(e.lostTo, objectId) : objectId;
        e.hasLost = true;
      }
      e.closed = false;
      e.truncated = false;
      e.resumable = false;
    }
    if (!e.hasObjects) {
      e.hasObjects = true;
      e.temporalLayer = temporalLayer;
      e.highest = objectId;
    } else if (objectId > e.highest) {
      e.highest = objectId; // in-order stream: frontier only rises
    }
  }

  /** Record a primary object that arrived as a datagram */
  observeDatagram(temporalLayer: number): void {
    this.datagrams = true;
    this.datagramLayer = Math.min(this.datagramLayer, temporalLayer);
  }

  /**
   * Record that `subgroupId` ended: it delivers nothing more (unless it
   * resumes, see SubgroupResetKind)
   *
   * @param truncated - true for a reset (RESET_STREAM, abandoned by the
   *                    relay), false for a normal FIN
   * @param kind - for a reset, whether the subgroup may resume
   */
  close(subgroupId: number, truncated: boolean, kind: SubgroupResetKind = 'abandoned'): void {
    const e = this.findOrAdd(subgroupId);
    if (!e) return;
    e.closed = true;
    e.truncated = e.truncated || truncated;
    if (truncated) e.resumable = kind === 'resumable';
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
      if (e.hasLost && objectId >= e.lostFrom && objectId < e.lostTo) {
        lost = true; // skipped when the subgroup moved to a new stream
        layer = Math.min(layer, e.temporalLayer);
        continue;
      }
      if (e.hasObjects && e.highest >= objectId) {
        continue; // passed it: cannot carry it
      }
      if (e.closed && !e.truncated) {
        continue; // finished cleanly below it
      }
      if (e.closed && !e.resumable) lost = true;
      else pending = true;
      layer = Math.min(layer, e.hasObjects ? e.temporalLayer : 0);
    }
    if (this.datagrams) {
      pending = true; // a datagram may be in flight, or silently dropped
      layer = Math.min(layer, this.datagramLayer);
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

  /** True once the group has seen (or assumed) a datagram object */
  hasDatagrams(): boolean {
    return this.datagrams;
  }

  private findOrAdd(id: number): Entry | null {
    for (const e of this.entries) {
      if (e.id === id) return e;
    }
    if (this.entries.length === SubgroupTracker.CAPACITY) {
      this.overflow = true;
      return null;
    }
    const e: Entry = {
      id,
      highest: 0,
      temporalLayer: 0,
      hasObjects: false,
      closed: false,
      truncated: false,
      resumable: false,
      hasLost: false,
      lostFrom: 0,
      lostTo: 0,
    };
    this.entries.push(e);
    return e;
  }
}
