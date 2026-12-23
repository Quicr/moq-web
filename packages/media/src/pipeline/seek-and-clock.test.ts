// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview PlayoutBuffer.seekTo / seekToLatestKeyframe and policy clock binding
 *
 * Mirrors Kairos `test/test_seek_and_clock.cpp` plus the binding-related
 * cases of `test/test_shared_playback_clock.cpp` (role-bound views,
 * audio-master topology, registry bindRoles). Driven by a MockTickProvider
 * like the Kairos `Harness`. Kairos `liveCfg()` (LowLatencyLive,
 * maxActiveGroups 16) maps to `liveConfigFromProfile('LowLatencyLive')`
 * with buffer maxGroups 16 / maxFramesPerGroup 120 (Kairos TimingConfig
 * default).
 *
 * Adaptations:
 * - Kairos `hasGroup(id)` → `getGroup(id) !== undefined`; `seekFloor()` →
 *   `getSeekFloor()`; `kInvalidGroupId` → -1;
 *   `policyStats().find("sync_holds")` → `getStats().syncHolds`.
 * - "the default onSeek of a custom policy resets it": the probe implements
 *   the `ReleasePolicy` interface directly without `onSeek` /
 *   `attachClock` / `targetDelayMs`.
 *
 * Skipped:
 * - "binding roles and validity": the `MasterView<SharedPlaybackClock>{}`
 *   (default-constructed, invalid view) assertion — TS views always wrap a
 *   clock. The rest of the case is mirrored.
 * - test_shared_playback_clock.cpp "Default-constructed views are no-ops":
 *   same reason (no default-constructed views in TS).
 * - The non-binding SharedPlaybackClock / PlaybackClockRegistry cases of
 *   test_shared_playback_clock.cpp are out of scope for this suite.
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, type FrameEntry, type GroupState } from './playout-buffer';
import type { ReleasePolicy, ReleasePolicyStats } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile } from './live-release-policy';
import { VodReleasePolicy } from './vod-release-policy';
import { AudioReleasePolicy } from './audio-release-policy';
import { MockTickProvider } from './tick-provider';
import { PlaybackClockBinding, PlaybackClockRegistry, SharedPlaybackClock } from './shared-playback-clock';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

class Harness<P extends ReleasePolicy<Uint8Array>> {
  readonly clock = new MockTickProvider();
  readonly buffer: PlayoutBuffer<Uint8Array>;
  readonly events: PlayoutEvent[] = [];

