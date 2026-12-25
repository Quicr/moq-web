// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Subgroup-aware gap finality: SubgroupTracker verdicts and how
 * the live / VOD policies act on them
 *
 * Mirrors Kairos `test/test_subgroups.cpp`, driven through a PlayoutBuffer on
 * a MockTickProvider. A MoQT subgroup is one QUIC stream, delivered in order.
 * Layouts used here: one subgroup per group (single quality), L1T2 (T0 / T1
 * on two subgroups) and L1T3 (T0 {0,4,8}, T1 {2,6}, T2 {1,3,5,7}).
 *
 * Adaptations:
 * - `TimingConfig` splits into a LiveReleasePolicy config
 *   (`liveConfigFromProfile('Interactive', …)`) and the buffer config, which
 *   carries `subgroupsPerGroup` and the `roomyConfig()` caps
 *   (maxGroups 64, maxFramesPerGroup 1000).
 * - `GapState::Unknown / Pending / Final` → 'unknown' / 'pending' / 'final';
 *   `SubgroupTracker::kCapacity` → `SubgroupTracker.CAPACITY`.
 * - `policyStats().find("gaps_final_skipped" | "gaps_forced_pending" |
 *   "reference_lost_drops")` → `getStats().gapsFinalSkipped` /
 *   `.gapsForcedPending` / `.referenceLostDrops`.
 * - `TimingConfig::validate()` / `validationError()` →
 *   `validatePlayoutBufferConfig` / `playoutBufferConfigError`; the buffer
 *   itself sanitizes an out-of-range value to 0 (checked too). The
 *   `TimingConfigBuilder::withSubgroupsPerGroup` line has no TS counterpart.
 * - `TimingConfig::datagramObjects` → buffer config `datagramObjects`;
 *   `SubgroupResetKind::Abandoned / Resumable` → 'abandoned' / 'resumable'.
 * - `hasGroup(id)` / `getGroupState(id)` → `getGroup(id)`;
 *   `activeGroupId()` → `getActiveGroupId()`; `stats()` → `getStats()`.
 */

import { describe, it, expect } from 'vitest';
import {
  PlayoutBuffer,
  playoutBufferConfigError,
  validatePlayoutBufferConfig,
  type FrameEntry,
  type PlayoutBufferConfig,
} from './playout-buffer';
import type { ReleasePolicy } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile, type LiveReleasePolicyConfig } from './live-release-policy';
import { VodReleasePolicy, type GapSkipMode, type VodReleasePolicyConfig } from './vod-release-policy';
import { MAX_SUBGROUPS_PER_GROUP, SubgroupTracker } from './subgroup-tracker';
import { MockTickProvider } from './tick-provider';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

type Payload = Uint8Array;

/** Kairos `roomyConfig()` caps */
const ROOMY = { maxGroups: 64, maxFramesPerGroup: 1000 };

/** Kairos `subConfig()` live tuning: maxLatency 500 ms, jitter 30 ms, no catch-up */
function subPolicyConfig(overrides: Partial<LiveReleasePolicyConfig> = {}): LiveReleasePolicyConfig {
  return liveConfigFromProfile('Interactive', { maxLatency: 500, jitterDelay: 30, enableCatchUp: false, ...overrides });
}
const JITTER = 30;

class Harness<P extends ReleasePolicy<Payload>> {
  readonly clock = new MockTickProvider();
  readonly events: PlayoutEvent[] = [];
  readonly buf: PlayoutBuffer<Payload>;

  constructor(readonly policy: P, subgroups: number, extra: Partial<PlayoutBufferConfig<Payload>> = {}) {
    this.buf = new PlayoutBuffer<Payload>(policy, {
      ...ROOMY,
      subgroupsPerGroup: subgroups,
      tickProvider: this.clock,
      ...extra,
    });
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

  last(kind: PlayoutEventKind): PlayoutEvent | undefined {
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i].kind === kind) return this.events[i];
    }
    return undefined;
  }
}

function liveHarness(subgroups: number, overrides: Partial<LiveReleasePolicyConfig> = {}): Harness<LiveReleasePolicy<Payload>> {
  return new Harness(new LiveReleasePolicy<Payload>(subPolicyConfig(overrides)), subgroups);
}

