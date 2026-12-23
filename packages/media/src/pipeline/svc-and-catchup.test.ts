// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview SVC layer drops, catch-up finale / discardable frames and
 * PlayoutBuffer.skipGroup
 *
 * Mirrors Kairos `test/test_svc_layers.cpp`, `test/test_svc_spatial.cpp`
 * and `test/test_skip_and_discardable.cpp`, driven through a PlayoutBuffer
 * on a MockTickProvider.
 *
 * Adaptations:
 * - `makeLivePlayoutBuffer(TimingConfig)` maps to a LiveReleasePolicy built
 *   from `liveConfigFromProfile(...)` plus a buffer with the Kairos
 *   TimingConfig caps (maxActiveGroups 4 → maxGroups, maxFramesPerGroup 120);
 *   `roomyConfig()` uses maxGroups 64 / maxFramesPerGroup 1000.
 * - `std::this_thread::sleep_for(d)` (tests built on `makeLivePlayoutBuffer`,
 *   i.e. Kairos' default MonotonicTickProvider whose ticks advance only on
 *   addFrame) maps to `MockTickProvider.setNow(now + d)`, which moves wall
 *   time without ticks. Harness-based tests (test_svc_spatial.cpp) use
 *   `advanceBy`, like Kairos `Harness::advance`. The distinction matters for
 *   skip-to-latest, whose jitter gate is tick-based.
 * - `kSvcDropThresholdDisabled` maps to Infinity.
 * - `getGroupState(id)` / `hasGroup(id)` map to `getGroup(id)`;
 *   `activeGroupId()` to `getActiveGroupId()`; `stats()` to `getStats()`.
 * - `policyStats().find("svc_spatial_drops" | "svc_spatial_drop_active")` map
 *   to `getStats().svcSpatialDrops` / `.svcSpatialDropActive` (boolean).
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, type FrameEntry } from './playout-buffer';
import {
  LiveReleasePolicy,
  liveConfigFromProfile,
  type LatencyProfile,
  type LiveReleasePolicyConfig,
} from './live-release-policy';
import { MockTickProvider } from './tick-provider';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

interface Harness {
  buffer: PlayoutBuffer<Uint8Array>;
  policy: LiveReleasePolicy<Uint8Array>;
  clock: MockTickProvider;
  events: PlayoutEvent[];
}

interface Caps {
  maxGroups: number;
  maxFramesPerGroup: number;
}

/** Kairos TimingConfig default caps */
const DEFAULT_CAPS: Caps = { maxGroups: 4, maxFramesPerGroup: 120 };
/** Kairos roomyConfig() caps */
const ROOMY_CAPS: Caps = { maxGroups: 64, maxFramesPerGroup: 1000 };

function makeHarness(cfg: LiveReleasePolicyConfig, caps: Caps = DEFAULT_CAPS): Harness {
  const clock = new MockTickProvider();
  const policy = new LiveReleasePolicy<Uint8Array>(cfg);
  const buffer = new PlayoutBuffer<Uint8Array>(policy, { tickProvider: clock, ...caps });
  const events: PlayoutEvent[] = [];
  buffer.setEventSink((e) => events.push({ ...e }));
  return { buffer, policy, clock, events };
}

function live(profile: LatencyProfile, overrides: Partial<LiveReleasePolicyConfig> = {}): Harness {
  return makeHarness(liveConfigFromProfile(profile, overrides));
}

function count(h: Harness, kind: PlayoutEventKind, reason?: DropReason): number {
  return h.events.filter((e) => e.kind === kind && (reason === undefined || e.reason === reason)).length;
}

function push(h: Harness, gid: number, oid: number, key: boolean): boolean {
  return h.buffer.addFrame({ groupId: gid, objectId: oid, data: new Uint8Array([oid & 0xff]), isKeyframe: key });
}

function pushWithLayer(h: Harness, gid: number, oid: number, key: boolean, tLayer: number, sLayer = 0): boolean {
  return h.buffer.addFrame({
    groupId: gid,
    objectId: oid,
    data: new Uint8Array([oid & 0xff]),
    isKeyframe: key,
    temporalLayerId: tLayer,
    spatialLayerId: sLayer,
  });
}

