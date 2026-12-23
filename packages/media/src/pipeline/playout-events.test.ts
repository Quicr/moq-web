// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Structured PlayoutEvent delivery from the buffer and live policy
 *
 * Port of Kairos `test/test_playout_events.cpp`, driven by a MockTickProvider.
 * Kairos TimingConfig (Interactive: 100 ms latency / 30 ms jitter, 4 active
 * groups, 120 frames per group) maps to `liveConfigFromProfile('Interactive')`
 * plus the buffer caps set explicitly below.
 *
 * Adapted:
 * - "to_string names kinds and reasons": TS kinds / reasons are string
 *   literals already, so the test checks the exported name tables instead.
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, type FrameEntry, type PlayoutBufferConfig } from './playout-buffer';
import { LiveReleasePolicy, liveConfigFromProfile, type LiveReleasePolicyConfig } from './live-release-policy';
import { MockTickProvider } from './tick-provider';
import {
  DROP_REASONS,
  PLAYOUT_EVENT_KINDS,
  type DropReason,
  type PlayoutEvent,
  type PlayoutEventKind,
} from './playout-events';

type Payload = Uint8Array;

/** Kairos `Harness` + `EventLog` */
class Harness {
  readonly clock = new MockTickProvider();
  readonly events: PlayoutEvent[] = [];
  readonly buf: PlayoutBuffer<Payload>;

  constructor(policy: Partial<LiveReleasePolicyConfig> = {}, buffer: Partial<PlayoutBufferConfig<Payload>> = {}) {
    this.buf = new PlayoutBuffer<Payload>(
      new LiveReleasePolicy<Payload>(liveConfigFromProfile('Interactive', policy)),
      { maxGroups: 4, maxFramesPerGroup: 120, ...buffer, tickProvider: this.clock },
    );
    this.buf.setEventSink((e) => this.events.push({ ...e }));
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  add(gid: number, oid: number, key: boolean, tsUs?: number, bytes = 1): boolean {
    return this.buf.addFrame({
      groupId: gid,
      objectId: oid,
      data: new Uint8Array(bytes).fill(oid & 0xff),
      isKeyframe: key,
      locTimestamp: tsUs,
    });
  }

  pull(max = 100): FrameEntry<Payload>[] {
    return this.buf.getReadyFrames(max);
  }

  count(kind: PlayoutEventKind, reason?: DropReason): number {
    return this.events.filter((e) => e.kind === kind && (reason === undefined || e.reason === reason)).length;
  }

  first(kind: PlayoutEventKind): PlayoutEvent | undefined {
    return this.events.find((e) => e.kind === kind);
  }

  last(kind: PlayoutEventKind): PlayoutEvent | undefined {
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i].kind === kind) return this.events[i];
    }
    return undefined;
  }
}

const oids = (v: FrameEntry<Payload>[]): number[] => v.map((f) => f.objectId);

describe('PlayoutEvents - ingress', () => {
  it('duplicate, group-full and late frames raise FrameDropped with a reason', () => {
    const h = new Harness({}, { maxFramesPerGroup: 2 });

    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 0, true)).toBe(false);
    expect(h.count('FrameDropped', 'Duplicate')).toBe(1);

    expect(h.add(0, 1, false)).toBe(true);
    expect(h.add(0, 2, false)).toBe(false);
    expect(h.count('FrameDropped', 'GroupFull')).toBe(1);

    h.buf.skipGroup(5);
    expect(h.add(5, 0, true)).toBe(false);
    const late = h.last('FrameDropped');
    expect(late).toBeDefined();
    expect(late!.reason).toBe('LateArrival');
    expect(late!.groupId).toBe(5);
    expect(late!.firstObjectId).toBe(0);
    expect(late!.count).toBe(1);
  });

  it('events carry the buffer clock time', () => {
    const h = new Harness();
    h.advance(123);
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 0, true)).toBe(false);
    expect(h.events).toHaveLength(1);
    expect(h.events[0].at).toBe(h.clock.now());
  });

  it('no callback installed: rejections still counted, nothing breaks', () => {
    const buf = new PlayoutBuffer<Payload>(
      new LiveReleasePolicy<Payload>(liveConfigFromProfile('Interactive')),
      { maxGroups: 4, maxFramesPerGroup: 120, tickProvider: new MockTickProvider() },
    );
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(true);
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(false);
    expect(buf.getStats().droppedLateFrames).toBe(1);
    expect(buf.hasEventSink()).toBe(false);
  });
});