/** Add an object on a subgroup; the subgroup carries temporal layer `layer`. */
function addSg(h: Harness<ReleasePolicy<Payload>>, gid: number, oid: number, sg: number, layer = 0): boolean {
  return h.buf.addFrame({
    groupId: gid,
    objectId: oid,
    data: new Uint8Array([oid & 0xff]),
    isKeyframe: oid === 0,
    temporalLayerId: layer,
    subgroupId: sg,
  });
}

/** L1T3: temporal layer of object `oid` (period 4: T0 T2 T1 T2). */
function l1t3Layer(oid: number): number {
  return [0, 2, 1, 2][oid % 4];
}

function addL1T3(h: Harness<ReleasePolicy<Payload>>, gid: number, oid: number): boolean {
  const layer = l1t3Layer(oid);
  return addSg(h, gid, oid, /* sg = layer */ layer, layer);
}

/** Pull until the deadline forces the policy past a pending gap. */
function advanceToDeadlinePressure(h: Harness<ReleasePolicy<Payload>>): void {
  h.advance(440); // inside 2 x 30 ms of the 500 ms deadline, before it expires
}

const oids = (v: FrameEntry<Payload>[]): number[] => v.map((f) => f.objectId);

describe('SubgroupTracker', () => {
  it('no subgroup information is Unknown', () => {
    const t = new SubgroupTracker();
    expect(t.verdict(5, 1).state).toBe('unknown');
    expect(t.verdict(5, 0).state).toBe('unknown');
  });

  it('one subgroup: below the frontier is final, above it pending', () => {
    const t = new SubgroupTracker();
    t.observe(7, 0, 0);
    t.observe(7, 4, 0);
    const below = t.verdict(2, 1);
    expect(below.state).toBe('final');
    expect(below.mayBeLost).toBe(false);
    const above = t.verdict(5, 1);
    expect(above.state).toBe('pending');
    expect(above.minLayer).toBe(0);
  });

  it('an unseen subgroup keeps a gap pending at layer 0', () => {
    const t = new SubgroupTracker();
    t.observe(0, 4, 0);
    t.observe(1, 5, 1);
    const v = t.verdict(2, 3);
    expect(v.state).toBe('pending');
    expect(v.minLayer).toBe(0);
  });

  it('unknown subgroup count: pending is still detected, final never proven', () => {
    const t = new SubgroupTracker();
    t.observe(0, 4, 0);
    expect(t.verdict(2, 0).state).toBe('unknown');
    expect(t.verdict(6, 0).state).toBe('pending');
    expect(t.verdict(6, 0).minLayer).toBe(0);
  });

  it('FIN means never published; reset means possibly lost', () => {
    const fin = new SubgroupTracker();
    fin.observe(0, 0, 0);
    fin.observe(1, 1, 1);
    expect(fin.verdict(3, 2).state).toBe('pending'); // sg1 could still carry 3
    fin.close(1, /* truncated */ false);
    expect(fin.verdict(3, 2).state).toBe('pending'); // sg0 could
    fin.observe(0, 4, 0);
    let v = fin.verdict(3, 2);
    expect(v.state).toBe('final');
    expect(v.mayBeLost).toBe(false);

    const reset = new SubgroupTracker();
    reset.observe(0, 0, 0);
    reset.observe(1, 1, 1);
    reset.observe(0, 4, 0);
    reset.close(1, /* truncated */ true);
    v = reset.verdict(3, 2);
    expect(v.state).toBe('final');
    expect(v.mayBeLost).toBe(true);
    expect(v.minLayer).toBe(1);
  });

  it('a subgroup closed before any object counts as seen', () => {
    const t = new SubgroupTracker();
    t.observe(0, 3, 0);
    t.close(1, false);
    expect(t.size()).toBe(2);
    expect(t.verdict(2, 2).state).toBe('final');
    t.close(1, true); // a later reset upgrades it to truncated
    expect(t.verdict(2, 2).mayBeLost).toBe(true);
    expect(t.verdict(2, 2).minLayer).toBe(0); // layer unknown
  });

  it('an abandoned reset is final; a resumable one stays pending', () => {
    const t = new SubgroupTracker();
    t.observe(0, 0, 0);
    t.observe(0, 4, 0);
    t.observe(1, 1, 1);
    t.close(1, true, 'resumable');
    let v = t.verdict(3, 2);
    expect(v.state).toBe('pending');
    expect(v.minLayer).toBe(1);
    t.close(1, true, 'abandoned'); // the later signal wins
    v = t.verdict(3, 2);
    expect(v.state).toBe('final');
    expect(v.mayBeLost).toBe(true);
  });

  it('a new stream after a reset loses what it skipped', () => {
    // Paused after object 2, resumed at the latest object, 6.
    const t = new SubgroupTracker();
    for (const o of [0, 1, 2]) t.observe(0, o, 0);
    t.close(0, true, 'resumable');
    expect(t.verdict(4, 1).state).toBe('pending'); // may still resume
    t.observe(0, 6, 0);
    for (const o of [3, 4, 5]) {
      const v = t.verdict(o, 1);
      expect(v.state, `o=${o}`).toBe('final');
      expect(v.mayBeLost, `o=${o}`).toBe(true);
      expect(v.minLayer, `o=${o}`).toBe(0);
    }
    expect(t.verdict(8, 1).state).toBe('pending'); // ahead of the new stream
    t.observe(0, 7, 0);
    expect(t.verdict(8, 1).state).toBe('pending');
  });

  it('a new stream that continues at the next object loses nothing', () => {
    const t = new SubgroupTracker();
    t.observe(0, 0, 0);
    t.observe(0, 4, 0);
    t.observe(1, 1, 1);
    t.close(1, true, 'resumable');
    t.observe(1, 2, 1); // relay resumed right after object 1
    expect(t.verdict(3, 2).state).toBe('pending');
    expect(t.verdict(3, 2).mayBeLost).toBe(false);
  });

  it('lost ranges from repeated skips merge', () => {
    const t = new SubgroupTracker();
    t.observe(0, 0, 1);
    t.close(0, true, 'resumable');
    t.observe(0, 3, 1);
    t.close(0, true, 'resumable');
    t.observe(0, 8, 1);
    for (const o of [1, 2, 4, 7]) expect(t.verdict(o, 1).mayBeLost, `o=${o}`).toBe(true);
    expect(t.verdict(5, 1).minLayer).toBe(1);
  });

  it('datagrams keep every gap pending at the lowest datagram layer', () => {
    const t = new SubgroupTracker();
    t.observe(0, 0, 0);
    t.observe(0, 4, 0);
    t.close(0, false);
    expect(t.verdict(3, 1).state).toBe('final');
    t.observeDatagram(2);
    t.observeDatagram(1);
    expect(t.hasDatagrams()).toBe(true);
    const v = t.verdict(3, 1);
    expect(v.state).toBe('pending');
    expect(v.minLayer).toBe(1);
  });

  it('datagrams alone give no stream information', () => {
    const t = new SubgroupTracker();
    t.observeDatagram(0);
    expect(t.verdict(3, 1).state).toBe('unknown');
  });

  it('minLayer is the lowest layer that could still carry the object', () => {
    const t = new SubgroupTracker();
    for (const o of [0, 4, 8]) t.observe(0, o, 0);
    t.observe(1, 2, 1);
    for (const o of [1, 3, 5, 7]) t.observe(2, o, 2);
    const v = t.verdict(6, 3);
    expect(v.state).toBe('pending');
    expect(v.minLayer).toBe(1);
  });

  it('more subgroups than capacity overflows to Unknown', () => {
    const t = new SubgroupTracker();
    for (let sg = 0; sg <= SubgroupTracker.CAPACITY; sg++) t.observe(sg, 10, 0);
    expect(t.overflowed()).toBe(true);
    expect(t.size()).toBe(SubgroupTracker.CAPACITY);
    expect(t.verdict(5, 1).state).toBe('unknown');
  });
});

