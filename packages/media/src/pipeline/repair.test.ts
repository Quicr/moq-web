// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview FEC-repair injection seam and repair-aware live semantics
 *
 * Port of Kairos `test/test_fec_repair_hook.cpp` and
 * `test/test_repair_policy.cpp`, driven by a MockTickProvider.
 *
 * Adapted:
 * - test_fec_repair_hook builds buffers with `makeLivePlayoutBuffer` on the
 *   wall clock and sleeps 5 ms; here the same Interactive live buffer runs on
 *   a mock clock advanced by 5 ms.
 * - "negative backoff fails validation": the TS live config has no
 *   validate() / validationError(); a negative repairCatchUpBackoff is
 *   sanitized to the default (0, disabled) instead, which is what is checked.
 * - Kairos policyStats() names map to LivePolicyStats fields
 *   (`repair_rate` → repairRate, `catchup_repair_backoffs` →
 *   catchUpRepairBackoffs); `stats().repairRate()` → `buffer.repairRate()` /
 *   `repairRate(stats)`.
 */

import { describe, it, expect } from 'vitest';
import {
  PlayoutBuffer,
  repairRate,
  type FrameEntry,
  type FrameSource,
  type PlayoutBufferConfig,
} from './playout-buffer';
import {
  LiveReleasePolicy,
  liveConfigFromProfile,
  sanitizeLiveConfig,
  type LivePolicyStats,
  type LiveReleasePolicyConfig,
} from './live-release-policy';
import { MockTickProvider } from './tick-provider';

type Payload = Uint8Array;

/** Kairos TimingConfig default caps */
const KAIROS_CAPS = { maxGroups: 4, maxFramesPerGroup: 120 };
/** Kairos `roomyConfig()` caps */
const ROOMY = { maxGroups: 64, maxFramesPerGroup: 1000 };

class Harness {
  readonly clock = new MockTickProvider();
  readonly buf: PlayoutBuffer<Payload>;
  readonly policy: LiveReleasePolicy<Payload>;

