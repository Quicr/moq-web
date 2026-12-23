// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Network jitter estimator that drives an adaptive playout delay
 *
 * A fixed jitter delay is either too small (late frames on a bad network)
 * or too large (wasted latency on a good one). This estimator observes
 * `(arrival time, media time)` pairs and derives the playout delay that
 * covers a configured percentile of the observed delay variation
 * (NetEQ-style). Port of Kairos `jitter_estimator.hpp`.
 *
 * Algorithm:
 *
 * 1. **Relative transit.** `transit = arrival − mediaTime`. The absolute
 *    value is meaningless (publisher and subscriber clocks differ), but its
 *    *variation* is the network-induced delay variation.
 * 2. **Drift-tolerant baseline.** Minimum transit over the last one-to-two
 *    windows (`baselineWindow` samples each, two alternating buckets).
 * 3. **Excess-delay histogram with exponential forgetting.** Each sample's
 *    `excess = transit − baseline` goes into a fixed-bin histogram. New
 *    samples get geometrically growing weights (w_n = f^-n) instead of
 *    decaying every bin, so an update is O(1); the histogram is
 *    renormalized before the weights overflow.
 * 4. **Percentile target.** The `percentile` quantile plus `safetyMargin`,
 *    clamped to `[minDelay, maxDelay]`.
 * 5. **Asymmetric smoothing.** Increases apply immediately; decreases close
 *    `decreaseRate` of the gap per sample.
 * 6. **Discontinuity guard.** An excess above `discontinuityThreshold`
 *    (timestamp reset, publisher switch, seek) re-seeds the baseline.
 *
 * The RFC 3550 interarrival jitter (J += (|D| − J) / 16) is maintained
 * alongside for reporting.
 *
 * `observe()` is O(1) except every `recomputeInterval` samples, where the
 * quantile scan is O(bins) (≤ 1024). No allocation after construction.
 */

/**
 * Configuration for JitterEstimator (all durations in milliseconds)
 */
export interface JitterEstimatorConfig {
  /** Lower clamp on the produced delay (default 0) */
  minDelay: number;
  /** Upper clamp on the produced delay, also the histogram range (default 500) */
  maxDelay: number;
  /** Delay reported before `warmupSamples` have been observed (default 50) */
  initialDelay: number;
  /** Fraction of delay variation to absorb, in (0, 1) (default 0.95) */
  percentile: number;
  /** Per-sample forgetting factor in (0, 1); memory ≈ 1/(1−f) samples (default 0.995) */
  forgetFactor: number;
  /** Added on top of the quantile (default 5) */
  safetyMargin: number;
  /** Histogram bin width, the resolution of the estimate (default 2) */
  binWidth: number;
  /** Samples required before the estimate replaces `initialDelay` (default 30) */
  warmupSamples: number;
  /** Samples per baseline-minimum bucket, the drift tolerance (default 500) */
  baselineWindow: number;
  /** Fraction of the gap closed per sample when the target falls (default 0.01) */
  decreaseRate: number;
  /** Excess beyond which a sample is treated as a discontinuity (default 3000) */
  discontinuityThreshold: number;
  /** Recompute the quantile every N samples (default 4) */
  recomputeInterval: number;
}

export const DEFAULT_JITTER_ESTIMATOR_CONFIG: Readonly<JitterEstimatorConfig> = {
  minDelay: 0,
  maxDelay: 500,
  initialDelay: 50,
  percentile: 0.95,
  forgetFactor: 0.995,
  safetyMargin: 5,
  binWidth: 2,
  warmupSamples: 30,
  baselineWindow: 500,
  decreaseRate: 0.01,
  discontinuityThreshold: 3000,
  recomputeInterval: 4,
};

/** Hard cap on histogram bins (bounds memory and quantile cost) */
export const JITTER_ESTIMATOR_MAX_BINS = 1024;

const MAX_DELAY_MS = 60_000;
const RENORMALIZE_AT = 1e200;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

function finiteOr(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isFinite(v) ? v : fallback;
}

function inOpenUnit(v: number): boolean {
  return v > 0 && v < 1;
}

/**
 * True when every field is in range (what `sanitizeJitterEstimatorConfig`
 * guarantees)
 */
