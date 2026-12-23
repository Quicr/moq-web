// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview VodReleasePolicy DVR features: wait timeouts, rebuffering,
 * complete-GOP gating, end of track, clock sync
 *
 * Mirrors Kairos `test/test_vod_dvr.cpp`, driven by a MockTickProvider like
 * the Kairos `Harness` (roomyConfig: 64 groups / 1000 frames per group).
 * Kairos `unpaced(minBuffer)` = `{ minBufferFrames, enablePacing: false }`
 * with Kairos' targetFramerate (30) passed explicitly.
 *
 * Adaptations:
 * - Kairos `policyStats().find("sync_drops")` maps to
 *   `getStats().framesDroppedSync`.
 *
 * Skipped:
 * - "a lower group arriving before output starts takes over": TS VOD starts
 *   at the first keyframe seen and plays strictly in sequence (deliberate),
 *   so a lower group arriving later never takes over.
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, type FrameEntry } from './playout-buffer';
import { VodReleasePolicy, type VodReleasePolicyConfig } from './vod-release-policy';
import { MockTickProvider } from './tick-provider';
import { PlaybackClockBinding, SharedPlaybackClock } from './shared-playback-clock';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

function unpaced(minBuffer = 1): Partial<VodReleasePolicyConfig> {
  return { minBufferFrames: minBuffer, enablePacing: false, targetFramerate: 30 };
}

class VodHarness {
  readonly clock = new MockTickProvider();
  readonly policy: VodReleasePolicy<Uint8Array>;
  readonly buffer: PlayoutBuffer<Uint8Array>;
  readonly events: PlayoutEvent[] = [];

  constructor(config: Partial<VodReleasePolicyConfig>) {
    this.policy = new VodReleasePolicy<Uint8Array>(config);
    this.buffer = new PlayoutBuffer<Uint8Array>(this.policy, {
      tickProvider: this.clock,
      maxGroups: 64,
      maxFramesPerGroup: 1000,
    });
    this.buffer.setEventSink((e) => this.events.push({ ...e }));
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  add(gid: number, oid: number, key: boolean, tsUs?: number): boolean {
    return this.buffer.addFrame({
      groupId: gid,
      objectId: oid,
      data: new Uint8Array(1).fill(oid & 0xff),
      isKeyframe: key,
      locTimestamp: tsUs,
    });
  }

  pull(max = 100): FrameEntry<Uint8Array>[] {
    return this.buffer.getReadyFrames(max);
  }

  count(kind: PlayoutEventKind, reason?: DropReason): number {
    return this.events.filter((e) => e.kind === kind && (reason === undefined || e.reason === reason)).length;
  }

  first(kind: PlayoutEventKind): PlayoutEvent | undefined {
    return this.events.find((e) => e.kind === kind);
  }
}

const oids = (v: FrameEntry<Uint8Array>[]): number[] => v.map((f) => f.objectId);

describe('VodReleasePolicy - wait timeout', () => {
  it('without maxWaitTime a gap blocks forever, silently', () => {
    const h = new VodHarness(unpaced());
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 2, false)).toBe(true);
    expect(oids(h.pull())).toEqual([0]);
    h.advance(10_000);
    expect(h.pull()).toHaveLength(0);
    expect(h.count('GroupDropped')).toBe(0);
    expect(h.count('ObjectsMissing')).toBe(0);
    expect(h.policy.getStats().waitTimeouts).toBe(0);
  });

  it('Group mode abandons the rest of the group and resumes at the next keyframe', () => {
    const h = new VodHarness({ ...unpaced(), maxWaitTimeMs: 100 });
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 1, false)).toBe(true);
    expect(h.add(0, 3, false)).toBe(true); // object 2 evicted at the relay
    expect(h.add(1, 0, true)).toBe(true);
    expect(h.add(1, 1, false)).toBe(true);

    expect(oids(h.pull())).toEqual([0, 1]);
    h.advance(60);
    expect(h.pull()).toHaveLength(0);
    h.advance(50);
    const out = h.pull();
    expect(oids(out)).toEqual([0, 1]); // group 1, same call
    expect(out.every((f) => f.groupId === 1)).toBe(true);
    expect(h.buffer.getActiveGroupId()).toBe(1);
    expect(h.policy.getStats().waitTimeouts).toBe(1);