function pushDiscardable(h: Harness, gid: number, oid: number, key: boolean, discardable: boolean): boolean {
  return h.buffer.addFrame({
    groupId: gid,
    objectId: oid,
    data: new Uint8Array([oid & 0xff]),
    isKeyframe: key,
    isDiscardable: discardable,
  });
}

/**
 * `std::this_thread::sleep_for` under `makeLivePlayoutBuffer`, whose default
 * MonotonicTickProvider advances ticks only on addFrame while `now()` follows
 * the wall clock: move the mock wall clock without advancing ticks.
 */
function sleep(h: Harness, ms: number): void {
  h.clock.setNow(h.clock.now() + ms);
}

const oids = (v: FrameEntry<Uint8Array>[]): number[] => v.map((f) => f.objectId);
const layersOf = (v: FrameEntry<Uint8Array>[]): number[] => v.map((f) => f.spatialLayerId);

// ============================================================
// test_svc_layers.cpp
// ============================================================

describe('SVC layer field propagation', () => {
  it('defaults are both 0 when not specified', () => {
    const h = live('Interactive');
    expect(push(h, 0, 0, true)).toBe(true);
    const g = h.buffer.getGroup(0);
    expect(g).toBeDefined();
    const f = g!.frames.get(0);
    expect(f).toBeDefined();
    expect(f!.temporalLayerId).toBe(0);
    expect(f!.spatialLayerId).toBe(0);
  });

  it('explicit layer IDs propagate from FrameInput to FrameEntry', () => {
    const h = live('Interactive');
    expect(pushWithLayer(h, 0, 0, true, 0, 0)).toBe(true);
    expect(pushWithLayer(h, 0, 1, false, 1, 1)).toBe(true);
    expect(pushWithLayer(h, 0, 2, false, 2, 1)).toBe(true);
    const g = h.buffer.getGroup(0)!;
    expect(g.frames.get(0)!.temporalLayerId).toBe(0);
    expect(g.frames.get(1)!.temporalLayerId).toBe(1);
    expect(g.frames.get(2)!.temporalLayerId).toBe(2);
    expect(g.frames.get(1)!.spatialLayerId).toBe(1);
  });
});

describe('SVC catch-up drop', () => {
  it('default threshold (disabled) keeps every frame', () => {
    const cfg = liveConfigFromProfile('Interactive', { jitterDelay: 2, catchUpThreshold: 5 });
    expect(cfg.svcCatchUpDropThreshold).toBe(Infinity);
    const h = makeHarness(cfg);
    const layers = [0, 1, 1, 2, 1, 2, 1];
    layers.forEach((t, i) => expect(pushWithLayer(h, 0, i, i === 0, t)).toBe(true));
    sleep(h, 5);
    expect(h.buffer.getReadyFrames(30)).toHaveLength(7); // nothing dropped
  });

  it('threshold = 1 drops all non-base-layer in catch-up', () => {
    const h = live('Interactive', { jitterDelay: 2, catchUpThreshold: 5, svcCatchUpDropThreshold: 1 });
    // Base layer: 0, 3, 6 (keyframe at 0); layer 1: 1, 2, 4, 5
    const layers = [0, 1, 1, 0, 1, 1, 0];
    layers.forEach((t, i) => expect(pushWithLayer(h, 0, i, i === 0, t)).toBe(true));
    sleep(h, 5);
    const out = h.buffer.getReadyFrames(30);
    // Only base-layer frames should reach the decoder: 0, 3, 6
    expect(oids(out)).toEqual([0, 3, 6]);
    for (const f of out) expect(f.temporalLayerId).toBe(0);
    // 4 frames at layer 1 were dropped
    expect(h.buffer.getStats().skippedMissingFrames).toBe(4);
  });

  it('threshold = 2 keeps layers 0 and 1, drops layer 2+', () => {
    const h = live('Interactive', { jitterDelay: 2, catchUpThreshold: 5, svcCatchUpDropThreshold: 2 });
    const layers = [0, 2, 1, 2, 0, 1, 2];
    layers.forEach((t, i) => expect(pushWithLayer(h, 0, i, i === 0, t)).toBe(true));
    sleep(h, 5);
    const out = h.buffer.getReadyFrames(30);
    expect(out).toHaveLength(4);
    for (const f of out) expect(f.temporalLayerId).toBeLessThan(2);
  });

  it('keyframe at non-zero temporal layer is never dropped', () => {
    // An unusual stream where the keyframe sits above layer 0.
    const h = live('Interactive', { jitterDelay: 2, catchUpThreshold: 3, svcCatchUpDropThreshold: 1 });
    expect(pushWithLayer(h, 0, 0, true, 1)).toBe(true); // keyframe but layer 1
    expect(pushWithLayer(h, 0, 1, false, 1)).toBe(true);
    expect(pushWithLayer(h, 0, 2, false, 1)).toBe(true);
    expect(pushWithLayer(h, 0, 3, false, 1)).toBe(true);
    sleep(h, 5);
    const out = h.buffer.getReadyFrames(30);
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].objectId).toBe(0);
    expect(out[0].isKeyframe).toBe(true);
  });

  it('non-catch-up play ignores the SVC threshold', () => {
    const h = live('Interactive', { jitterDelay: 2, catchUpThreshold: 10, svcCatchUpDropThreshold: 1 });
    expect(pushWithLayer(h, 0, 0, true, 0)).toBe(true);
    expect(pushWithLayer(h, 0, 1, false, 1)).toBe(true);
    expect(pushWithLayer(h, 0, 2, false, 1)).toBe(true);
    sleep(h, 5);
    expect(h.buffer.getReadyFrames(10)).toHaveLength(3);
  });
});

