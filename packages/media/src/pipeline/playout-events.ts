// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Structured playout events and buffer-health snapshot
 *
 * Counters in the buffer stats say *how often* something went wrong.
 * A PlayoutEvent says *what* went wrong, *where* (group / object range /
 * media time) and *why* — the information a caller needs to act:
 *
 * - run audio packet-loss concealment (Opus PLC / in-band FEC) for an
 *   exact media span,
 * - request a keyframe or a FETCH repair for a specific group,
 * - feed a QoE log or a rate controller.
 *
 * Events are delivered synchronously through the sink installed with
 * `PlayoutBuffer.setEventSink`. They are rare by construction (loss,
 * skip, underrun, seek); when no sink is installed no event object is
 * ever constructed.
 *
 * Kind and reason names are identical to Kairos (C++) so traces, logs
 * and dashboards can be shared between the two implementations.
 */

/**
 * What happened
 *
 * - `ObjectsMissing` — objects [firstObjectId, lastObjectId] of `groupId`
 *   will never be released (gap skipped under deadline pressure, VOD wait
 *   timeout, audio slot concealed, SVC layer dropped). For audio,
 *   `mediaTimeUs` / `durationUs` give the exact span to conceal.
 * - `GroupDropped` — the remainder of `groupId` was abandoned.
 *   `firstObjectId` is the first object that will not be released;
 *   `lastObjectId` is the highest known object, or -1 when the group end
 *   is unknown. `count` is the number of buffered frames discarded.
 * - `FrameDropped` — a single frame was refused at ingress or discarded
 *   at egress.
 * - `CatchUp` — a catch-up batch was released (`count` frames, all but
 *   one decode-only).
 * - `Underrun` — playout starved: nothing to release when something was due.
 * - `Resumed` — playout resumed after an Underrun.
 * - `Seeked` — `PlayoutBuffer.seekTo` moved the playout position to
 *   `groupId`; `count` is the number of buffered frames discarded.
 * - `EndOfTrack` — the final group of a bounded (VOD) track was released.
 * - `FallingBehind` — media is arriving slower than real time at the current
 *   rendition (`renditionBitrate`, `deliveryRatio`); see DeliveryMonitor.
 * - `DeliveryRecovered` — delivery is back at real time after FallingBehind.
 */
export type PlayoutEventKind =
  | 'ObjectsMissing'
  | 'GroupDropped'
  | 'FrameDropped'
  | 'CatchUp'
  | 'Underrun'
  | 'Resumed'
  | 'Seeked'
  | 'EndOfTrack'
  | 'FallingBehind'
  | 'DeliveryRecovered';

/**
 * Why it happened
 */
export type DropReason =
  | 'None'
  /** Live deadline burned down; gap / group abandoned */
  | 'DeadlinePressure'
  /** Expired active group, jumped to the next keyframe group */
  | 'KeyframeResync'
  /** Aggressive skip-to-latest-group fired */
  | 'SkipToLatest'
  /** Never delivered: skipGroup() (relay / publisher NACK), or every subgroup passed or ended without it */
  | 'TransportUnavailable'
  /** SVC temporal-layer drop during catch-up */
  | 'SvcLayer'
  /** VOD/DVR maxWaitTime elapsed on a missing object */
  | 'WaitTimeout'
  /** Frame arrived for a terminal group / behind the cursor */
  | 'LateArrival'
  /** objectId already buffered */
  | 'Duplicate'
  /** maxFramesPerGroup reached */
  | 'GroupFull'
  /** maxBufferedBytes reached */
  | 'ByteBudget'
  /** Discarded by seekTo() / below the seek floor */
  | 'Seek'
  /** Slave track too far behind the playback-clock master */
  | 'SyncBehind'
  /** Audio buffer exceeded its latency ceiling and was trimmed */
  | 'LatencyTrim'
  /** Audio slot had no frame at its playout time */
  | 'Concealed'
  /** groupId / objectId outside the accepted range */
  | 'InvalidInput'
  /** Too many live (non-terminal) groups tracked */
  | 'GroupLimit'
  /** A frame this one predicts from will never be decoded */
  | 'ReferenceLost';