  constructor(readonly policy: P, maxGroups: number, maxFramesPerGroup: number) {
    this.buffer = new PlayoutBuffer<Uint8Array>(policy, { tickProvider: this.clock, maxGroups, maxFramesPerGroup });
    this.buffer.setEventSink((e) => this.events.push({ ...e }));
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  add(gid: number, oid: number, key: boolean, tsUs?: number, bytes = 1): boolean {
    return this.buffer.addFrame({
      groupId: gid,
      objectId: oid,
      data: new Uint8Array(bytes).fill(oid & 0xff),
      isKeyframe: key,
      locTimestamp: tsUs,
    });
  }

  pull(max = 100): FrameEntry<Uint8Array>[] {
    return this.buffer.getReadyFrames(max);
  }

  hasGroup(gid: number): boolean {
    return this.buffer.getGroup(gid) !== undefined;
  }

  count(kind: PlayoutEventKind, reason?: DropReason): number {
    return this.events.filter((e) => e.kind === kind && (reason === undefined || e.reason === reason)).length;
  }

  first(kind: PlayoutEventKind): PlayoutEvent | undefined {
    return this.events.find((e) => e.kind === kind);
  }
}

function liveHarness(): Harness<LiveReleasePolicy<Uint8Array>> {
  return new Harness(new LiveReleasePolicy<Uint8Array>(liveConfigFromProfile('LowLatencyLive')), 16, 120);
}

const oids = (v: FrameEntry<Uint8Array>[]): number[] => v.map((f) => f.objectId);

describe('Seek', () => {
  it('seekTo discards lower groups, installs a floor and activates the target', () => {
    const h = liveHarness();
    for (let g = 0; g < 4; g++) {
      expect(h.add(g, 0, true, undefined, 10)).toBe(true);
      expect(h.add(g, 1, false, undefined, 10)).toBe(true);
    }
    h.buffer.seekTo(2);
    expect(h.hasGroup(0)).toBe(false);
    expect(h.hasGroup(1)).toBe(false);
    expect(h.buffer.getActiveGroupId()).toBe(2);
    expect(h.buffer.getSeekFloor()).toBe(2);
    expect(h.buffer.getStats().seeks).toBe(1);
    expect(h.buffer.getBufferedBytes()).toBe(40);
    expect(h.buffer.getBufferedBytes()).toBe(h.buffer.recomputeBufferedBytes());

    const e = h.first('Seeked');
    expect(e).toBeDefined();
    expect(e!.groupId).toBe(2);
    expect(e!.count).toBe(4);

    // In-flight frames from before the seek are refused.
    expect(h.add(1, 2, false)).toBe(false);
    expect(h.count('FrameDropped', 'Seek')).toBe(1);

    h.advance(60);
    const out = h.pull();
    expect(out.length).toBeGreaterThan(0);
    expect(h.buffer.getActiveGroupId()).toBeGreaterThanOrEqual(2);
  });

  it('seeking past everything buffered waits for the target to arrive', () => {
    const h = liveHarness();
    expect(h.add(0, 0, true)).toBe(true);
    h.buffer.seekTo(5);
    expect(h.buffer.getGroupCount()).toBe(0);
    expect(h.buffer.getActiveGroupId()).toBe(-1);
    expect(h.add(5, 0, true)).toBe(true);
    expect(h.buffer.getActiveGroupId()).toBe(5);
    h.advance(60);
    expect(h.pull()).toHaveLength(1);
  });

  it('live output after a seek starts at the keyframe', () => {
    const h = liveHarness();
    h.buffer.seekTo(3);
    expect(h.add(3, 1, false)).toBe(true); // keyframe still in flight
    h.advance(60);
    expect(h.pull()).toHaveLength(0);
    expect(h.add(3, 0, true)).toBe(true);
    h.advance(60);
    expect(oids(h.pull())).toEqual([0, 1]);
  });

  it('seekToLatestKeyframe jumps to the newest group holding object 0', () => {
    const h = liveHarness();
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(1, 0, true)).toBe(true);
    expect(h.add(2, 1, false)).toBe(true); // newest group, keyframe missing
    expect(h.buffer.seekToLatestKeyframe()).toBe(1);
    expect(h.buffer.getActiveGroupId()).toBe(1);
    expect(h.hasGroup(2)).toBe(true);
    expect(h.hasGroup(0)).toBe(false);
  });

  it('seekToLatestKeyframe with no candidate changes nothing', () => {
    const h = liveHarness();
    expect(h.add(4, 2, false)).toBe(true);
    expect(h.buffer.seekToLatestKeyframe()).toBe(-1);
    expect(h.hasGroup(4)).toBe(true);
    expect(h.buffer.getStats().seeks).toBe(0);
  });

  it('VOD re-buffers after a seek', () => {
    const vod = new VodReleasePolicy<Uint8Array>({ minBufferFrames: 3, enablePacing: false, targetFramerate: 30 });
    const h = new Harness(vod, 64, 1000);
    for (let i = 0; i < 3; i++) expect(h.add(0, i, i === 0)).toBe(true);
    expect(h.pull()).toHaveLength(3);
    expect(vod.getPhase()).toBe('playing');

    h.buffer.seekTo(10);
    expect(vod.getPhase()).toBe('buffering');
    expect(h.add(10, 0, true)).toBe(true);
    expect(h.pull()).toHaveLength(0);
    expect(h.add(10, 1, false)).toBe(true);
    expect(h.add(10, 2, false)).toBe(true);
    expect(h.pull()).toHaveLength(3);
  });

  it('reset clears the seek floor', () => {
    const h = liveHarness();
    h.buffer.seekTo(10);
    h.buffer.reset();
    expect(h.buffer.getSeekFloor()).toBe(0);
    expect(h.add(0, 0, true)).toBe(true);
  });

  it('the default onSeek of a custom policy resets it', () => {
    class Probe implements ReleasePolicy<Uint8Array> {
      readonly name = 'probe';
      resets = 0;
      initialize(_buffer: PlayoutBuffer<Uint8Array>): void {}
      onFrameAdded(_frame: FrameEntry<Uint8Array>, _group: GroupState<Uint8Array>): void {}
      onEndOfGroup(_groupId: number, _group: GroupState<Uint8Array>): void {}
      getReadyFrames(_maxFrames: number): FrameEntry<Uint8Array>[] {
        return [];
      }
      tick(_nowMs: number): void {}
      getStats(): ReleasePolicyStats {
        return { policyName: this.name };
      }
      reset(): void {
        this.resets++;
      }
    }
    const probe = new Probe();
    const buf = new PlayoutBuffer<Uint8Array>(probe, {
      tickProvider: new MockTickProvider(),
      maxGroups: 64,
      maxFramesPerGroup: 1000,
    });
    buf.seekTo(3);
    expect(probe.resets).toBe(1);
    expect(buf.attachClock(PlaybackClockBinding.none())).toBe(false);
    expect(buf.bufferHealth().targetDelayMs).toBe(0);
  });
});

