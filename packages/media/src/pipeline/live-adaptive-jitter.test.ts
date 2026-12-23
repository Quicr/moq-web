// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview LiveReleasePolicy with adaptiveJitter
 *
 * Mirrors Kairos `test/test_live_adaptive_jitter.cpp`, driven through a
 * PlayoutBuffer on a MockTickProvider (the Kairos `Harness`).
 *
 * Adaptations:
 * - Kairos `TimingConfigBuilder{profile}.withJitterDelay().withAdaptiveJitter(min, max)`
 *   maps to `liveConfigFromProfile(profile, { jitterDelay, adaptiveJitter: true,
 *   jitterEstimator: { minDelay, maxDelay } })`; `withMaxFramesPerGroup` is a
 *   PlayoutBuffer config field.
 * - `policy.stats().find("adaptive_jitter")` / `policyStats().find("jitter_delay_ms")`
 *   map to `getStats().adaptiveJitter` / `getStats().jitterDelay`.
 * - Kairos draws jitter from `std::mt19937`; these tests use a seeded
 *   mulberry32 PRNG (the assertions are statistical bounds).
 *
 * Skipped:
 * - "invalid estimator config fails validation only when enabled": TS has
 *   no `TimingConfig::validate()` / `validationError()`; the live config is
 *   sanitized instead (and JitterEstimator sanitizes its own config, see
 *   jitter-estimator.test.ts).
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer } from './playout-buffer';
import { LiveReleasePolicy, liveConfigFromProfile, type LiveReleasePolicyConfig } from './live-release-policy';
import { MockTickProvider } from './tick-provider';
import type { PlayoutEvent } from './playout-events';

/** Seeded PRNG returning integers uniformly in [0, max] */
function uniformInt(seed: number, max: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const u = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(u * (max + 1));
  };
}

interface Harness {
  buffer: PlayoutBuffer<Uint8Array>;
  policy: LiveReleasePolicy<Uint8Array>;
  clock: MockTickProvider;
  events: PlayoutEvent[];
}

function makeHarness(cfg: LiveReleasePolicyConfig, maxFramesPerGroup = 120): Harness {
  const clock = new MockTickProvider();
  const policy = new LiveReleasePolicy<Uint8Array>(cfg);
  const buffer = new PlayoutBuffer<Uint8Array>(policy, { tickProvider: clock, maxGroups: 4, maxFramesPerGroup });
  const events: PlayoutEvent[] = [];
  buffer.setEventSink((e) => events.push({ ...e }));
  return { buffer, policy, clock, events };
}

function add(h: Harness, gid: number, oid: number, key: boolean, tsUs?: number): boolean {
  return h.buffer.addFrame({
    groupId: gid,
    objectId: oid,
    data: new Uint8Array([oid & 0xff]),
    isKeyframe: key,
    locTimestamp: tsUs,
  });
}

interface Arrival {
  atUs: number;
  gid: number;
  oid: number;
  mediaUs: number;
}

/** 30 fps, 30-frame groups, network delay = 20 ms + U(0, jitterMaxUs). */
function schedule(frames: number, jitterMaxUs: number, seed = 11): Arrival[] {
  const jit = uniformInt(seed, Math.max(0, jitterMaxUs));
  const v: Arrival[] = [];
  for (let i = 0; i < frames; i++) {
    const media = i * 33_333;
    v.push({ atUs: media + 20_000 + jit(), gid: Math.floor(i / 30), oid: i % 30, mediaUs: media });
  }
  v.sort((a, b) => a.atUs - b.atUs);
  return v;
}

function play(h: Harness, arrivals: Arrival[], withTimestamps = true): void {
  let nowUs = 0;
  for (const a of arrivals) {
    h.clock.setNow(h.clock.now() + (a.atUs - nowUs) / 1000); // Kairos advanceUs: wall time only
    nowUs = a.atUs;
    add(h, a.gid, a.oid, a.oid === 0, withTimestamps ? a.mediaUs : undefined);
    h.buffer.getReadyFrames(100);
  }
}

