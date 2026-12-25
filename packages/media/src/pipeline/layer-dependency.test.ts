// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Cross-track spatial-layer dependencies: LayerProgress verdicts
 * and S0 / S1 track pairs (K-SVC and full SVC)
 *
 * Mirrors Kairos `test/test_layer_dependency.cpp`, each track a PlayoutBuffer
 * on its own MockTickProvider.
 *
 * Adaptations:
 * - `LayerDependencyMode::Keyframe / EveryFrame` → 'keyframe' / 'every-frame';
 *   `DependencyVerdict::Ready / Wait / Lost` → 'ready' / 'wait' / 'lost';
 *   `std::nullopt` media time → undefined; `std::shared_ptr<LayerProgress>`
 *   → a plain LayerProgress reference, `nullptr` → null.
 * - `kInvalidGroupId` → -1 (and NaN, also ignored by the writer side).
 * - `trackConfig()` → LiveReleasePolicy from `liveConfigFromProfile
 *   ('Interactive', { maxLatency: 500, jitterDelay: 0, enableCatchUp: false })`
 *   on a buffer with the `roomyConfig()` caps (64 groups, 1000 frames).
 * - `policyStats().find("dependency_holds" | "dependency_lost_groups")` →
 *   `getStats().dependencyHolds` / `.dependencyLostGroups`; adaptive
 *   `mode()` → `getDetectedMode()`.
 *
 * Skipped:
 * - "a moved buffer keeps publishing and depending": C++ move semantics have
 *   no TS counterpart (a buffer is a reference; nothing is moved).
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, type FrameEntry, type PlayoutBufferConfig } from './playout-buffer';
import type { ReleasePolicy } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile } from './live-release-policy';
import { VodReleasePolicy } from './vod-release-policy';
import { AdaptiveReleasePolicy } from './adaptive-release-policy';
import { LayerProgress, type LayerDependencyMode } from './layer-dependency';
import { MockTickProvider } from './tick-provider';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

type Payload = Uint8Array;

const KEY: LayerDependencyMode = 'keyframe';
const EVERY: LayerDependencyMode = 'every-frame';

/** Kairos `roomyConfig()` caps */
const ROOMY = { maxGroups: 64, maxFramesPerGroup: 1000 };

const trackPolicy = (): LiveReleasePolicy<Payload> =>
  new LiveReleasePolicy<Payload>(liveConfigFromProfile('Interactive', { maxLatency: 500, jitterDelay: 0, enableCatchUp: false }));

class Harness<P extends ReleasePolicy<Payload> = ReleasePolicy<Payload>> {
  readonly clock = new MockTickProvider();
  readonly events: PlayoutEvent[] = [];
  readonly buf: PlayoutBuffer<Payload>;