describe('PlaybackClockBinding - live policy', () => {
  it('binding roles and validity', () => {
    const clock = new SharedPlaybackClock(1);
    expect(PlaybackClockBinding.none().role).toBe('none');
    expect(PlaybackClockBinding.none().active).toBe(false);
    expect(PlaybackClockBinding.master(clock.asMaster()).role).toBe('master');
    const s = PlaybackClockBinding.slave(clock.asSlave(), 'discard');
    expect(s.role).toBe('slave');
    expect(s.dropAction).toBe('discard');
    expect(PlaybackClockBinding.slave(clock.asSlave()).dropAction).toBe('decode-only');
    expect(PlaybackClockBinding.none().check(123)).toBe('release');
  });

  it('live master advances the clock to the newest released frame', () => {
    const clock = new SharedPlaybackClock(1);
    const h = liveHarness();
    expect(h.buffer.attachClock(PlaybackClockBinding.master(clock.asMaster()))).toBe(true);
    expect(h.add(0, 0, true, 2_000_000)).toBe(true);
    expect(h.add(0, 1, false, 2_033_000)).toBe(true);
    h.advance(60);
    expect(h.pull()).toHaveLength(2);
    expect(clock.getMasterTime()).toBe(2033);
  });

  it('live slave holds frames ahead of the master', () => {
    const clock = new SharedPlaybackClock(1, { maxAheadMs: 40, maxBehindMs: 200 });
    clock.updateMasterTime(1000);
    const h = liveHarness();
    expect(h.buffer.attachClock(PlaybackClockBinding.slave(clock.asSlave()))).toBe(true);
    expect(h.add(0, 0, true, 1_020_000)).toBe(true);
    expect(h.add(0, 1, false, 1_100_000)).toBe(true);
    h.advance(60);
    expect(oids(h.pull())).toEqual([0]);
    clock.updateMasterTime(1080);
    expect(oids(h.pull())).toEqual([1]);
    expect(h.policy.getStats().syncHolds).toBe(1);
  });

  it('live slave decodes-but-hides frames behind the master by default', () => {
    const clock = new SharedPlaybackClock(1, { maxAheadMs: 40, maxBehindMs: 40 });
    clock.updateMasterTime(1000);
    const h = liveHarness();
    expect(h.buffer.attachClock(PlaybackClockBinding.slave(clock.asSlave()))).toBe(true);
    expect(h.add(0, 0, true, 900_000)).toBe(true);
    h.advance(60);
    const out = h.pull();
    expect(out).toHaveLength(1);
    expect(out[0].shouldRender).toBe(false);
  });

  it('live slave with Discard drops behind frames and reports them', () => {
    const clock = new SharedPlaybackClock(1, { maxAheadMs: 40, maxBehindMs: 40 });
    clock.updateMasterTime(1000);
    const h = liveHarness();
    expect(h.buffer.attachClock(PlaybackClockBinding.slave(clock.asSlave(), 'discard'))).toBe(true);
    expect(h.add(0, 0, true, 900_000)).toBe(true);
    expect(h.add(0, 1, false, 1_000_000)).toBe(true);
    h.advance(60);
    expect(oids(h.pull())).toEqual([1]);
    expect(h.count('ObjectsMissing', 'SyncBehind')).toBe(1);
  });

  it('frames without timestamps bypass the clock; detaching restores free run', () => {
    const clock = new SharedPlaybackClock(1, { maxAheadMs: 0, maxBehindMs: 0 });
    clock.updateMasterTime(1000);
    const h = liveHarness();
    expect(h.buffer.attachClock(PlaybackClockBinding.slave(clock.asSlave()))).toBe(true);
    expect(h.add(0, 0, true)).toBe(true); // untimed
    expect(h.add(0, 1, false, 5_000_000)).toBe(true); // far ahead
    h.advance(60);
    expect(oids(h.pull())).toEqual([0]);
    expect(h.buffer.attachClock(PlaybackClockBinding.none())).toBe(true);
    expect(oids(h.pull())).toEqual([1]);
  });

  it('registry wiring: live video master drives an audio slave', () => {
    const registry = new PlaybackClockRegistry({ maxAheadMs: 30, maxBehindMs: 60 });
    const roles = registry.bindRoles(1);

    const video = liveHarness();
    const audio = new Harness(new AudioReleasePolicy<Uint8Array>({ adaptiveJitter: false }), 64, 1000);
    expect(video.buffer.attachClock(PlaybackClockBinding.master(roles.master))).toBe(true);
    expect(audio.buffer.attachClock(PlaybackClockBinding.slave(roles.slave))).toBe(true);

    expect(video.add(0, 0, true, 10_000_000)).toBe(true);
    video.advance(60);
    expect(video.pull()).toHaveLength(1);
    expect(roles.clock.getMasterTime()).toBe(10_000);

    expect(audio.add(0, 0, true, 10_000_000)).toBe(true);
    expect(audio.add(0, 1, true, 10_200_000)).toBe(true); // 200 ms ahead of video
    audio.advance(41);
    const out = audio.pull();
    expect(out).toHaveLength(1);
    expect(out[0].mediaTimeUs).toBe(10_000_000);
  });
});