describe('Live policy - subgroup-aware gaps', () => {
  it('a gap the only subgroup has passed is skipped without waiting', () => {
    const h = liveHarness(1);
    expect(addSg(h, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 0)).toBe(true);
    expect(addSg(h, 0, 3, 0)).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 3]);
    const ev = h.first('ObjectsMissing');
    expect(ev).toBeDefined();
    expect(ev!.firstObjectId).toBe(2);
    expect(ev!.lastObjectId).toBe(2);
    expect(ev!.reason).toBe('TransportUnavailable');
    expect(h.policy.getStats().gapsFinalSkipped).toBe(1);
    expect(h.buf.getStats().skippedMissingFrames).toBe(1);
  });

  it('without subgroup ids the same gap waits (legacy timing)', () => {
    const h = liveHarness(1);
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 1, false)).toBe(true);
    expect(h.add(0, 3, false)).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1]);
  });

  it('unknown subgroup count never proves a gap final', () => {
    const h = liveHarness(0);
    expect(addSg(h, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 0)).toBe(true);
    expect(addSg(h, 0, 3, 0)).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1]);
  });

  it('a pending base-layer object is waited for and released when it lands', () => {
    const h = liveHarness(2);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 1, 1)).toBe(true);
    expect(addSg(h, 0, 3, 1, 1)).toBe(true); // T1 overtakes T0 object 2 (resent)
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1]);
    expect(addSg(h, 0, 2, 0, 0)).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([2, 3]);
    expect(h.count('ObjectsMissing')).toBe(0);
  });

  it('deadline pressure past a pending base-layer object abandons the group', () => {
    const h = liveHarness(2);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 1, 1)).toBe(true);
    expect(addSg(h, 0, 3, 1, 1)).toBe(true);
    expect(addSg(h, 1, 0, 0, 0)).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1]);

    advanceToDeadlinePressure(h);
    let out = h.pull();
    for (let i = 0; i < 3 && out.length === 0; i++) out = h.pull();
    expect(out.length).toBe(1);
    expect(out[0].objectId).toBe(0); // group 1's keyframe; object 3 never decoded
    const drop = h.first('GroupDropped');
    expect(drop).toBeDefined();
    expect(drop!.groupId).toBe(0);
    expect(drop!.reason).toBe('ReferenceLost');
    expect(h.policy.getStats().gapsForcedPending).toBe(1);
  });

  it('deadline pressure past a pending T1 object drops layers >= 1 until the next T0', () => {
    const h = liveHarness(3);
    for (let o = 0; o <= 8; o++) {
      if (o !== 6) expect(addL1T3(h, 0, o)).toBe(true);
    }
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 2, 3, 4, 5]);

    advanceToDeadlinePressure(h);
    expect(oids(h.pull())).toEqual([8]);
    expect(h.count('ObjectsMissing', 'DeadlinePressure')).toBe(1);
    const lost = h.last('ObjectsMissing');
    expect(lost).toBeDefined();
    expect(lost!.firstObjectId).toBe(7);
    expect(lost!.reason).toBe('ReferenceLost');
    expect(h.policy.getStats().referenceLostDrops).toBe(1);
    expect(h.count('GroupDropped')).toBe(0);
  });

  it('a keyframe that can never arrive abandons the group at once', () => {
    const h = liveHarness(1);
    expect(addSg(h, 0, 1, 0)).toBe(true);
    expect(addSg(h, 0, 2, 0)).toBe(true);
    expect(addSg(h, 1, 0, 0)).toBe(true);
    expect(addSg(h, 1, 1, 0)).toBe(true);
    h.advance(JITTER + 1);
    let out = h.pull();
    if (out.length === 0) out = h.pull();
    expect(oids(out)).toEqual([0, 1]);
    expect(h.buf.getActiveGroupId()).toBe(1);
    const drop = h.first('GroupDropped');
    expect(drop).toBeDefined();
    expect(drop!.groupId).toBe(0);
    expect(drop!.reason).toBe('ReferenceLost');
  });

  it('reset vs FIN of the T1 subgroup decides whether T2 frames survive', () => {
    for (const reset of [true, false]) {
      const h = liveHarness(3);
      for (let o = 0; o <= 8; o++) {
        if (o !== 6) expect(addL1T3(h, 0, o)).toBe(true);
      }
      if (reset) {
        h.buf.markSubgroupReset(0, 1); // object 6 cut off
      } else {
        h.buf.markSubgroupComplete(0, 1); // T1 ended after object 2
      }
      h.advance(JITTER + 1);
      const out = oids(h.pull());
      if (reset) {
        expect(out, `reset=${reset}`).toEqual([0, 1, 2, 3, 4, 5, 8]);
        expect(h.count('ObjectsMissing', 'ReferenceLost'), `reset=${reset}`).toBe(1);
      } else {
        expect(out, `reset=${reset}`).toEqual([0, 1, 2, 3, 4, 5, 7, 8]);
        expect(h.count('ObjectsMissing', 'ReferenceLost'), `reset=${reset}`).toBe(0);
      }
      expect(h.count('ObjectsMissing', 'TransportUnavailable'), `reset=${reset}`).toBe(1);
    }
  });

  it('a reset base-layer subgroup abandons the group without waiting', () => {
    const h = liveHarness(2);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 1, 1)).toBe(true);
    expect(addSg(h, 0, 3, 1, 1)).toBe(true);
    h.buf.markSubgroupReset(0, 0);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1]);
    expect(h.count('GroupDropped', 'ReferenceLost')).toBe(1);
  });

  it('repaired frames do not advance a subgroup frontier', () => {
    const h = liveHarness(1);
    expect(addSg(h, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 0)).toBe(true);
    expect(h.buf.addRepairedFrame({
      groupId: 0, objectId: 3, data: new Uint8Array([3]), isKeyframe: false, subgroupId: 0,
    })).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1]); // 2 may still come on sg 0
  });

  it('final gaps count toward the catch-up backlog', () => {
    for (const withSubgroups of [true, false]) {
      const h = liveHarness(1, { enableCatchUp: true, catchUpThreshold: 4 });
      for (const o of [0, 1, 3, 4, 5]) {
        if (withSubgroups) {
          expect(addSg(h, 0, o, 0)).toBe(true);
        } else {
          expect(h.add(0, o, o === 0)).toBe(true);
        }
      }
      h.advance(JITTER + 1);
      h.pull();
      expect(h.buf.getStats().catchUpEvents, `withSubgroups=${withSubgroups}`).toBe(withSubgroups ? 1 : 0);
    }
  });

  it('subgroup end signals for unknown or finished groups are ignored', () => {
    const h = liveHarness(1);
    h.buf.markSubgroupComplete(9, 0);
    h.buf.markSubgroupReset(9, 0);
    expect(h.buf.getGroup(9)).toBeUndefined();
    h.buf.skipGroup(3);
    h.buf.markSubgroupReset(3, 0);
    expect(h.buf.getGroup(3)!.subgroups.size()).toBe(0);
  });

  it('a group naming too many subgroups falls back to timing', () => {
    const h = liveHarness(2);
    expect(addSg(h, 0, 0, 0)).toBe(true);
    for (let sg = 1; sg <= SubgroupTracker.CAPACITY; sg++) {
      expect(addSg(h, 0, sg * 2, sg)).toBe(true);
    }
    expect(h.buf.getGroup(0)!.subgroups.overflowed()).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0]); // waits for 1, as without ids
  });

  it('subgroupsPerGroup above the cap fails validation', () => {
    expect(validatePlayoutBufferConfig({ subgroupsPerGroup: MAX_SUBGROUPS_PER_GROUP })).toBe(true);
    expect(validatePlayoutBufferConfig({ subgroupsPerGroup: MAX_SUBGROUPS_PER_GROUP + 1 })).toBe(false);
    expect(playoutBufferConfigError({ subgroupsPerGroup: MAX_SUBGROUPS_PER_GROUP + 1 }))
      .toBe('subgroupsPerGroup exceeds MAX_SUBGROUPS_PER_GROUP');
    // TS-only: the constructor sanitizes instead of asserting.
    expect(liveHarness(MAX_SUBGROUPS_PER_GROUP).buf.getSubgroupsPerGroup()).toBe(MAX_SUBGROUPS_PER_GROUP);
    expect(liveHarness(MAX_SUBGROUPS_PER_GROUP + 1).buf.getSubgroupsPerGroup()).toBe(0);
    expect(liveHarness(1.5).buf.getSubgroupsPerGroup()).toBe(0);
  });
});