// ============================================================
// test_svc_spatial.cpp
// ============================================================

describe('SVC spatial catch-up drop', () => {
  function spatialConfig(threshold: number, catchUpThreshold = 6): LiveReleasePolicyConfig {
    return liveConfigFromProfile('Interactive', {
      maxLatency: 5000,
      catchUpThreshold,
      svcSpatialCatchUpDropThreshold: threshold,
    });
  }

  function spatial(threshold: number, catchUpThreshold = 6, extra: Partial<LiveReleasePolicyConfig> = {}): Harness {
    return makeHarness({ ...spatialConfig(threshold, catchUpThreshold), ...extra }, ROOMY_CAPS);
  }

  /** Time steps of an L<layers>T1 stream: object = step * layers + spatialLayer. */
  function addSteps(h: Harness, gid: number, firstStep: number, steps: number, layers: number): void {
    for (let s = firstStep; s < firstStep + steps; s++) {
      for (let l = 0; l < layers; l++) {
        const oid = s * layers + l;
        expect(h.buffer.addFrame({
          groupId: gid, objectId: oid, data: new Uint8Array([oid & 0xff]), isKeyframe: oid === 0, spatialLayerId: l,
        })).toBe(true);
      }
    }
  }

  const settle = (h: Harness): void => h.clock.advanceBy(h.policy.getConfig().jitterDelay + 1);
  const pull = (h: Harness): FrameEntry<Uint8Array>[] => h.buffer.getReadyFrames(100);

  it('disabled by default: catch-up keeps every spatial layer', () => {
    const h = spatial(Infinity);
    addSteps(h, 0, 0, 4, 2);
    settle(h);
    expect(pull(h)).toHaveLength(8);
    expect(count(h, 'ObjectsMissing', 'SvcLayer')).toBe(0);
  });

  it('catch-up drops layers >= K and keeps the base layer', () => {
    const h = spatial(1);
    addSteps(h, 0, 0, 4, 2);
    settle(h);
    const out = pull(h);
    expect(oids(out)).toEqual([0, 2, 4, 6]);
    expect(layersOf(out)).toEqual([0, 0, 0, 0]);
    expect(out[out.length - 1].shouldRender).toBe(true);
    expect(count(h, 'ObjectsMissing', 'SvcLayer')).toBe(4);
    expect(h.policy.getStats().svcSpatialDrops).toBe(4);
    expect(h.policy.getStats().svcSpatialDropActive).toBe(true);
  });

  it('with three layers, K=2 keeps layers 0 and 1', () => {
    const h = spatial(2, 9);
    addSteps(h, 0, 0, 3, 3);
    settle(h);
    expect(layersOf(pull(h))).toEqual([0, 1, 0, 1, 0, 1]);
    expect(count(h, 'ObjectsMissing', 'SvcLayer')).toBe(3);
  });

  it('the drop is sticky for the rest of the group after catch-up ends', () => {
    const h = spatial(1);
    addSteps(h, 0, 0, 3, 2); // 6 ready -> catch-up
    settle(h);
    expect(oids(pull(h))).toEqual([0, 2, 4]);

    addSteps(h, 0, 3, 1, 2); // 2 ready -> no catch-up
    settle(h);
    const out = pull(h);
    expect(oids(out)).toEqual([6]);
    expect(out[0].shouldRender).toBe(true);
    expect(h.buffer.getStats().catchUpEvents).toBe(1);
  });

  it("the next group's keyframe restores full resolution", () => {
    const h = spatial(1);
    addSteps(h, 0, 0, 3, 2);
    settle(h);
    pull(h);
    h.buffer.markGroupComplete(0);

    addSteps(h, 1, 0, 2, 2);
    settle(h);
    expect(layersOf(pull(h))).toEqual([0, 1, 0, 1]);
    expect(h.policy.getStats().svcSpatialDropActive).toBe(false);
  });

  it('without catch-up no spatial layer is ever dropped', () => {
    const h = spatial(1, 100);
    addSteps(h, 0, 0, 4, 2);
    settle(h);
    expect(pull(h)).toHaveLength(8);
    expect(h.policy.getStats().svcSpatialDrops).toBe(0);
  });

  it('a seek clears the sticky state', () => {
    const h = spatial(1);
    addSteps(h, 0, 0, 3, 2);
    settle(h);
    pull(h);
    addSteps(h, 0, 3, 1, 2); // still buffered, would be dropped
    h.buffer.seekTo(0);
    settle(h);
    expect(layersOf(pull(h))).toEqual([0, 1]);
  });

  it('spatial and temporal drops compose', () => {
    const h = spatial(1, 4, { svcCatchUpDropThreshold: 1 });
    // L2T2: steps alternate T0/T1; each step has S0 and S1.
    for (let s = 0; s < 4; s++) {
      for (let l = 0; l < 2; l++) {
        const oid = s * 2 + l;
        expect(h.buffer.addFrame({
          groupId: 0, objectId: oid, data: new Uint8Array([1]), isKeyframe: oid === 0,
          temporalLayerId: s % 2, spatialLayerId: l,
        })).toBe(true);
      }
    }
    settle(h);
    // Kept: S0 of the T0 steps (0 and 2) -> objects 0 and 4.
    expect(oids(pull(h))).toEqual([0, 4]);
    expect(count(h, 'ObjectsMissing', 'SvcLayer')).toBe(6);
  });

  it('reset clears counters and sticky state', () => {
    const h = spatial(1);
    addSteps(h, 0, 0, 3, 2);
    settle(h);
    pull(h);
    h.buffer.reset();
    expect(h.policy.getStats().svcSpatialDrops).toBe(0);
    addSteps(h, 0, 0, 1, 2);
    settle(h);
    expect(pull(h)).toHaveLength(2);
  });
});