export function validateJitterEstimatorConfig(c: JitterEstimatorConfig): boolean {
  return (
    c.minDelay >= 0 &&
    c.maxDelay >= c.minDelay &&
    c.maxDelay > 0 &&
    inOpenUnit(c.percentile) &&
    inOpenUnit(c.forgetFactor) &&
    c.safetyMargin >= 0 &&
    c.binWidth > 0 &&
    c.baselineWindow > 0 &&
    c.decreaseRate > 0 &&
    c.decreaseRate <= 1 &&
    c.discontinuityThreshold > c.maxDelay &&
    c.recomputeInterval > 0
  );
}

/**
 * Clamp every field into range instead of trusting it — a zero bin width
 * or forget factor would otherwise divide by zero.
 */
export function sanitizeJitterEstimatorConfig(
  partial: Partial<JitterEstimatorConfig> = {},
): JitterEstimatorConfig {
  const d = DEFAULT_JITTER_ESTIMATOR_CONFIG;
  const minDelay = clamp(finiteOr(partial.minDelay, d.minDelay), 0, MAX_DELAY_MS);
  const maxDelay = clamp(finiteOr(partial.maxDelay, d.maxDelay), Math.max(minDelay, 1), MAX_DELAY_MS);
  const percentile = finiteOr(partial.percentile, d.percentile);
  const forgetFactor = finiteOr(partial.forgetFactor, d.forgetFactor);
  const decreaseRate = finiteOr(partial.decreaseRate, d.decreaseRate);
  let discontinuityThreshold = finiteOr(partial.discontinuityThreshold, d.discontinuityThreshold);
  if (discontinuityThreshold <= maxDelay) discontinuityThreshold = maxDelay * 2 + 1;
  return {
    minDelay,
    maxDelay,
    initialDelay: finiteOr(partial.initialDelay, d.initialDelay),
    percentile: inOpenUnit(percentile) ? percentile : d.percentile,
    forgetFactor: inOpenUnit(forgetFactor) ? forgetFactor : d.forgetFactor,
    safetyMargin: clamp(finiteOr(partial.safetyMargin, d.safetyMargin), 0, maxDelay),
    binWidth: clamp(finiteOr(partial.binWidth, d.binWidth), 1, maxDelay),
    warmupSamples: Math.max(0, Math.floor(finiteOr(partial.warmupSamples, d.warmupSamples))),
    baselineWindow: Math.max(1, Math.floor(finiteOr(partial.baselineWindow, d.baselineWindow))),
    decreaseRate: decreaseRate > 0 && decreaseRate <= 1 ? decreaseRate : d.decreaseRate,
    discontinuityThreshold,
    recomputeInterval: Math.max(1, Math.floor(finiteOr(partial.recomputeInterval, d.recomputeInterval))),
  };
}

/**
 * Percentile-based adaptive jitter estimator
 *
 * @example
 * ```typescript
 * const est = new JitterEstimator({ minDelay: 20, maxDelay: 300 });
 * est.observe(frame.receivedAt, frame.mediaTimeUs);
 * const delayMs = est.targetDelay();
 * ```
 */
export class JitterEstimator {
  private readonly cfg: JitterEstimatorConfig;
  private readonly binWidthUs: number;
  private readonly bins: Float64Array;
  private totalWeight = 0;
  private nextWeight = 1;

  private curMin = Infinity;
  private prevMin = Infinity;
  private windowCount = 0;

  private sampleCount = 0;
  private discontinuityCount = 0;

  private hasLastTransit = false;
  private lastTransit = 0;
  private rfc3550JitterUs = 0;

  private lastQuantileUs = 0;
  private currentDelayUs = 0;
  private wasWarm = false;

  constructor(config: Partial<JitterEstimatorConfig> = {}) {
    this.cfg = sanitizeJitterEstimatorConfig(config);
    this.binWidthUs = this.cfg.binWidth * 1000;
    const n = Math.max(1, Math.floor(this.cfg.maxDelay / this.cfg.binWidth)) + 1;
    this.bins = new Float64Array(Math.min(n, JITTER_ESTIMATOR_MAX_BINS));
    this.reset();
  }