    const e = h.first('GroupDropped');
    expect(e).toBeDefined();
    expect(e!.reason).toBe('WaitTimeout');
    expect(e!.groupId).toBe(0);
    expect(e!.firstObjectId).toBe(2);
    expect(e!.count).toBe(1); // object 3 discarded with the group
    expect(h.count('Underrun')).toBe(1); // the 60 ms stall
  });

  it('Object mode skips just the missing object', () => {
    const h = new VodHarness({ ...unpaced(), maxWaitTimeMs: 100, gapSkipMode: 'object' });
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 1, false)).toBe(true);
    expect(h.add(0, 3, false)).toBe(true);
    expect(oids(h.pull())).toEqual([0, 1]); // block on 2 starts the wait
    h.advance(99);
    expect(h.pull()).toHaveLength(0);
    h.advance(1);
    expect(oids(h.pull())).toEqual([3]);
    const e = h.first('ObjectsMissing');
    expect(e).toBeDefined();
    expect(e!.reason).toBe('WaitTimeout');
    expect(e!.firstObjectId).toBe(2);
    expect(e!.lastObjectId).toBe(2);
  });

  it('maxWaitTime of zero skips gaps immediately', () => {
    const h = new VodHarness({ ...unpaced(), maxWaitTimeMs: 0, gapSkipMode: 'object' });
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 2, false)).toBe(true);
    expect(oids(h.pull())).toEqual([0, 2]);
  });

  it('a gap that fills before the timeout is released normally', () => {
    const h = new VodHarness({ ...unpaced(), maxWaitTimeMs: 100 });
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 2, false)).toBe(true);
    h.pull();
    h.advance(90);
    h.pull();
    expect(h.add(0, 1, false)).toBe(true);
    h.advance(20);
    expect(oids(h.pull())).toEqual([1, 2]);
    expect(h.policy.getStats().waitTimeouts).toBe(0);
  });

  it('time spent paused does not count toward the wait', () => {
    const h = new VodHarness({ ...unpaced(), maxWaitTimeMs: 100 });
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 2, false)).toBe(true);
    h.pull();
    h.advance(50);
    h.pull();
    h.policy.pause();
    h.advance(1000);
    h.policy.resume();
    h.pull();
    h.advance(60);
    expect(h.pull()).toHaveLength(0);
    expect(h.policy.getStats().waitTimeouts).toBe(0);
  });
});

describe('VodReleasePolicy - rebuffer and underrun', () => {
  it('underrun with rebufferThreshold re-enters pre-buffering', () => {
    const h = new VodHarness({ ...unpaced(4), rebufferThreshold: 1 });
    for (let i = 0; i < 4; i++) expect(h.add(0, i, i === 0)).toBe(true);
    expect(h.pull()).toHaveLength(4);
    expect(h.pull()).toHaveLength(0);
    expect(h.policy.getPhase()).toBe('buffering');
    expect(h.policy.getStats().rebuffers).toBe(1);
    expect(h.count('Underrun')).toBe(1);

    expect(h.add(0, 4, false)).toBe(true);
    expect(h.add(0, 5, false)).toBe(true);
    expect(h.pull()).toHaveLength(0); // below minBufferFrames
    expect(h.add(0, 6, false)).toBe(true);
    expect(h.add(0, 7, false)).toBe(true);
    expect(h.pull()).toHaveLength(4);
    expect(h.count('Resumed')).toBe(1);
    expect(h.buffer.getStats().underruns).toBe(1);
  });

  it('without rebuffering an underrun is reported once and play continues', () => {
    const h = new VodHarness(unpaced(1));
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.pull()).toHaveLength(1);
    expect(h.pull()).toHaveLength(0);
    expect(h.pull()).toHaveLength(0);
    expect(h.count('Underrun')).toBe(1);
    expect(h.policy.getPhase()).toBe('playing');
    expect(h.add(0, 1, false)).toBe(true);
    expect(h.pull()).toHaveLength(1);
    expect(h.count('Resumed')).toBe(1);
  });
});