  constructor(readonly policy: P, buffer: Partial<PlayoutBufferConfig<Payload>> = {}) {
    this.buf = new PlayoutBuffer<Payload>(policy, { ...ROOMY, ...buffer, tickProvider: this.clock });
    this.buf.setEventSink((e) => this.events.push({ ...e }));
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  add(gid: number, oid: number, key: boolean): boolean {
    return this.buf.addFrame({ groupId: gid, objectId: oid, data: new Uint8Array([oid & 0xff]), isKeyframe: key });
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
}

/** One spatial-layer track: a live buffer with its own mock clock. */
class Track extends Harness<LiveReleasePolicy<Payload>> {
  constructor() {
    super(trackPolicy());
  }

  frame(gid: number, oid: number, tsUs: number): boolean {
    return this.buf.addFrame({ groupId: gid, objectId: oid, data: new Uint8Array([1]), isKeyframe: oid === 0, locTimestamp: tsUs });
  }
}

const oids = (v: FrameEntry<Payload>[]): number[] => v.map((f) => f.objectId);

describe('LayerProgress', () => {
  it('Keyframe mode: wait, then ready once the reference keyframe is out', () => {
    const p = new LayerProgress();
    expect(p.verdict(5, undefined, KEY)).toBe('wait');
    p.onReleased(5, /* key */ true, 0);
    expect(p.verdict(5, undefined, KEY)).toBe('ready');
    expect(p.verdict(5, 1_000_000, KEY)).toBe('ready');
  });

  it('a group the reference passed without its keyframe is lost', () => {
    const p = new LayerProgress();
    p.onReleased(5, true, 0);
    expect(p.verdict(4, undefined, KEY)).toBe('lost');
    expect(p.verdict(6, undefined, KEY)).toBe('wait');
    p.onGroupFinished(6); // finished without ever releasing a keyframe
    expect(p.verdict(6, undefined, KEY)).toBe('lost');
  });

  it('a dropped reference group is lost unless its keyframe already went out (K-SVC)', () => {
    const p = new LayerProgress();
    p.onGroupDropped(3);
    expect(p.verdict(3, undefined, KEY)).toBe('lost');
    p.onReleased(4, true, 0);
    p.onGroupDropped(4); // dropped mid-group: S1 predicts only from S1 after the key
    expect(p.verdict(4, 10_000, KEY)).toBe('ready');
    expect(p.verdict(4, 10_000, EVERY)).toBe('lost');
  });

  it('EveryFrame mode matches by media time and stops at the first loss', () => {
    const p = new LayerProgress();
    p.onReleased(5, true, 0);
    expect(p.verdict(5, 0, EVERY)).toBe('ready');
    expect(p.verdict(5, 33_000, EVERY)).toBe('wait');
    p.onReleased(5, false, 33_000);
    expect(p.verdict(5, 33_000, EVERY)).toBe('ready');
    p.onObjectsMissing(5);
    expect(p.verdict(5, 33_000, EVERY)).toBe('ready');
    expect(p.verdict(5, 66_000, EVERY)).toBe('lost');
    p.onReleased(5, false, 99_000); // later reference frames do not heal the chain
    expect(p.verdict(5, 99_000, EVERY)).toBe('lost');
  });

  it('EveryFrame without media time falls back to the group keyframe', () => {
    const p = new LayerProgress();
    p.onReleased(2, true, undefined);
    expect(p.verdict(2, undefined, EVERY)).toBe('ready');
  });

  it('a finished reference group releases every later instant of it', () => {
    const p = new LayerProgress();
    p.onReleased(1, true, 0);
    p.onReleased(1, false, 33_000);
    expect(p.verdict(1, 50_000, EVERY)).toBe('wait');
    p.onGroupFinished(1);
    expect(p.verdict(1, 50_000, EVERY)).toBe('ready');
  });

  it('a seek drops history and resolves everything below the target', () => {
    const p = new LayerProgress();
    p.onReleased(3, true, 0);
    p.onSeek(10);
    expect(p.verdict(3, undefined, KEY)).toBe('lost');
    expect(p.verdict(10, undefined, KEY)).toBe('wait');
    expect(p.resolvedBelow()).toBe(10);
    p.reset();
    expect(p.resolvedBelow()).toBe(0);
    expect(p.verdict(3, undefined, KEY)).toBe('wait');
  });

  it('history older than HISTORY groups is reported lost', () => {
    const p = new LayerProgress();
    for (let g = 0; g < LayerProgress.HISTORY + 8; g++) p.onReleased(g, true, 0);
    expect(p.verdict(0, undefined, KEY)).toBe('lost');
    expect(p.verdict(LayerProgress.HISTORY + 7, undefined, KEY)).toBe('ready');
  });

  it('the invalid group id never resolves the whole range', () => {
    const p = new LayerProgress();
    p.onGroupFinished(-1);
    p.onGroupFinished(Number.NaN);
    p.onGroupDropped(-1);
    expect(p.resolvedBelow()).toBe(0);
  });
});

describe('Layer dependency - track pairs', () => {
  it('K-SVC: S1 holds until S0 releases the group keyframe', () => {
    const s0 = new Track();
    const s1 = new Track();
    const progress = new LayerProgress();
    s0.buf.publishProgress(progress);
    expect(s1.buf.dependOn(progress, KEY)).toBe(true);

    expect(s1.frame(0, 0, 0)).toBe(true);
    expect(s1.frame(0, 1, 33_000)).toBe(true);
    expect(s1.pull().length).toBe(0);
    expect(s1.policy.getStats().dependencyHolds).toBeGreaterThanOrEqual(1);

    expect(s0.frame(0, 0, 0)).toBe(true);
    expect(oids(s0.pull())).toEqual([0]);
    expect(oids(s1.pull())).toEqual([0, 1]);
    expect(s1.count('GroupDropped')).toBe(0);
  });

  it('K-SVC: S0 losing the group makes the whole S1 group undecodable', () => {
    const s0 = new Track();
    const s1 = new Track();
    const progress = new LayerProgress();
    s0.buf.publishProgress(progress);
    expect(s1.buf.dependOn(progress)).toBe(true);

    for (let o = 0; o < 3; o++) expect(s1.frame(0, o, o * 33_000)).toBe(true);
    expect(s1.frame(1, 0, 100_000)).toBe(true);
    s0.buf.skipGroup(0); // relay says S0 group 0 is gone
    expect(s0.frame(1, 0, 100_000)).toBe(true);
    expect(oids(s0.pull())).toEqual([0]);

    let out = s1.pull();
    if (out.length === 0) out = s1.pull();
    expect(out.length).toBe(1);
    expect(s1.buf.getActiveGroupId()).toBe(1);
    const drop = s1.first('GroupDropped');
    expect(drop).toBeDefined();
    expect(drop!.groupId).toBe(0);
    expect(drop!.reason).toBe('ReferenceLost');
    expect(drop!.count).toBe(3);
    expect(s1.policy.getStats().dependencyLostGroups).toBe(1);
  });

  it('K-SVC: S1 frames after the keyframe survive later S0 losses', () => {
    const s0 = new Track();
    const s1 = new Track();
    const progress = new LayerProgress();
    s0.buf.publishProgress(progress);
    expect(s1.buf.dependOn(progress, KEY)).toBe(true);
    expect(s0.frame(0, 0, 0)).toBe(true);
    expect(s0.pull().length).toBe(1);
    s0.buf.skipGroup(0); // rest of S0 group 0 gone
    for (let o = 0; o < 3; o++) expect(s1.frame(0, o, o * 33_000)).toBe(true);
    expect(oids(s1.pull())).toEqual([0, 1, 2]);
  });

  it('full SVC: each S1 frame waits for the S0 frame of the same instant', () => {
    const s0 = new Track();
    const s1 = new Track();
    const progress = new LayerProgress();
    s0.buf.publishProgress(progress);
    expect(s1.buf.dependOn(progress, EVERY)).toBe(true);

    for (let o = 0; o < 3; o++) expect(s1.frame(0, o, o * 33_000)).toBe(true);
    expect(s0.frame(0, 0, 0)).toBe(true);
    expect(s0.frame(0, 1, 33_000)).toBe(true);
    expect(s0.pull().length).toBe(2);
    expect(oids(s1.pull())).toEqual([0, 1]); // frame 2 waits for S0 t=66ms
    expect(s0.frame(0, 2, 66_000)).toBe(true);
    expect(s0.pull().length).toBe(1);
    expect(oids(s1.pull())).toEqual([2]);
  });

  it('full SVC: an S0 gap breaks S1 from that instant to the group end', () => {
    const s0 = new Harness(trackPolicy(), { subgroupsPerGroup: 1 });
    const s1 = new Track();
    const progress = new LayerProgress();
    s0.buf.publishProgress(progress);
    expect(s1.buf.dependOn(progress, EVERY)).toBe(true);

    const s0frame = (o: number): boolean => s0.buf.addFrame({
      groupId: 0, objectId: o, data: new Uint8Array([1]), isKeyframe: o === 0, locTimestamp: o * 33_000, subgroupId: 0,
    });
    expect(s0frame(0)).toBe(true);
    expect(s0frame(1)).toBe(true);
    expect(s0frame(3)).toBe(true); // 2 was never sent on the only subgroup
    expect(oids(s0.pull())).toEqual([0, 1, 3]);
    expect(s0.count('ObjectsMissing')).toBe(1);

    for (let o = 0; o < 4; o++) expect(s1.frame(0, o, o * 33_000)).toBe(true);
    expect(s1.frame(1, 0, 200_000)).toBe(true);
    expect(oids(s1.pull())).toEqual([0, 1]);
    const drop = s1.first('GroupDropped');
    expect(drop).toBeDefined();
    expect(drop!.reason).toBe('ReferenceLost');
    expect(drop!.count).toBe(2);
  });

  it('chains compose: S2 waits on S1, which waits on S0', () => {
    const s0 = new Track();
    const s1 = new Track();
    const s2 = new Track();
    const p0 = new LayerProgress();
    const p1 = new LayerProgress();
    s0.buf.publishProgress(p0);
    s1.buf.publishProgress(p1);
    expect(s1.buf.dependOn(p0)).toBe(true);
    expect(s2.buf.dependOn(p1)).toBe(true);

    expect(s2.frame(0, 0, 0)).toBe(true);
    expect(s1.frame(0, 0, 0)).toBe(true);
    expect(s1.pull().length).toBe(0);
    expect(s2.pull().length).toBe(0);
    expect(s0.frame(0, 0, 0)).toBe(true);
    expect(s0.pull().length).toBe(1);
    expect(s1.pull().length).toBe(1);
    expect(s2.pull().length).toBe(1);
  });

  it('a track cannot depend on its own progress', () => {
    const s0 = new Track();
    const p = new LayerProgress();
    s0.buf.publishProgress(p);
    expect(s0.buf.dependOn(p)).toBe(false);
    expect(s0.buf.hasLayerDependency()).toBe(false);
    expect(s0.buf.dependOn(null)).toBe(true);
    expect(s0.buf.dependencyVerdict(0, undefined)).toBe('ready');
  });

  it("the reference track's seek resolves the dependent's older groups as lost", () => {
    const s0 = new Track();
    const s1 = new Track();
    const progress = new LayerProgress();
    s0.buf.publishProgress(progress);
    expect(s1.buf.dependOn(progress)).toBe(true);
    expect(s1.frame(2, 0, 0)).toBe(true);
    expect(s0.frame(5, 0, 0)).toBe(true);
    s0.buf.seekTo(5);
    expect(s1.pull().length).toBe(0);
    expect(s1.count('GroupDropped', 'ReferenceLost')).toBe(1);
  });

  it('removing the dependency releases held frames', () => {
    const s1 = new Track();
    const progress = new LayerProgress();
    expect(s1.buf.dependOn(progress)).toBe(true);
    expect(s1.frame(0, 0, 0)).toBe(true);
    expect(s1.pull().length).toBe(0);
    expect(s1.buf.dependOn(null)).toBe(true);
    expect(s1.pull().length).toBe(1);
  });

  it('a VOD dependent track holds without reporting an underrun', () => {
    const s1 = new Harness(new VodReleasePolicy<Payload>({ minBufferFrames: 1, enablePacing: false }));
    const progress = new LayerProgress();
    expect(s1.buf.dependOn(progress)).toBe(true);
    expect(s1.add(0, 0, true)).toBe(true);
    expect(s1.pull().length).toBe(0);
    expect(s1.pull().length).toBe(0);
    expect(s1.count('Underrun')).toBe(0);
    expect(s1.policy.getStats().dependencyHolds).toBeGreaterThanOrEqual(1);
    progress.onReleased(0, true, undefined);
    expect(s1.pull().length).toBe(1);
    progress.onGroupDropped(1);
    expect(s1.add(1, 0, true)).toBe(true);
    expect(s1.pull().length).toBe(0); // finishes group 0, then reaches group 1
    expect(s1.pull().length).toBe(0);
    expect(s1.count('GroupDropped', 'ReferenceLost')).toBe(1);
  });

  it('an adaptive dependent track holds and abandons too', () => {
    const s1 = new Harness(new AdaptiveReleasePolicy<Payload>({ initialBufferFrames: 3 }));
    const progress = new LayerProgress();
    expect(s1.buf.dependOn(progress)).toBe(true);
    for (let o = 0; o < 4; o++) expect(s1.add(0, o, o === 0)).toBe(true);
    s1.advance(100);
    expect(s1.pull().length).toBe(0);
    // held by the dependency, not pre-roll
    expect(s1.policy.getDetectedMode()).not.toBe('buffering');
    progress.onGroupDropped(0);
    s1.pull();
    expect(s1.count('GroupDropped', 'ReferenceLost')).toBe(1);
  });

  it('adaptive: a final gap followed by a dependency hold is reported once', () => {
    const s1 = new Harness(
      new AdaptiveReleasePolicy<Payload>({ initialBufferFrames: 3, vodOutOfOrderGroupsThreshold: 0 }), // force the VOD branch
      { subgroupsPerGroup: 1 },
    );
    const progress = new LayerProgress();
    expect(s1.buf.dependOn(progress, EVERY)).toBe(true);
    for (const o of [0, 1, 3, 4]) {
      expect(s1.buf.addFrame({
        groupId: 0, objectId: o, data: new Uint8Array([1]), isKeyframe: o === 0, locTimestamp: o * 33_000, subgroupId: 0,
      })).toBe(true);
    }
    progress.onReleased(0, true, 0);
    progress.onReleased(0, false, 33_000); // S0 through t=33ms: frame 3 must wait
    s1.advance(100);
    s1.pull();
    expect(s1.policy.getDetectedMode()).toBe('vod');
    s1.pull();
    s1.pull();
    expect(s1.count('ObjectsMissing')).toBe(1);
    progress.onReleased(0, false, 200_000);
    expect(oids(s1.pull())).toEqual([3, 4]);
    expect(s1.count('ObjectsMissing')).toBe(1);
  });
});
