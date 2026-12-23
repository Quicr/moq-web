// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Delivery-rate measurement and per-rendition ABR feedback
 *
 * BufferHealth says how much media is buffered; events say what was lost.
 * Neither says whether the network is *delivering media in real time at
 * the current rendition*. DeliveryMonitor measures exactly that:
 *
 *     ratio = (media-time frontier advance) / (wall-clock time elapsed)
 *
 * over fixed windows. A live track that keeps up delivers ≈ 1 s of media
 * per second; a ratio persistently below 1 means the rendition costs more
 * than the path can carry, long before the buffer drains.
 *
 * The frontier is the highest media time seen (reordering does not skew
 * the ratio). A window is closed by an arrival or by `poll()`, so a full
 * stall is detected (ratio → 0) even though no frames arrive. State
 * changes use hysteresis (`behindRatio` / `recoveredRatio`) and need
 * `confirmWindows` consecutive windows.
 *
 * Driven by PlayoutBuffer with primary frames that carry a LOC timestamp
 * (repaired frames are late by construction). A change of
 * `FrameInput.renditionBitrate` starts a new measurement. O(1) per frame,
 * no allocation. Port of Kairos `delivery_monitor.hpp`.
 */

/**
 * Tuning for DeliveryMonitor (durations in ms)
 */
export interface DeliveryMonitorConfig {
  /** Measurement window, wall clock (default 1000) */
  window: number;
  /** Enter FallingBehind when the ratio is below this (default 0.95) */
  behindRatio: number;
  /** Return to KeepingUp when the ratio is at or above this (default 0.99) */
  recoveredRatio: number;
  /** Consecutive windows needed for a state change (default 2) */
  confirmWindows: number;
  /**
   * Media advance beyond `window + maxMediaJump` within one window is a
   * discontinuity (seek, timestamp reset), not delivery (default 3000)
   */
  maxMediaJump: number;
}

export const DEFAULT_DELIVERY_MONITOR_CONFIG: Readonly<DeliveryMonitorConfig> = {
  window: 1000,
  behindRatio: 0.95,
  recoveredRatio: 0.99,
  confirmWindows: 2,
  maxMediaJump: 3000,
};

/**
 * Delivery state of the current rendition
 */
export type DeliveryState = 'Unknown' | 'KeepingUp' | 'FallingBehind';

/** Result of observe() / poll(): whether the state changed */
export type DeliveryTransition = 'none' | 'fell-behind' | 'recovered';

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

/**
 * Clamp every field into range
 */
export function sanitizeDeliveryMonitorConfig(
  partial: Partial<DeliveryMonitorConfig> = {},
): DeliveryMonitorConfig {
  const d = DEFAULT_DELIVERY_MONITOR_CONFIG;
  const num = (v: number | undefined, fallback: number) => (v !== undefined && Number.isFinite(v) ? v : fallback);
  let behindRatio = num(partial.behindRatio, d.behindRatio);
  if (!(behindRatio > 0 && behindRatio < 100)) behindRatio = d.behindRatio;
  let recoveredRatio = num(partial.recoveredRatio, d.recoveredRatio);
  if (!(recoveredRatio >= behindRatio && recoveredRatio < 100)) recoveredRatio = behindRatio;
  return {
    window: clamp(num(partial.window, d.window), 10, 60_000),
    behindRatio,
    recoveredRatio,
    confirmWindows: clamp(Math.floor(num(partial.confirmWindows, d.confirmWindows)), 1, 1000),
    maxMediaJump: clamp(num(partial.maxMediaJump, d.maxMediaJump), 0, 3_600_000),
  };
}

/**
 * Windowed media-delivery-rate estimator with hysteresis
 */
export class DeliveryMonitor {
  private readonly cfg: DeliveryMonitorConfig;
  private open = false;
  private windowStart = 0;
  private lastArrival = 0;
  private mediaStartUs = 0;
  private frontierUs = 0;
  private lastRatio: number | undefined;
  private current: DeliveryState = 'Unknown';
  private below = 0;
  private above = 0;
  private bitrate: number | undefined;
  private switches = 0;

  constructor(config: Partial<DeliveryMonitorConfig> = {}) {
    this.cfg = sanitizeDeliveryMonitorConfig(config);
  }