describe('SharedPlaybackClock - role-bound views', () => {
  it('MasterView.advance / SlaveView.shouldRelease', () => {
    const clock = new SharedPlaybackClock(1);
    const m = clock.asMaster();
    const s = clock.asSlave();

    // Before init: anything releases
    expect(s.shouldRelease(123)).toBe(true);

    m.advance(1000);
    expect(m.masterTime()).toBe(1000);
    expect(s.masterTime()).toBe(1000);

    expect(s.shouldRelease(1000)).toBe(true);
    expect(s.shouldRelease(1040)).toBe(true);
    expect(s.shouldRelease(1060)).toBe(false); // Hold
    expect(s.shouldRelease(100)).toBe(false); // Drop

    const res = s.query(2000);
    expect(res.decision).toBe('hold');
    expect(res.deltaMs).toBe(1000);
  });

  it('Audio-master, video-slave scenario', () => {
    const clock = new SharedPlaybackClock(7);
    const audioMaster = clock.asMaster();
    const videoSlave = clock.asSlave();

    for (let pts = 0; pts <= 100; pts += 10) {
      audioMaster.advance(pts);
    }
    expect(audioMaster.masterTime()).toBe(100);

    expect(videoSlave.shouldRelease(100)).toBe(true);
    expect(videoSlave.shouldRelease(130)).toBe(true);
    expect(videoSlave.query(-500).decision).toBe('drop');
    expect(videoSlave.query(300).decision).toBe('hold');
  });

  it('Registry.bindRoles returns consistent views', () => {
    const reg = new PlaybackClockRegistry();
    const bound = reg.bindRoles(42);
    expect(bound.clock).toBeDefined();

    bound.master.advance(500);
    expect(bound.slave.masterTime()).toBe(500);
    expect(bound.slave.shouldRelease(500)).toBe(true);

    // Second bind returns the same underlying clock
    const bound2 = reg.bindRoles(42);
    expect(bound2.clock).toBe(bound.clock);
    expect(bound2.slave.masterTime()).toBe(500); // sees prior advance
  });
});