  constructor(cfg: LiveReleasePolicyConfig, buffer: Partial<PlayoutBufferConfig<Payload>>) {
    this.policy = new LiveReleasePolicy<Payload>(cfg);
    this.buf = new PlayoutBuffer<Payload>(this.policy, { ...buffer, tickProvider: this.clock });
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  pull(max = 100): FrameEntry<Payload>[] {
    return this.buf.getReadyFrames(max);
  }

  policyStats(): LivePolicyStats {
    return this.policy.getStats();
  }
}

const oids = (v: FrameEntry<Payload>[]): number[] => v.map((f) => f.objectId);

// ------------------------------------------------------------------
// test_fec_repair_hook.cpp
// ------------------------------------------------------------------

function liveBuffer(overrides: Partial<LiveReleasePolicyConfig> = {}): Harness {
  return new Harness(liveConfigFromProfile('Interactive', overrides), KAIROS_CAPS);
}

function pushPrimary(buf: PlayoutBuffer<Payload>, gid: number, oid: number, key: boolean): boolean {
  return buf.addFrame({ groupId: gid, objectId: oid, data: new Uint8Array([oid & 0xff]), isKeyframe: key });
}

function pushRepair(buf: PlayoutBuffer<Payload>, gid: number, oid: number, key: boolean): boolean {
  return buf.addRepairedFrame({ groupId: gid, objectId: oid, data: new Uint8Array([oid & 0xff]), isKeyframe: key });
}

describe('FEC repair hook - placeholder behavior', () => {
  it('FrameSource default is primary', () => {
    const { buf } = liveBuffer();
    expect(pushPrimary(buf, 0, 0, true)).toBe(true);
    const g = buf.getGroup(0);
    expect(g).toBeDefined();
    const f = g!.frames.get(0);
    expect(f).toBeDefined();
    expect(f!.source).toBe('primary');
  });

  it('addRepairedFrame marks source=repair', () => {
    const { buf } = liveBuffer();
    expect(pushPrimary(buf, 0, 0, true)).toBe(true);
    expect(pushRepair(buf, 0, 1, false)).toBe(true);
    const g = buf.getGroup(0);
    expect(g).toBeDefined();
    expect(g!.frames.get(0)!.source).toBe('primary');
    expect(g!.frames.get(1)!.source).toBe('repair');
  });

  it('repaired frames flow through the policy identically to primary', () => {
    const h = liveBuffer({ jitterDelay: 2 });
    expect(pushPrimary(h.buf, 0, 0, true)).toBe(true);
    expect(pushRepair(h.buf, 0, 1, false)).toBe(true); // "transport reconstructed obj 1"
    expect(pushPrimary(h.buf, 0, 2, false)).toBe(true);

    h.advance(5);
    const out = h.buf.getReadyFrames(10);
    expect(out).toHaveLength(3);
    expect(out[0].objectId).toBe(0);
    expect(out[0].source).toBe('primary');
    expect(out[1].objectId).toBe(1);
    expect(out[1].source).toBe('repair');
    expect(out[2].objectId).toBe(2);
    expect(out[2].source).toBe('primary');
  });

  it('repair of a duplicate objectId is rejected like any dupe', () => {
    const { buf } = liveBuffer();
    expect(pushPrimary(buf, 0, 0, true)).toBe(true);
    expect(pushRepair(buf, 0, 0, true)).toBe(false); // dupe
    expect(buf.getStats().droppedLateFrames).toBe(1);
  });

  it('repair of a terminal group is rejected', () => {
    const { buf } = liveBuffer();
    buf.skipGroup(5); // group 5 now terminal (skipped)
    expect(pushRepair(buf, 5, 0, true)).toBe(false);
    expect(buf.getStats().droppedLateFrames).toBe(1);
  });
});

// ------------------------------------------------------------------
// test_repair_policy.cpp
// ------------------------------------------------------------------

function repairConfig(backoff: number, threshold = 4): LiveReleasePolicyConfig {
  return liveConfigFromProfile('Interactive', {
    maxLatency: 5000,
    catchUpThreshold: threshold,
    repairCatchUpBackoff: backoff,
  });
}

function addFrame(h: Harness, oid: number, src: FrameSource = 'primary', discardable = false): boolean {
  return h.buf.addFrame({
    groupId: 0,
    objectId: oid,
    data: new Uint8Array([1]),
    isKeyframe: oid === 0,
    isDiscardable: discardable,
    source: src,
  });
}

describe('Repair-aware live policy', () => {
  it('repaired frames are counted on ingress and release', () => {
    const cfg = repairConfig(0, 100);
    const h = new Harness(cfg, ROOMY);
    expect(addFrame(h, 0)).toBe(true);
    expect(addFrame(h, 1, 'repair')).toBe(true);
    expect(addFrame(h, 2)).toBe(true);
    expect(h.buf.addRepairedFrame({ groupId: 0, objectId: 3, data: new Uint8Array([1]), isKeyframe: false })).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    const out = h.pull();
    expect(out).toHaveLength(4);
    expect(out[1].source).toBe('repair');
    const s = h.buf.getStats();
    expect(s.framesRepaired).toBe(2);
    expect(s.repairedFramesReleased).toBe(2);
    expect(repairRate(s)).toBeCloseTo(0.5);
    expect(h.buf.repairRate()).toBeCloseTo(0.5);
    expect(h.policyStats().repairRate).toBeCloseTo(0.5);
  });

  it('without backoff a repair burst triggers catch-up', () => {
    const cfg = repairConfig(0);
    const h = new Harness(cfg, ROOMY);
    expect(addFrame(h, 0)).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    expect(h.pull()).toHaveLength(1);
    for (let o = 2; o <= 4; o++) expect(addFrame(h, o)).toBe(true);
    expect(addFrame(h, 1, 'repair')).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    expect(h.pull()).toHaveLength(4);
    expect(h.buf.getStats().catchUpEvents).toBe(1);
  });

  it('within the backoff window a repair burst plays out normally', () => {
    const cfg = repairConfig(200);
    const h = new Harness(cfg, ROOMY);
    expect(addFrame(h, 0)).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    expect(h.pull()).toHaveLength(1);
    for (let o = 2; o <= 4; o++) expect(addFrame(h, o)).toBe(true);
    expect(addFrame(h, 1, 'repair')).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    const out = h.pull(2);
    expect(oids(out)).toEqual([1, 2]);
    expect(out[0].shouldRender).toBe(true);
    expect(out[1].shouldRender).toBe(true);
    expect(h.buf.getStats().catchUpEvents).toBe(0);
    expect(h.policyStats().catchUpRepairBackoffs).toBe(1);
  });

  it('a backlog of twice the threshold overrides the backoff', () => {
    const cfg = repairConfig(200);
    const h = new Harness(cfg, ROOMY);
    expect(addFrame(h, 0)).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    h.pull();
    for (let o = 2; o <= 8; o++) expect(addFrame(h, o)).toBe(true);
    expect(addFrame(h, 1, 'repair')).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    expect(h.pull()).toHaveLength(8);
    expect(h.buf.getStats().catchUpEvents).toBe(1);
  });

  it('catch-up resumes once the backoff window has passed', () => {
    const cfg = repairConfig(100);
    const h = new Harness(cfg, ROOMY);
    expect(addFrame(h, 0, 'repair')).toBe(true);
    h.advance(150);
    for (let o = 1; o <= 4; o++) expect(addFrame(h, o)).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    expect(h.pull()).toHaveLength(5);
    expect(h.buf.getStats().catchUpEvents).toBe(1);
  });

  it('catch-up finale prefers the newest primary frame over a repaired one', () => {
    const cfg = repairConfig(0);
    const h = new Harness(cfg, ROOMY);
    expect(addFrame(h, 0)).toBe(true);
    expect(addFrame(h, 1)).toBe(true);
    expect(addFrame(h, 2)).toBe(true);
    expect(addFrame(h, 3, 'repair')).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    const out = h.pull();
    expect(out).toHaveLength(4);
    expect(out[2].shouldRender).toBe(true);
    expect(out[3].shouldRender).toBe(false);
    expect(h.buf.getStats().framesFlushed).toBe(3);
  });

  it('finale falls back to a repaired frame when every primary is discardable', () => {
    const cfg = repairConfig(0);
    const h = new Harness(cfg, ROOMY);
    expect(addFrame(h, 0, 'primary', true)).toBe(true);
    expect(addFrame(h, 1, 'repair')).toBe(true);
    expect(addFrame(h, 2, 'primary', true)).toBe(true);
    expect(addFrame(h, 3, 'primary', true)).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    const out = h.pull();
    expect(out).toHaveLength(4);
    expect(out[1].shouldRender).toBe(true);
    expect(out.filter((f) => f.shouldRender)).toHaveLength(1);
  });

  it('finale is the newest frame when everything is discardable', () => {
    const cfg = repairConfig(0);
    const h = new Harness(cfg, ROOMY);
    for (let o = 0; o < 4; o++) expect(addFrame(h, o, 'primary', true)).toBe(true);
    h.advance(cfg.jitterDelay + 1);
    const out = h.pull();
    expect(out).toHaveLength(4);
    expect(out[out.length - 1].shouldRender).toBe(true);
  });

  it('negative backoff is sanitized to disabled (TS has no validate())', () => {
    const cfg = repairConfig(-1);
    expect(cfg.repairCatchUpBackoff).toBe(0);
    expect(sanitizeLiveConfig({ ...cfg, repairCatchUpBackoff: -1 }).repairCatchUpBackoff).toBe(0);
    expect(new LiveReleasePolicy<Payload>({ repairCatchUpBackoff: -1 }).getConfig().repairCatchUpBackoff).toBe(0);
  });
});