describe('VodReleasePolicy - GOP gating, end of track, ordering', () => {
  it('waitForCompleteGop holds a group until END_OF_GROUP', () => {
    const h = new VodHarness({ ...unpaced(), waitForCompleteGop: true });
    for (let i = 0; i < 3; i++) expect(h.add(0, i, i === 0)).toBe(true);
    expect(h.pull()).toHaveLength(0);
    h.buffer.markGroupComplete(0);
    expect(h.pull()).toHaveLength(3);
  });

  it('waitForCompleteGop opens when a later group starts', () => {
    const h = new VodHarness({ ...unpaced(), waitForCompleteGop: true });
    for (let i = 0; i < 3; i++) expect(h.add(0, i, i === 0)).toBe(true);
    expect(h.pull()).toHaveLength(0);
    expect(h.add(1, 0, true)).toBe(true);
    expect(h.pull()).toHaveLength(3);
  });

  it('endGroupId ends playback with EndOfTrack instead of an underrun', () => {
    const h = new VodHarness({ ...unpaced(), endGroupId: 1 });
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 1, false)).toBe(true);
    h.buffer.markGroupComplete(0);
    expect(h.add(1, 0, true)).toBe(true);
    h.buffer.markGroupComplete(1);
    expect(h.pull()).toHaveLength(2); // one group per call
    expect(h.policy.getPhase()).toBe('playing');
    expect(h.pull()).toHaveLength(1);
    expect(h.policy.getPhase()).toBe('ended');
    expect(h.count('EndOfTrack')).toBe(1);
    expect(h.pull()).toHaveLength(0);
    expect(h.count('Underrun')).toBe(0);
    h.policy.pause();
    expect(h.policy.getPhase()).toBe('ended');
  });

  it('a short final segment starts without reaching minBufferFrames', () => {
    const h = new VodHarness({ ...unpaced(30), endGroupId: 0 });
    for (let i = 0; i < 3; i++) expect(h.add(0, i, i === 0)).toBe(true);
    expect(h.pull()).toHaveLength(0);
    h.buffer.markGroupComplete(0);
    expect(h.pull()).toHaveLength(3);
  });

  it('targetDelay is the pre-roll duration', () => {
    const p = new VodReleasePolicy<Uint8Array>({ minBufferFrames: 15, targetFramerate: 30 });
    expect(p.targetDelayMs()).toBe(500);
  });
});

describe('VodReleasePolicy - playback clock', () => {
  it('VOD master advances the clock; VOD slave follows it', () => {
    const clock = new SharedPlaybackClock(7, { maxAheadMs: 50, maxBehindMs: 50 });
    const video = new VodHarness(unpaced());
    const audio = new VodHarness(unpaced());
    expect(video.buffer.attachClock(PlaybackClockBinding.master(clock.asMaster()))).toBe(true);
    expect(audio.buffer.attachClock(PlaybackClockBinding.slave(clock.asSlave(), 'discard'))).toBe(true);

    // Video at media 1000 ms.
    expect(video.add(0, 0, true, 1_000_000)).toBe(true);
    expect(video.pull()).toHaveLength(1);
    expect(clock.getMasterTime()).toBe(1000);

    // Audio: 800 ms (behind → discard), 1000 ms (release), 1300 ms (ahead → hold).
    expect(audio.add(0, 0, true, 800_000)).toBe(true);
    expect(audio.add(0, 1, true, 1_000_000)).toBe(true);
    expect(audio.add(0, 2, true, 1_300_000)).toBe(true);
    const out = audio.pull();
    expect(out).toHaveLength(1);
    expect(out[0].mediaTimeUs).toBe(1_000_000);
    expect(audio.count('ObjectsMissing', 'SyncBehind')).toBe(1);
    expect(audio.count('Underrun')).toBe(0); // held, not starved

    expect(video.add(0, 1, false, 1_280_000)).toBe(true);
    expect(video.pull()).toHaveLength(1);
    expect(audio.pull()).toHaveLength(1);
  });

  it('DecodeOnly slave releases behind-frames with shouldRender=false', () => {
    const clock = new SharedPlaybackClock(1, { maxAheadMs: 50, maxBehindMs: 50 });
    clock.updateMasterTime(1000);
    const h = new VodHarness(unpaced());
    expect(h.buffer.attachClock(PlaybackClockBinding.slave(clock.asSlave()))).toBe(true);
    expect(h.add(0, 0, true, 500_000)).toBe(true);
    const out = h.pull();
    expect(out).toHaveLength(1);
    expect(out[0].shouldRender).toBe(false);
    expect(h.policy.getStats().framesDroppedSync).toBe(1);
  });
});
