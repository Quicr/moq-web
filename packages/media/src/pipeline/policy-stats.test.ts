// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Policy statistics exposed by the release policies
 *
 * Mirrors Kairos `test/test_policy_stats.cpp`, adapted from the
 * `PolicyStatsView` name/value list to the typed `getStats()` objects.
 *
 * Mapping (Kairos stat → TS):
 * - live `jitter_delay_ms` → `getStats().jitterDelay`,
 *   `estimated_gop_ms` → `getStats().estimatedGopDuration`;
 *   `max_latency_ms` / `catchup_threshold` are not part of `LivePolicyStats`
 *   and are read from `getConfig()` instead; `pending_skip_group` /
 *   `pending_skip_count` have no TS equivalent (not asserted).
 * - vod `phase` → `getStats().phase` ('buffering' / 'playing');
 *   `target_framerate` / `min_buffer_frames` / `pacing_enabled` are read from
 *   `getConfig()` (not part of `VodPolicyStats`).
 * - adaptive `mode` → `detectedMode`, `frames_observed` → `framesObserved`,
 *   `groups_out_of_order` → `groupsOutOfOrder`, `arrival_variance_ms` →
 *   `interFrameVariance`; `avg_arrival_interval_ms` is exposed as its
 *   reciprocal, `estimatedFramerate`.
 *
 * Skipped:
 * - "PolicyStatsView - plumbing" ("default stats() view is empty",
 *   "PolicyStatsView iteration + find"): C++-only view type; TS returns
 *   plain objects.
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer } from './playout-buffer';
import { LiveReleasePolicy, liveConfigFromProfile } from './live-release-policy';
import { VodReleasePolicy } from './vod-release-policy';
import { AdaptiveReleasePolicy } from './adaptive-release-policy';
import type { ReleasePolicy } from './release-policy';
import { MockTickProvider } from './tick-provider';

const cfg = () => liveConfigFromProfile('Interactive', { jitterDelay: 25, maxLatency: 150, catchUpThreshold: 7 });

/** Buffer with the Kairos TimingConfig caps (maxActiveGroups 4 unless overridden) */
function makeBuffer<P extends ReleasePolicy<Uint8Array>>(policy: P, maxFramesPerGroup = 120): PlayoutBuffer<Uint8Array> {
  return new PlayoutBuffer<Uint8Array>(policy, { tickProvider: new MockTickProvider(), maxGroups: 4, maxFramesPerGroup });
}

describe('Policy stats - LiveReleasePolicy', () => {
  it('exposes jitter delay, max latency, catch-up threshold and GOP estimate', () => {
    const policy = new LiveReleasePolicy<Uint8Array>(cfg());
    makeBuffer(policy);
    const v = policy.getStats();

    expect(v.jitterDelay).toBe(25);
    expect(policy.getConfig().maxLatency).toBe(150);
    expect(policy.getConfig().catchUpThreshold).toBe(7);
    // GOP estimate exists even before any keyframes seen
    expect(typeof v.estimatedGopDuration).toBe('number');
    expect(Number.isFinite(v.estimatedGopDuration)).toBe(true);
  });

  it("stats name is 'live'", () => {
    const buf = makeBuffer(new LiveReleasePolicy<Uint8Array>(cfg()));
    expect(buf.getPolicyName()).toBe('live');
    expect(buf.getPolicy().getStats().policyName).toBe('live');
  });
});

describe('Policy stats - VodReleasePolicy', () => {
  it('exposes phase, target framerate, min buffer frames, pacing enabled', () => {
    const policy = new VodReleasePolicy<Uint8Array>({ minBufferFrames: 12, targetFramerate: 48, enablePacing: true });
    makeBuffer(policy);
    expect(policy.getStats().phase).toBe('buffering');
    expect(policy.getConfig().targetFramerate).toBe(48);
    expect(policy.getConfig().minBufferFrames).toBe(12);
    expect(policy.getConfig().enablePacing).toBe(true);
  });

  it('phase updates after transition', () => {
    const policy = new VodReleasePolicy<Uint8Array>({ minBufferFrames: 1, enablePacing: false });
    const buf = makeBuffer(policy, 100);
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(true);
    buf.getReadyFrames(5); // transitions to playing
    expect(policy.getStats().phase).toBe('playing');
  });
});

describe('Policy stats - AdaptiveReleasePolicy', () => {
  it('exposes mode, frames observed, groups out of order, timing stats', () => {
    const policy = new AdaptiveReleasePolicy<Uint8Array>();
    makeBuffer(policy, 100);
    const v = policy.getStats();
    expect(v.detectedMode).toBe('buffering');
    expect(v.framesObserved).toBe(0);
    expect(v.groupsOutOfOrder).toBe(0);
    expect(typeof v.estimatedFramerate).toBe('number');
    expect(typeof v.interFrameVariance).toBe('number');
  });

  it('mode flips to vod after out-of-order groups and reflects in stats', () => {
    const policy = new AdaptiveReleasePolicy<Uint8Array>({ initialBufferFrames: 3, vodOutOfOrderGroupsThreshold: 1 });
    const buf = makeBuffer(policy, 100);
    expect(buf.addFrame({ groupId: 2, objectId: 0, data: new Uint8Array(0), isKeyframe: true })).toBe(true);
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array(0), isKeyframe: true })).toBe(true);
    expect(buf.addFrame({ groupId: 1, objectId: 0, data: new Uint8Array(0), isKeyframe: true })).toBe(true);

    const v = policy.getStats();
    expect(v.detectedMode).toBe('vod');
    expect(v.framesObserved).toBe(3);
    expect(v.groupsOutOfOrder).toBeGreaterThanOrEqual(1);
  });
});