function adaptiveConfig(minDelay: number, maxDelay: number): LiveReleasePolicyConfig {
  return liveConfigFromProfile('LowLatencyLive', {
    jitterDelay: 50,
    adaptiveJitter: true,
    jitterEstimator: { minDelay, maxDelay },
  });
}

describe('LiveReleasePolicy - adaptive jitter', () => {
  it('disabled by default: jitter delay is the configured constant', () => {
    const cfg = liveConfigFromProfile('Interactive');
    const policy = new LiveReleasePolicy<Uint8Array>(cfg);
    expect(policy.getJitterEstimator()).toBeNull();
    expect(policy.getCurrentJitterDelay()).toBe(cfg.jitterDelay);
    expect(policy.targetDelayMs()).toBe(cfg.jitterDelay);
    expect(policy.getStats().adaptiveJitter).toBe(false);
  });

  it('starts from jitterDelay and converges toward the observed p95', () => {
    const h = makeHarness(adaptiveConfig(10, 300), 60);
    expect(h.policy.getCurrentJitterDelay()).toBe(50);

    play(h, schedule(900, 60_000));
    const d = h.policy.getCurrentJitterDelay();
    expect(d).toBeGreaterThanOrEqual(50);
    expect(d).toBeLessThanOrEqual(75);
    expect(h.policy.getStats().jitterDelay).toBe(d);
    expect(h.buffer.bufferHealth().targetDelayMs).toBe(d);
    expect(h.policy.getJitterEstimator()!.rfc3550JitterMs()).toBeGreaterThan(5);
  });

  it('a clean network shrinks the delay to the configured floor', () => {
    const h = makeHarness(adaptiveConfig(15, 300), 60);
    play(h, schedule(900, 0));
    expect(h.policy.getCurrentJitterDelay()).toBe(15);
  });

  it('estimate never exceeds maxDelay', () => {
    const h = makeHarness(adaptiveConfig(10, 80), 60);
    play(h, schedule(900, 250_000));
    expect(h.policy.getCurrentJitterDelay()).toBe(80);
  });

  it('adaptive delay never exceeds the maxLatency deadline budget', () => {
    const cfg = liveConfigFromProfile('Interactive', { // maxLatency 100 ms
      jitterDelay: 30,
      adaptiveJitter: true,
      jitterEstimator: { minDelay: 10, maxDelay: 400 },
    });
    const h = makeHarness(cfg, 60);
    play(h, schedule(900, 300_000));
    expect(h.policy.getJitterEstimator()!.targetDelay()).toBeGreaterThan(100);
    expect(h.policy.getCurrentJitterDelay()).toBe(100);
  });

  it('frames without LOC timestamps leave the delay unchanged', () => {
    const h = makeHarness(adaptiveConfig(10, 300), 60);
    play(h, schedule(300, 60_000), false);
    expect(h.policy.getJitterEstimator()!.samples()).toBe(0);
    expect(h.policy.getCurrentJitterDelay()).toBe(50);
  });

  it('repair-sourced frames are not fed to the estimator', () => {
    const h = makeHarness(adaptiveConfig(10, 300), 60);
    expect(add(h, 0, 0, true, 0)).toBe(true);
    expect(h.buffer.addRepairedFrame({
      groupId: 0, objectId: 1, data: new Uint8Array([1]), isKeyframe: false, locTimestamp: 33_333,
    })).toBe(true);
    expect(h.policy.getJitterEstimator()!.samples()).toBe(1);
  });

  it('reset clears the estimate back to jitterDelay', () => {
    const h = makeHarness(adaptiveConfig(10, 300), 60);
    play(h, schedule(600, 120_000));
    expect(h.policy.getCurrentJitterDelay()).toBeGreaterThan(50);
    h.buffer.reset();
    expect(h.policy.getCurrentJitterDelay()).toBe(50);
  });
});