  /**
   * Observe one frame
   *
   * @param arrivalMs - Local receive time (tick-provider ms)
   * @param mediaTimeUs - Publisher media time in µs (normalized LOC)
   */
  observe(arrivalMs: number, mediaTimeUs: number): void {
    const transit = arrivalMs * 1000 - mediaTimeUs;
    if (!Number.isFinite(transit)) {
      return;
    }

    if (this.hasLastTransit) {
      const d = Math.abs(transit - this.lastTransit);
      this.rfc3550JitterUs += (d - this.rfc3550JitterUs) / 16;
    }
    this.lastTransit = transit;
    this.hasLastTransit = true;

    this.curMin = Math.min(this.curMin, transit);
    if (++this.windowCount >= this.cfg.baselineWindow) {
      this.prevMin = this.curMin;
      this.curMin = Infinity;
      this.windowCount = 0;
    }
    const baseline = Math.min(this.curMin, this.prevMin);
    const excess = transit - baseline;

    if (excess > this.cfg.discontinuityThreshold * 1000) {
      // Media timeline jumped relative to arrivals (seek / publisher
      // switch): re-seed the baseline at this sample.
      this.discontinuityCount++;
      this.curMin = this.prevMin = transit;
      this.windowCount = 0;
      return;
    }

    this.addToHistogram(excess);
    this.sampleCount++;

    if (
      this.sampleCount >= this.cfg.warmupSamples &&
      this.sampleCount % this.cfg.recomputeInterval === 0
    ) {
      this.updateTarget();
    }
  }

  /** Current playout delay recommendation in ms (rounded up to 1 ms) */
  targetDelay(): number {
    return Math.ceil(this.currentDelayUs / 1000);
  }

  /** True once warmup is complete and the estimate is data-driven */
  isWarm(): boolean {
    return this.sampleCount >= this.cfg.warmupSamples;
  }

  /** Raw quantile of excess delay (ms) from the last recompute */
  quantileMs(): number {
    return this.lastQuantileUs / 1000;
  }

  /** RFC 3550 interarrival jitter in milliseconds */
  rfc3550JitterMs(): number {
    return this.rfc3550JitterUs / 1000;
  }

  samples(): number {
    return this.sampleCount;
  }

  discontinuities(): number {
    return this.discontinuityCount;
  }

  /** The sanitized configuration in effect */
  config(): Readonly<JitterEstimatorConfig> {
    return this.cfg;
  }

  reset(): void {
    this.bins.fill(0);
    this.totalWeight = 0;
    this.nextWeight = 1;
    this.curMin = this.prevMin = Infinity;
    this.windowCount = 0;
    this.sampleCount = 0;
    this.discontinuityCount = 0;
    this.hasLastTransit = false;
    this.lastTransit = 0;
    this.rfc3550JitterUs = 0;
    this.lastQuantileUs = 0;
    this.currentDelayUs = this.clampUs(this.cfg.initialDelay * 1000);
    this.wasWarm = false;
  }

  private clampUs(us: number): number {
    return clamp(us, this.cfg.minDelay * 1000, this.cfg.maxDelay * 1000);
  }

  private addToHistogram(excessUs: number): void {
    const idx = Math.min(Math.floor(Math.max(0, excessUs) / this.binWidthUs), this.bins.length - 1);
    this.bins[idx] += this.nextWeight;
    this.totalWeight += this.nextWeight;
    this.nextWeight /= this.cfg.forgetFactor;
    if (this.nextWeight > RENORMALIZE_AT) {
      const scale = 1 / this.nextWeight;
      for (let i = 0; i < this.bins.length; i++) this.bins[i] *= scale;
      this.totalWeight *= scale;
      this.nextWeight = 1;
    }
  }

  private updateTarget(): void {
    if (this.totalWeight <= 0) {
      return;
    }
    const threshold = this.cfg.percentile * this.totalWeight;
    let acc = 0;
    let idx = this.bins.length - 1;
    for (let i = 0; i < this.bins.length; i++) {
      acc += this.bins[i];
      if (acc >= threshold) {
        idx = i;
        break;
      }
    }
    // Upper edge of the bin: conservative (never under-estimates).
    this.lastQuantileUs = (idx + 1) * this.binWidthUs;
    const target = this.clampUs(this.lastQuantileUs + this.cfg.safetyMargin * 1000);

    if (target >= this.currentDelayUs || !this.wasWarm) {
      this.currentDelayUs = target;
    } else {
      this.currentDelayUs -=
        (this.currentDelayUs - target) * this.cfg.decreaseRate * this.cfg.recomputeInterval;
      this.currentDelayUs = Math.max(this.currentDelayUs, target);
    }
    this.wasWarm = true;
  }
}