describe('PlayoutEvents - group drops', () => {
  it('skipGroup on an unseen group reports an empty, open-ended drop', () => {
    const h = new Harness();
    h.buf.skipGroup(7);
    const e = h.first('GroupDropped');
    expect(e).toBeDefined();
    expect(e!.reason).toBe('TransportUnavailable');
    expect(e!.groupId).toBe(7);
    expect(e!.count).toBe(0);
    expect(e!.lastObjectId).toBe(-1);
  });

  it('skipGroup on a buffered group discards and reports its frames', () => {
    const h = new Harness();
    expect(h.add(3, 0, true, undefined, 100)).toBe(true);
    expect(h.add(3, 1, false, undefined, 50)).toBe(true);
    expect(h.buf.getBufferedBytes()).toBe(150);

    h.buf.skipGroup(3);
    const e = h.first('GroupDropped');
    expect(e).toBeDefined();
    expect(e!.count).toBe(2);
    expect(e!.firstObjectId).toBe(0);
    expect(h.buf.getBufferedBytes()).toBe(0);
    expect(h.buf.getGroup(3)!.frames.size).toBe(0);
  });

  it('expired active group without a keyframe resyncs to the next keyframe group', () => {
    const h = new Harness();
    expect(h.add(0, 1, false, 5_000)).toBe(true); // object 0 (keyframe) never arrives
    expect(h.add(1, 0, true, 40_000)).toBe(true);
    expect(h.add(1, 1, false)).toBe(true);
    expect(h.add(1, 2, false)).toBe(true);

    h.advance(110);
    h.pull();
    const e = h.first('GroupDropped');
    expect(e).toBeDefined();
    expect(e!.groupId).toBe(0);
    expect(e!.reason).toBe('KeyframeResync');
    expect(e!.count).toBe(1);
    expect(e!.mediaTimeUs).toBe(5_000);
    expect(h.buf.getActiveGroupId()).toBe(1);
  });

  it('skip-to-latest reports SkipToLatest', () => {
    const h = new Harness({ skipToLatestGroup: true, skipGraceFrames: 3 });
    expect(h.add(0, 0, true)).toBe(true);
    h.advance(40);
    expect(h.pull()).toHaveLength(1);

    expect(h.add(1, 0, true)).toBe(true);
    expect(h.add(1, 1, false)).toBe(true);
    expect(h.add(1, 2, false)).toBe(true);
    h.advance(40);
    h.pull();
    expect(h.count('GroupDropped', 'SkipToLatest')).toBe(1);
  });
});

describe('PlayoutEvents - gaps and catch-up', () => {
  it('skipped objects are reported once, as one coalesced range', () => {
    const h = new Harness();
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 1, false)).toBe(true);
    expect(h.add(0, 4, false)).toBe(true);

    h.advance(50); // inside 2x jitter of the 100 ms deadline: stop waiting
    const out = h.pull();
    expect(oids(out)).toEqual([0, 1, 4]);
    expect(h.count('ObjectsMissing')).toBe(1);
    const e = h.first('ObjectsMissing')!;
    expect(e.reason).toBe('DeadlinePressure');
    expect(e.groupId).toBe(0);
    expect(e.firstObjectId).toBe(2);
    expect(e.lastObjectId).toBe(3);
    expect(e.count).toBe(2);
  });

  it('a gap is not reported while it can still fill in', () => {
    const h = new Harness();
    expect(h.add(0, 0, true)).toBe(true);
    h.advance(45);
    expect(h.add(0, 2, false)).toBe(true); // object 1 still missing, object 2 not jitter-ready
    h.advance(5);
    expect(oids(h.pull())).toEqual([0]);
    expect(h.count('ObjectsMissing')).toBe(0);

    expect(h.add(0, 1, false)).toBe(true); // the gap fills
    h.advance(35);
    expect(oids(h.pull())).toEqual([1, 2]);
    expect(h.count('ObjectsMissing')).toBe(0);
  });

  it('catch-up batch raises a CatchUp event', () => {
    const h = new Harness();
    for (let i = 0; i < 8; i++) expect(h.add(0, i, i === 0)).toBe(true);
    h.advance(40);
    const out = h.pull(5);
    expect(out).toHaveLength(8);
    const e = h.first('CatchUp');
    expect(e).toBeDefined();
    expect(e!.count).toBe(8);
    expect(e!.firstObjectId).toBe(0);
    expect(e!.lastObjectId).toBe(7);
  });

  it('frames queued downstream count toward the catch-up threshold', () => {
    const h = new Harness();
    for (let i = 0; i < 3; i++) expect(h.add(0, i, i === 0)).toBe(true);
    h.advance(40);
    h.buf.reportDownstreamQueue(4); // 3 ready + 4 in the decoder >= 5
    const out = h.pull(1);
    expect(out).toHaveLength(3);
    expect(h.buf.getStats().catchUpEvents).toBe(1);
    expect(out[0].shouldRender).toBe(false);
    expect(out[2].shouldRender).toBe(true);
  });

  it('SVC catch-up drops are reported per object with SvcLayer', () => {
    const h = new Harness({ svcCatchUpDropThreshold: 2 });
    for (let i = 0; i < 8; i++) {
      expect(h.buf.addFrame({
        groupId: 0,
        objectId: i,
        data: new Uint8Array([1]),
        isKeyframe: i === 0,
        temporalLayerId: i % 4 === 2 ? 2 : 0,
      })).toBe(true);
    }
    h.advance(40);
    const out = h.pull();
    expect(out).toHaveLength(6);
    expect(h.count('ObjectsMissing', 'SvcLayer')).toBe(2);
  });

  it('kind and reason names match Kairos', () => {
    expect(PLAYOUT_EVENT_KINDS).toContain('GroupDropped');
    expect(PLAYOUT_EVENT_KINDS).toContain('EndOfTrack');
    expect(DROP_REASONS).toContain('WaitTimeout');
    expect(DROP_REASONS).toContain('Concealed');
  });
});