describe('VOD policy - subgroup-aware gaps', () => {
  function unpaced(mode: GapSkipMode): Partial<VodReleasePolicyConfig> {
    return { minBufferFrames: 1, enablePacing: false, gapSkipMode: mode };
  }

  function vodHarness(subgroups: number, mode: GapSkipMode): Harness<VodReleasePolicy<Payload>> {
    return new Harness(new VodReleasePolicy<Payload>(unpaced(mode)), subgroups);
  }

  it('pure VOD skips a final gap instead of blocking forever', () => {
    const h = vodHarness(1, 'object');
    expect(addSg(h, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 0)).toBe(true);
    expect(addSg(h, 0, 3, 0)).toBe(true);
    expect(oids(h.pull())).toEqual([0, 1, 3]);
    expect(h.count('ObjectsMissing', 'TransportUnavailable')).toBe(1);
    expect(h.policy.getStats().gapsFinalSkipped).toBe(1);
  });

  it('Group mode abandons the group on a final gap at once', () => {
    const h = vodHarness(1, 'group');
    expect(addSg(h, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 2, 0)).toBe(true);
    expect(addSg(h, 1, 0, 0)).toBe(true);
    expect(oids(h.pull())).toEqual([0, 0]);
    expect(h.count('GroupDropped', 'TransportUnavailable')).toBe(1);
  });

  it('Object mode drops dependent layers after a reset subgroup', () => {
    const h = vodHarness(3, 'object');
    for (let o = 0; o <= 8; o++) {
      if (o !== 6) expect(addL1T3(h, 0, o)).toBe(true);
    }
    h.buf.markSubgroupReset(0, 1);
    expect(oids(h.pull(20))).toEqual([0, 1, 2, 3, 4, 5, 8]);
    expect(h.count('ObjectsMissing', 'ReferenceLost')).toBe(1);
  });

  it('a pending gap still blocks pure VOD', () => {
    const h = vodHarness(2, 'object');
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 1, 1)).toBe(true);
    expect(addSg(h, 0, 3, 1, 1)).toBe(true);
    expect(oids(h.pull())).toEqual([0, 1]);
    h.advance(10_000);
    expect(h.pull().length).toBe(0);
  });
});