// ============================================================
// test_skip_and_discardable.cpp
// ============================================================

describe('PlayoutBuffer.skipGroup', () => {
  /** Small maxLatency so deadline pressure is easy to reach. */
  const small = (): Harness => live('UltraLow', { maxLatency: 40, jitterDelay: 5 });

  it('skipGroup on non-existent group creates terminal shell', () => {
    const h = small();
    h.buffer.skipGroup(42);
    const g = h.buffer.getGroup(42);
    expect(g).toBeDefined();
    expect(g!.status).toBe('skipped');
    expect(g!.endOfGroupReceived).toBe(true);
    expect(h.buffer.getStats().groupsSkipped).toBe(1);
  });

  it('skipGroup lets active cursor advance past a missing group', () => {
    const h = small();
    expect(push(h, 0, 0, true)).toBe(true);
    // Group 1 will never arrive — relay confirms via skipGroup.
    h.buffer.skipGroup(1);
    expect(push(h, 2, 0, true)).toBe(true);

    sleep(h, 10); // past jitterDelay

    // Drain group 0 first
    const a = h.buffer.getReadyFrames(10);
    expect(a).toHaveLength(1);
    expect(h.buffer.getGroup(0)!.status).toBe('complete');

    // Now we should promote past the skipped group 1 to group 2
    const b = h.buffer.getReadyFrames(10);
    expect(b).toHaveLength(1);
    expect(h.buffer.getActiveGroupId()).toBe(2);
  });

  it('skipGroup on existing receiving group marks it skipped', () => {
    const h = small();
    expect(push(h, 5, 0, true)).toBe(true); // creates group 5, Receiving/Active
    expect(h.buffer.getGroup(5)!.status).toBe('active');
    h.buffer.skipGroup(5);
    expect(h.buffer.getGroup(5)!.status).toBe('skipped');
    expect(h.buffer.getStats().groupsSkipped).toBe(1);
  });

  it('skipGroup is idempotent on an already-terminal group', () => {
    const h = small();
    h.buffer.skipGroup(10);
    const before = h.buffer.getStats().groupsSkipped;
    h.buffer.skipGroup(10);
    expect(h.buffer.getStats().groupsSkipped).toBe(before); // no double count
  });
});

