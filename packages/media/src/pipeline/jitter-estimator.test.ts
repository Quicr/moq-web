// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Unit tests for JitterEstimator
 *
 * Mirrors Kairos `test/test_jitter_estimator.cpp` case for case.
 *
 * Adaptations:
 * - Kairos `JitterEstimatorConfig::validate()` maps to
 *   `validateJitterEstimatorConfig()`.
 * - Kairos draws jitter from `std::mt19937` + `std::uniform_int_distribution`
 *   (whose output is implementation-defined anyway); these tests use a
 *   seeded mulberry32 PRNG. The assertions are statistical bounds, so the
 *   generator choice does not matter.
 * - Arrival times are ms numbers (Kairos takes a `time_point`).
 */

import { describe, it, expect } from 'vitest';
import {
  JitterEstimator,
  DEFAULT_JITTER_ESTIMATOR_CONFIG,
  validateJitterEstimatorConfig,
  type JitterEstimatorConfig,
} from './jitter-estimator';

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

const MEDIA_START_US = 1_700_000_000_000_000;

/**
 * Feeds `n` frames at `intervalUs` media spacing; network delay per frame
 * is `baseDelayUs + jitter(i)`; `driftPpm` skews the receiver clock.
 */
function feed(
  est: JitterEstimator,
  n: number,
  jitter: (i: number) => number,
  intervalUs = 20_000,
  baseDelayUs = 30_000,
  driftPpm = 0,
  mediaStartUs = MEDIA_START_US,
): void {
  for (let i = 0; i < n; i++) {
    const media = mediaStartUs + i * intervalUs;
    const drift = Math.trunc(i * intervalUs * driftPpm * 1e-6);
    const arrivalOffsetUs = i * intervalUs + baseDelayUs + jitter(i) + drift;
    est.observe(arrivalOffsetUs / 1000, media);
  }
}

function cfg(minDelay = 0, maxDelay = 500): JitterEstimatorConfig {
  return { ...DEFAULT_JITTER_ESTIMATOR_CONFIG, minDelay, maxDelay, initialDelay: 50 };
}

const zero = (): number => 0;

describe('JitterEstimator - config', () => {
  it('default validates', () => {
    expect(validateJitterEstimatorConfig({ ...DEFAULT_JITTER_ESTIMATOR_CONFIG })).toBe(true);
  });

  it('invalid percentile / bounds / discontinuity rejected', () => {
    let c = cfg();
    c.percentile = 1.0;
    expect(validateJitterEstimatorConfig(c)).toBe(false);
    c = cfg(100, 50);
    expect(validateJitterEstimatorConfig(c)).toBe(false);
    c = cfg();
    c.discontinuityThreshold = 400; // must exceed maxDelay
    expect(validateJitterEstimatorConfig(c)).toBe(false);
    c = cfg();
    c.forgetFactor = 1.0;
    expect(validateJitterEstimatorConfig(c)).toBe(false);
  });
});

describe('JitterEstimator - estimation', () => {
  it('reports the clamped initial delay before warmup', () => {
    const est = new JitterEstimator(cfg(60, 300));
    expect(est.targetDelay()).toBe(60); // initial 50 clamped up to min
    expect(est.isWarm()).toBe(false);
    feed(est, 5, zero);
    expect(est.isWarm()).toBe(false);
    expect(est.targetDelay()).toBe(60);
  });

  it('steady network collapses to resolution + safety margin', () => {
    const est = new JitterEstimator(cfg());
    feed(est, 400, zero);
    expect(est.isWarm()).toBe(true);
    // One 2 ms bin + 5 ms margin.
    expect(est.targetDelay()).toBeLessThanOrEqual(8);
    expect(est.rfc3550JitterMs()).toBeCloseTo(0, 6);
  });

  it('uniform 0-80 ms jitter yields roughly the 95th percentile', () => {
    const est = new JitterEstimator(cfg());
    const jit = uniformInt(42, 80_000);
    feed(est, 3000, () => jit());
    const d = est.targetDelay();
    expect(d).toBeGreaterThanOrEqual(70);
    expect(d).toBeLessThanOrEqual(95);
    expect(est.rfc3550JitterMs()).toBeGreaterThan(10);
  });

  it('result is clamped to maxDelay', () => {
    const est = new JitterEstimator(cfg(0, 40));
    const jit = uniformInt(7, 200_000);
    feed(est, 2000, () => jit());
    expect(est.targetDelay()).toBe(40);
  });

  it('fast attack, slow release', () => {
    const est = new JitterEstimator(cfg());
    feed(est, 300, zero);
    const calm = est.targetDelay();

    // A burst of 100 ms spikes on every 4th frame.
    feed(est, 400, (i) => (i % 4 === 0 ? 100_000 : 0));
    const stormy = est.targetDelay();
    expect(stormy).toBeGreaterThanOrEqual(90);
    expect(stormy).toBeGreaterThan(calm);

    // Shortly after the network calms down the delay is still elevated...
    feed(est, 40, zero);
    expect(est.targetDelay()).toBeGreaterThan(calm + 20);

    // ...and only relaxes after the histogram forgets the burst.
    feed(est, 4000, zero);
    expect(est.targetDelay()).toBeLessThanOrEqual(calm + 2);
  });

  it('clock drift between publisher and subscriber does not inflate the estimate', () => {
    for (const ppm of [-200, 200]) {
      const est = new JitterEstimator(cfg());
      feed(est, 5000, zero, 20_000, 30_000, ppm);
      expect(est.targetDelay(), `ppm ${ppm}`).toBeLessThanOrEqual(15);
    }
  });

  it('timeline discontinuity re-seeds instead of saturating', () => {
    const est = new JitterEstimator(cfg());
    feed(est, 200, zero);
    // Publisher restarted its media clock 10 s earlier: transit jumps +10 s.
    feed(est, 200, zero, 20_000, 30_000, 0, MEDIA_START_US - 10_000_000);
    expect(est.discontinuities()).toBeGreaterThanOrEqual(1);
    expect(est.targetDelay()).toBeLessThanOrEqual(10);
  });

  it('timescale-independent: works on raw epoch microseconds', () => {
    const est = new JitterEstimator(cfg());
    const jit = uniformInt(3, 20_000);
    feed(est, 1000, () => jit(), 33_333, 80_000, 0, 1_790_000_000_000_000);
    expect(est.targetDelay()).toBeGreaterThanOrEqual(15);
    expect(est.targetDelay()).toBeLessThanOrEqual(30);
  });

  it('reset restores the initial state', () => {
    const est = new JitterEstimator(cfg());
    const jit = uniformInt(9, 80_000);
    feed(est, 500, () => jit());
    est.reset();
    expect(est.samples()).toBe(0);
    expect(est.isWarm()).toBe(false);
    expect(est.targetDelay()).toBe(50);
    expect(est.rfc3550JitterMs()).toBeCloseTo(0, 6);
  });
});