describe('Datagrams and resumed subgroups', () => {
  /** Object on a datagram: no subgroup ID. */
  function addDg(h: Harness<ReleasePolicy<Payload>>, gid: number, oid: number, layer: number): boolean {
    return h.buf.addFrame({
      groupId: gid,
      objectId: oid,
      data: new Uint8Array([oid & 0xff]),
      temporalLayerId: layer,
    });
  }

  it('an enhancement datagram is not written off while the base stream is past it', () => {
    // L1T2 with T1 frames as datagrams: one subgroup (T0), so without
    // datagram awareness object 3 would be declared never published.
    const h = liveHarness(1);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addDg(h, 0, 1, 1)).toBe(true);
    expect(addSg(h, 0, 2, 0, 0)).toBe(true);
    expect(addSg(h, 0, 4, 0, 0)).toBe(true); // datagram 3 still in flight
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 2]);
    expect(addDg(h, 0, 3, 1)).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([3, 4]);
    expect(h.count('ObjectsMissing')).toBe(0);
  });

  it('a lost enhancement datagram drops only its layer under deadline pressure', () => {
    const h = liveHarness(1);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addDg(h, 0, 1, 1)).toBe(true);
    expect(addSg(h, 0, 2, 0, 0)).toBe(true);
    expect(addSg(h, 0, 4, 0, 0)).toBe(true);
    expect(addDg(h, 0, 5, 1)).toBe(true);
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 2]);

    advanceToDeadlinePressure(h);
    expect(oids(h.pull())).toEqual([4, 5]); // T1 drop ends at T0 frame 4
    const lost = h.first('ObjectsMissing');
    expect(lost).toBeDefined();
    expect(lost!.firstObjectId).toBe(3);
    expect(h.count('GroupDropped')).toBe(0);
    expect(h.policy.getStats().gapsFinalSkipped).toBe(0);
  });

  it('later groups of a datagram track keep gaps pending before any datagram', () => {
    const h = liveHarness(1);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addDg(h, 0, 1, 1)).toBe(true);
    expect(addSg(h, 1, 0, 0, 0)).toBe(true);
    expect(addSg(h, 1, 2, 0, 0)).toBe(true); // group 1's datagram 1 not seen yet
    const g1 = h.buf.getGroup(1);
    expect(g1).toBeDefined();
    expect(h.buf.gapVerdict(g1!, 1).state).toBe('pending');
    expect(h.buf.gapVerdict(g1!, 1).minLayer).toBe(1);
  });

  it('datagramObjects covers a group whose datagrams are all lost', () => {
    for (const declared of [false, true]) {
      const h = new Harness(new LiveReleasePolicy<Payload>(subPolicyConfig()), 1, { datagramObjects: declared });
      expect(addSg(h, 0, 0, 0, 0)).toBe(true);
      expect(addSg(h, 0, 2, 0, 0)).toBe(true);
      const g = h.buf.getGroup(0);
      expect(g).toBeDefined();
      const v = h.buf.gapVerdict(g!, 1);
      expect(v.state, `declared=${declared}`).toBe(declared ? 'pending' : 'final');
      expect(v.minLayer, `declared=${declared}`).toBe(0); // layer unknown until a datagram arrives
    }
  });

  it('resuming a paused base subgroup at a later object abandons the group', () => {
    const h = liveHarness(1);
    for (const o of [0, 1, 2]) expect(addSg(h, 0, o, 0)).toBe(true);
    h.buf.markSubgroupReset(0, 0, 'resumable'); // paused
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 2]);
    expect(addSg(h, 0, 6, 0)).toBe(true); // resumed at the latest object
    expect(addSg(h, 0, 7, 0)).toBe(true);
    expect(addSg(h, 1, 0, 0)).toBe(true);
    h.advance(JITTER + 1);
    let out = h.pull();
    if (out.length === 0) out = h.pull();
    expect(oids(out)).toEqual([0]); // next group's keyframe, not 6
    expect(h.buf.getActiveGroupId()).toBe(1);
    expect(h.count('GroupDropped', 'ReferenceLost')).toBe(1);
  });

  it('resuming a paused enhancement subgroup drops only its layer', () => {
    const h = liveHarness(3);
    for (let o = 0; o <= 5; ++o) expect(addL1T3(h, 0, o)).toBe(true);
    h.buf.markSubgroupReset(0, 1, 'resumable'); // T1 after 2
    for (const o of [7, 8, 9]) expect(addL1T3(h, 0, o)).toBe(true);
    expect(addL1T3(h, 0, 10)).toBe(true); // T1 resumes at 10: 6 was skipped
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 2, 3, 4, 5, 8, 9, 10]);
    expect(h.count('ObjectsMissing', 'ReferenceLost')).toBe(1); // 7 (T2)
    expect(h.count('GroupDropped')).toBe(0);
  });

  it('a resumable reset waits for the subgroup to reopen', () => {
    const h = liveHarness(2);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 1, 1)).toBe(true);
    expect(addSg(h, 0, 2, 0, 0)).toBe(true);
    expect(addSg(h, 0, 4, 0, 0)).toBe(true);
    h.buf.markSubgroupReset(0, 1, 'resumable');
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 2]);
    expect(addSg(h, 0, 3, 1, 1)).toBe(true); // forwarded on a new stream
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([3, 4]);
    expect(h.count('ObjectsMissing')).toBe(0);
  });

  it('an abandoned reset skips the gap without waiting', () => {
    const h = liveHarness(2);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addSg(h, 0, 1, 1, 1)).toBe(true);
    expect(addSg(h, 0, 2, 0, 0)).toBe(true);
    expect(addSg(h, 0, 4, 0, 0)).toBe(true);
    h.buf.markSubgroupReset(0, 1, 'abandoned');
    h.advance(JITTER + 1);
    expect(oids(h.pull())).toEqual([0, 1, 2, 4]); // no wait for 3
    expect(h.count('ObjectsMissing', 'TransportUnavailable')).toBe(1);
  });

  it('reset clears the learned datagram layer', () => {
    const h = liveHarness(1);
    expect(addSg(h, 0, 0, 0, 0)).toBe(true);
    expect(addDg(h, 0, 1, 1)).toBe(true);
    h.buf.reset();
    expect(addSg(h, 5, 0, 0, 0)).toBe(true);
    expect(addSg(h, 5, 2, 0, 0)).toBe(true);
    const g = h.buf.getGroup(5);
    expect(g).toBeDefined();
    expect(h.buf.gapVerdict(g!, 1).state).toBe('final');
  });
});