describe('LiveReleasePolicy - discardable and catch-up finale', () => {
  const rendered = (out: FrameEntry<Uint8Array>[]): FrameEntry<Uint8Array>[] => out.filter((f) => f.shouldRender);

  it('every frame still reaches the decoder during catch-up', () => {
    const h = live('Interactive', { jitterDelay: 5, catchUpThreshold: 5 });
    for (let i = 0; i < 7; i++) expect(push(h, 0, i, i === 0)).toBe(true);
    sleep(h, 10);
    const out = h.buffer.getReadyFrames(30);
    // Catch-up fires: all 7 frames come through so the decoder can walk
    // the reference chain. Only one is rendered.
    expect(out).toHaveLength(7);
    expect(rendered(out)).toHaveLength(1);
  });

  it('catch-up finale prefers a non-discardable frame', () => {
    const h = live('Interactive', { jitterDelay: 5, catchUpThreshold: 5 });
    expect(push(h, 0, 0, true)).toBe(true);
    expect(push(h, 0, 1, false)).toBe(true);
    expect(push(h, 0, 2, false)).toBe(true);
    expect(push(h, 0, 3, false)).toBe(true); // newest non-discardable
    expect(pushDiscardable(h, 0, 4, false, true)).toBe(true);
    expect(pushDiscardable(h, 0, 5, false, true)).toBe(true);
    expect(pushDiscardable(h, 0, 6, false, true)).toBe(true); // newest overall, but discardable
    sleep(h, 10);
    const out = h.buffer.getReadyFrames(30);
    expect(out).toHaveLength(7);
    const r = rendered(out);
    expect(r).toHaveLength(1);
    expect(r[0].objectId).toBe(3);
  });

  it('if every catch-up frame is discardable, newest still renders', () => {
    const h = live('Interactive', { jitterDelay: 5, catchUpThreshold: 3 });
    // All four frames marked discardable (including the keyframe).
    expect(pushDiscardable(h, 0, 0, true, true)).toBe(true);
    expect(pushDiscardable(h, 0, 1, false, true)).toBe(true);
    expect(pushDiscardable(h, 0, 2, false, true)).toBe(true);
    expect(pushDiscardable(h, 0, 3, false, true)).toBe(true);
    sleep(h, 10);
    const out = h.buffer.getReadyFrames(30);
    expect(out).toHaveLength(4);
    const r = rendered(out);
    expect(r).toHaveLength(1);
    expect(r[0].objectId).toBe(3); // fallback: newest, even though discardable
  });

  it('discardable P-frame emitted + rendered normally when not in catch-up', () => {
    const h = live('LiveStreaming', { jitterDelay: 5, catchUpThreshold: 100 });
    expect(push(h, 0, 0, true)).toBe(true);
    expect(pushDiscardable(h, 0, 1, false, true)).toBe(true);
    expect(push(h, 0, 2, false)).toBe(true);
    sleep(h, 10);
    const out = h.buffer.getReadyFrames(10);
    expect(oids(out)).toEqual([0, 1, 2]);
    expect(out[1].isDiscardable).toBe(true);
    for (const f of out) expect(f.shouldRender).toBe(true);
  });
});