/** Every event kind, in Kairos enum order */
export const PLAYOUT_EVENT_KINDS: readonly PlayoutEventKind[] = [
  'ObjectsMissing',
  'GroupDropped',
  'FrameDropped',
  'CatchUp',
  'Underrun',
  'Resumed',
  'Seeked',
  'EndOfTrack',
  'FallingBehind',
  'DeliveryRecovered',
];

/** Every drop reason, in Kairos enum order */
export const DROP_REASONS: readonly DropReason[] = [
  'None',
  'DeadlinePressure',
  'KeyframeResync',
  'SkipToLatest',
  'TransportUnavailable',
  'SvcLayer',
  'WaitTimeout',
  'LateArrival',
  'Duplicate',
  'GroupFull',
  'ByteBudget',
  'Seek',
  'SyncBehind',
  'LatencyTrim',
  'Concealed',
  'InvalidInput',
  'GroupLimit',
  'ReferenceLost',
];

/**
 * A single structured playout event
 *
 * Fields that do not apply to a given kind keep their defaults
 * (-1 for IDs, 0 for counts / durations, `undefined` media time).
 */
export interface PlayoutEvent {
  kind: PlayoutEventKind;
  reason: DropReason;
  /** Affected group, or -1 */
  groupId: number;
  /** First affected object, or -1 */
  firstObjectId: number;
  /** Last affected object (inclusive); -1 means "through the end of the group" */
  lastObjectId: number;
  /** Frames / objects affected (see PlayoutEventKind for per-kind meaning) */
  count: number;
  /** Media time (µs, normalized from LOC) at the start of the affected span */
  mediaTimeUs?: number;
  /** Media duration of the affected span in µs (audio concealment length) */
  durationUs: number;
  /**
   * Rendition bitrate (bits/s) of the affected group, when hinted via
   * FrameInput.renditionBitrate (GroupDropped, CatchUp, delivery events)
   */
  renditionBitrate?: number;
  /** Media seconds delivered per wall second (delivery events only) */
  deliveryRatio?: number;
  /** Buffer clock time (ms, tick-provider `now()`) at which the event was raised */
  at: number;
}

/**
 * Event sink signature
 *
 * Invoked synchronously on the thread that drives the buffer. Calls back
 * into the buffer from inside the sink are refused (addFrame returns
 * false, getReadyFrames returns nothing, control calls are ignored);
 * queue work instead.
 */
export type PlayoutEventSink = (event: Readonly<PlayoutEvent>) => void;

/**
 * Build an event with defaults for every field the caller leaves out
 */
export function makePlayoutEvent(
  kind: PlayoutEventKind,
  fields: Partial<Omit<PlayoutEvent, 'kind'>> = {},
): PlayoutEvent {
  return {
    kind,
    reason: fields.reason ?? 'None',
    groupId: fields.groupId ?? -1,
    firstObjectId: fields.firstObjectId ?? -1,
    lastObjectId: fields.lastObjectId ?? -1,
    count: fields.count ?? 0,
    mediaTimeUs: fields.mediaTimeUs,
    durationUs: fields.durationUs ?? 0,
    renditionBitrate: fields.renditionBitrate,
    deliveryRatio: fields.deliveryRatio,
    at: fields.at ?? 0,
  };
}

/**
 * Snapshot of buffer occupancy
 *
 * `bufferedDurationMs` is the media-time span covered by buffered,
 * not-yet-released frames, computed from normalized LOC timestamps (plus
 * one frame interval when the framerate is known). It is 0 when frames
 * carry no timestamps; check `hasMediaTiming`.
 *
 * `targetDelayMs` is the policy's current playout target (the adaptive
 * jitter delay for live/audio, the pre-roll for VOD). Their ratio,
 * `fillRatio`, is the natural input for buffer-based ABR.
 */
export interface BufferHealth {
  frames: number;
  bytes: number;
  groups: number;
  bufferedDurationMs: number;
  targetDelayMs: number;
  hasMediaTiming: boolean;
  underrun: boolean;
  /** bufferedDurationMs / targetDelayMs (0 when the target is 0) */
  fillRatio: number;
}