  /**
   * Record a primary frame arrival
   *
   * @param arrivalMs - Local arrival time (ms)
   * @param mediaTimeUs - Normalized media time (µs)
   * @param bitrate - Rendition hint (bits/s); a change starts a new measurement
   */
  observe(arrivalMs: number, mediaTimeUs: number, bitrate?: number): DeliveryTransition {
    if (bitrate !== undefined && bitrate !== this.bitrate) {
      if (this.bitrate !== undefined) this.switches++;
      this.bitrate = bitrate;
      this.restart();
    }
    if (!this.open) {
      this.open = true;
      this.windowStart = this.lastArrival = arrivalMs;
      this.mediaStartUs = this.frontierUs = mediaTimeUs;
      return 'none';
    }
    if (arrivalMs > this.lastArrival) this.lastArrival = arrivalMs;
    if (mediaTimeUs > this.frontierUs) this.frontierUs = mediaTimeUs;
    return this.maybeClose(this.lastArrival);
  }

  /** Close the window on wall time alone (detects stalls) */
  poll(nowMs: number): DeliveryTransition {
    return this.open ? this.maybeClose(nowMs) : 'none';
  }

  /** Forget all measurements (seek, reset); keeps the rendition */
  restart(): void {
    this.open = false;
    this.lastRatio = undefined;
    this.current = 'Unknown';
    this.below = this.above = 0;
  }

  reset(): void {
    this.restart();
    this.bitrate = undefined;
    this.switches = 0;
  }

  /** Ratio of the most recent closed window */
  ratio(): number | undefined {
    return this.lastRatio;
  }

  state(): DeliveryState {
    return this.current;
  }

  renditionBitrate(): number | undefined {
    return this.bitrate;
  }

  renditionSwitches(): number {
    return this.switches;
  }

  config(): Readonly<DeliveryMonitorConfig> {
    return this.cfg;
  }

  private maybeClose(endMs: number): DeliveryTransition {
    const wallUs = (endMs - this.windowStart) * 1000;
    if (wallUs < this.cfg.window * 1000) {
      return 'none';
    }
    const mediaUs = this.frontierUs - this.mediaStartUs;
    // Next window starts at the current frontier and this instant.
    this.windowStart = endMs;
    this.mediaStartUs = this.frontierUs;
    if (mediaUs > wallUs + this.cfg.maxMediaJump * 1000) {
      return 'none'; // discontinuity: not a delivery measurement
    }
    const r = Math.max(0, mediaUs) / wallUs;
    this.lastRatio = r;
    return this.classify(r);
  }

  private classify(r: number): DeliveryTransition {
    if (r < this.cfg.behindRatio) {
      this.above = 0;
      if (++this.below >= this.cfg.confirmWindows && this.current !== 'FallingBehind') {
        this.current = 'FallingBehind';
        return 'fell-behind';
      }
    } else if (r >= this.cfg.recoveredRatio) {
      this.below = 0;
      if (++this.above >= this.cfg.confirmWindows && this.current !== 'KeepingUp') {
        const wasBehind = this.current === 'FallingBehind';
        this.current = 'KeepingUp';
        return wasBehind ? 'recovered' : 'none';
      }
    } else {
      this.below = this.above = 0; // hysteresis band: hold state
    }
    return 'none';
  }
}

/**
 * Pull-model ABR input for the rendition currently received
 *
 * Counters cover the interval since the current rendition started (the last
 * change of `FrameInput.renditionBitrate`, or the last reset), so a selector
 * can attribute loss to a rendition rather than to the session.
 */
export interface AbrFeedback {
  renditionBitrate?: number;
  delivery: DeliveryState;
  deliveryRatio?: number;
  bufferedDurationMs: number;
  targetDelayMs: number;
  framesReceived: number;
  /** Refused at ingress (late, duplicate, caps, byte budget) */
  framesDropped: number;
  /** Never released (gaps, SVC drops) */
  framesSkipped: number;
  /** Skipped + expired groups */
  groupsDropped: number;
  catchUps: number;
  underruns: number;
  renditionSwitches: number;
  /** (dropped + skipped) / received, 0 when nothing was received */
  lossRatio: number;
}
