// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Hostile-input robustness: every ingress value is peer-controlled
 *
 * Port of Kairos `test/test_hardening.cpp`, driven by a MockTickProvider. The
 * assertions cover the behavioral contract (bounded work, bounded memory,
 * exact accounting, no re-entrancy).
 *
 * Skipped / adapted:
 * - "PlayoutBridge clamps absurd capacities": PlayoutBridge (C++ SPSC ring
 *   between threads) has no TS counterpart.
 * - "a throwing sink leaves the buffer usable": deliberate TS divergence —
 *   a throwing sink does not propagate; the error goes to
 *   `config.onEventSinkError` (default console.error) and the buffer stays
 *   consistent. That behavior is tested instead of CHECK_THROWS.
 * - Kairos `kInvalidGroupId` / `kInvalidObjectId` → -1 (plus TS-only invalid
 *   numbers: NaN, non-integer, > MAX_SAFE_INTEGER); INT64_MAX timestamps →
 *   2^63 (not a safe integer, so stripped like any value above
 *   MAX_LOC_TIMESTAMP). `normalizeToMicros(INT64_MAX, UINT32_MAX)` →
 *   `normalizeToMicros(MAX_LOC_TIMESTAMP, 0xffffffff)` (largest representable
 *   input).
 * - TimingConfig / VodReleasePolicyConfig / AudioReleasePolicyConfig
 *   `validate()` do not exist in TS (configs are sanitized on construction);
 *   the hostile-catalog test checks the derived configs with a local
 *   range check mirroring the Kairos validators. Kairos VOD `minFramerate`
 *   has no TS counterpart and is omitted.
 * - Fuzz: std::mt19937_64 → a deterministic mulberry32; "rng()" 64-bit
 *   values → a mix of large safe and unsafe / invalid numbers. Seeds per
 *   policy kept at 12 with 3000 steps as in Kairos. Subgroup ids are drawn
 *   like Kairos (mostly 0..3, sometimes "64-bit", here a hostile number);
 *   the cross-track LayerProgress links use a 53-bit safe id where Kairos
 *   draws a raw 64-bit one.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_LOC_TIMESCALE,
  MAX_LOC_TIMESTAMP,
  MAX_MEDIA_TIME_US,
  MAX_OBJECT_ID,
  PlayoutBuffer,
  normalizeToMicros,
  type FrameEntry,
  type PlayoutBufferConfig,
} from './playout-buffer';
import type { ReleasePolicy } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile, type LiveReleasePolicyConfig } from './live-release-policy';
import { VodReleasePolicy, sanitizeVodConfig } from './vod-release-policy';
import { AudioReleasePolicy, sanitizeAudioConfig } from './audio-release-policy';
import { AdaptiveReleasePolicy } from './adaptive-release-policy';
import { JitterEstimator, validateJitterEstimatorConfig } from './jitter-estimator';
import { DeliveryMonitor } from './delivery-monitor';
import { PlaybackClockBinding, SharedPlaybackClock } from './shared-playback-clock';
import { LayerProgress } from './layer-dependency';
import {
  audioConfigFromCatalog,
  createPlayoutBufferFromCatalog,
  liveConfigFromCatalog,
  vodConfigFromCatalog,
  type CatalogTrackInfo,
  type TrackMediaKind,
} from './catalog-policy';
import { MockTickProvider } from './tick-provider';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

type Payload = Uint8Array;

/** Kairos TimingConfig default caps */
const KAIROS_CAPS = { maxGroups: 4, maxFramesPerGroup: 120 };
/** Kairos `roomyConfig()` caps */
const ROOMY = { maxGroups: 64, maxFramesPerGroup: 1000 };

class Harness {
  readonly clock = new MockTickProvider();
  readonly events: PlayoutEvent[] = [];
  readonly buf: PlayoutBuffer<Payload>;

  constructor(policy: ReleasePolicy<Payload>, buffer: Partial<PlayoutBufferConfig<Payload>> = KAIROS_CAPS) {
    this.buf = new PlayoutBuffer<Payload>(policy, { ...buffer, tickProvider: this.clock });
    this.buf.setEventSink((e) => this.events.push({ ...e }));
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  add(gid: number, oid: number, key: boolean, tsUs?: number, bytes = 1): boolean {
    return this.buf.addFrame({
      groupId: gid,
      objectId: oid,
      data: new Uint8Array(bytes).fill(oid & 0xff),
      isKeyframe: key,
      locTimestamp: tsUs,
    });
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

function live(overrides: Partial<LiveReleasePolicyConfig> = {}): LiveReleasePolicy<Payload> {
  return new LiveReleasePolicy<Payload>(liveConfigFromProfile('Interactive', overrides));
}

function elapsedMs(f: () => void): number {
  const t0 = performance.now();
  f();
  return performance.now() - t0;
}

const oids = (v: FrameEntry<Payload>[]): number[] => v.map((f) => f.objectId);

/** Auto-sized group cap (Kairos `effectiveMaxTrackedGroups`) */
function effectiveMaxTrackedGroups(maxGroups: number, maxTrackedGroups = 0): number {
  return maxTrackedGroups > 0 ? Math.max(maxTrackedGroups, maxGroups) : Math.max(maxGroups * 4, 64);
}

/** Deterministic PRNG (mulberry32): 32-bit unsigned outputs */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

describe('Hardening - ingress validation', () => {
  it('out-of-range IDs are refused with InvalidInput', () => {
    const h = new Harness(live());
    expect(h.add(-1, 0, true)).toBe(false);
    expect(h.add(0, MAX_OBJECT_ID + 1, true)).toBe(false);
    expect(h.add(0, -1, true)).toBe(false);
    expect(h.add(0, MAX_OBJECT_ID, false)).toBe(true);
    expect(h.count('FrameDropped', 'InvalidInput')).toBe(3);
    expect(h.buf.getActiveGroupId()).toBe(0);
    h.buf.skipGroup(-1);
    h.buf.seekTo(-1);
    expect(h.buf.getStats().seeks).toBe(0);
  });

  it('non-integer, non-finite and unsafe IDs are refused with InvalidInput (TS-only)', () => {
    const h = new Harness(live());
    const bad = [Number.NaN, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 2 ** 64];
    for (const id of bad) {
      expect(h.add(id, 0, true)).toBe(false);
      expect(h.add(0, id, true)).toBe(false);
    }
    expect(h.count('FrameDropped', 'InvalidInput')).toBe(bad.length * 2);
    expect(h.buf.getGroupCount()).toBe(0);
    for (const id of bad) {
      h.buf.skipGroup(id);
      h.buf.seekTo(id);
    }
    expect(h.buf.getGroupCount()).toBe(0);
    expect(h.buf.getStats().seeks).toBe(0);
    expect(h.add(Number.MAX_SAFE_INTEGER, 0, true)).toBe(true);
  });

  it('hostile timestamps are stripped, the frame is kept untimed', () => {
    const h = new Harness(live());
    expect(h.add(0, 0, true, -1)).toBe(true);
    expect(h.add(0, 1, false, 2 ** 63)).toBe(true);
    expect(h.buf.addFrame({
      groupId: 0, objectId: 2, data: new Uint8Array([1]), isKeyframe: false,
      locTimestamp: MAX_LOC_TIMESTAMP, locTimescale: 1,
    })).toBe(true);
    expect(h.add(0, 3, false, 1_000_000)).toBe(true);
    h.advance(40);
    const out = h.pull();
    expect(out).toHaveLength(4);
    for (let i = 0; i < 3; i++) {
      expect(out[i].mediaTimeUs).toBeUndefined();
      expect(out[i].locTimestamp).toBeUndefined();
    }
    expect(out[3].mediaTimeUs).toBe(1_000_000);
  });

  it('normalizeToMicros rejects values it cannot represent', () => {
    expect(normalizeToMicros(-5, 1000)).toBeUndefined();
    expect(normalizeToMicros(2 ** 63, 1)).toBeUndefined();
    expect(normalizeToMicros(MAX_MEDIA_TIME_US + 1, DEFAULT_LOC_TIMESCALE)).toBeUndefined();
    expect(normalizeToMicros(MAX_MEDIA_TIME_US, DEFAULT_LOC_TIMESCALE)).toBe(MAX_MEDIA_TIME_US);
    expect(normalizeToMicros(MAX_LOC_TIMESTAMP, 0xffff_ffff)).toBeDefined();
  });

  it("a frame behind the group's output cursor is refused, not pinned", () => {
    const h = new Harness(live());
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, 2, false)).toBe(true);
    h.advance(50);
    expect(oids(h.pull())).toEqual([0, 2]);
    expect(h.add(0, 1, false)).toBe(false);
    expect(h.count('FrameDropped', 'LateArrival')).toBe(1);
    expect(h.buf.getGroup(0)!.frames.size).toBe(0);
  });
});

describe('Hardening - bounded work', () => {
  it('a 2^31 objectId gap costs O(frames), not O(gap)', () => {
    const h = new Harness(live());
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, MAX_OBJECT_ID, false)).toBe(true);
    h.advance(60); // inside the deadline window: skip instead of wait
    let out: FrameEntry<Payload>[] = [];
    const ms = elapsedMs(() => {
      out = h.pull();
    });
    expect(out).toHaveLength(2);
    expect(ms).toBeLessThan(50);
    const e = h.first('ObjectsMissing');
    expect(e).toBeDefined();
    expect(e!.firstObjectId).toBe(1);
    expect(e!.lastObjectId).toBe(MAX_OBJECT_ID - 1);
  });

  it('adaptive live branch skips a huge gap in one step', () => {
    const h = new Harness(new AdaptiveReleasePolicy<Payload>({ initialBufferFrames: 2, liveMaxLatencyMs: 100 }));
    expect(h.add(0, 0, true)).toBe(true);
    h.advance(10);
    expect(h.add(0, MAX_OBJECT_ID, false)).toBe(true);
    h.advance(95);
    const ms = elapsedMs(() => {
      h.pull();
      h.pull();
    });
    expect(ms).toBeLessThan(50);
  });

  it('VOD Object-mode timeout skips a huge gap with one wait and one report', () => {
    const h = new Harness(
      new VodReleasePolicy<Payload>({ minBufferFrames: 1, enablePacing: false, maxWaitTimeMs: 10, gapSkipMode: 'object' }),
      ROOMY,
    );
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(0, MAX_OBJECT_ID, false)).toBe(true);
    expect(h.pull()).toHaveLength(1);
    h.advance(10);
    let out: FrameEntry<Payload>[] = [];
    const ms = elapsedMs(() => {
      out = h.pull();
    });
    expect(out).toHaveLength(1);
    expect(ms).toBeLessThan(50);
    expect(h.count('ObjectsMissing', 'WaitTimeout')).toBe(1);
  });

  it('degenerate policy configs cannot hang or divide by zero', () => {
    const vod = new Harness(new VodReleasePolicy<Payload>({ targetFramerate: 0, minBufferFrames: 0 }), ROOMY);
    expect(vod.add(0, 0, true)).toBe(true);
    vod.advance(100);
    vod.pull();
    vod.pull();

    const audio = new Harness(
      new AudioReleasePolicy<Payload>({ frameDurationUs: 0, jitterEstimator: { binWidth: 0, forgetFactor: 0 } }),
      ROOMY,
    );
    expect(audio.add(0, 0, true, 0)).toBe(true);
    const ms = elapsedMs(() => {
      for (let i = 0; i < 200; i++) {
        audio.advance(5);
        audio.pull();
      }
    });
    expect(ms).toBeLessThan(200);
  });

  it('JitterEstimator tolerates garbage config and extreme media times', () => {
    const est = new JitterEstimator({
      binWidth: 0,
      forgetFactor: 0,
      percentile: Number.NaN,
      baselineWindow: 0,
      recomputeInterval: 0,
    });
    expect(validateJitterEstimatorConfig(est.config())).toBe(true);
    const now = 1_000_000;
    est.observe(now, Number.MAX_SAFE_INTEGER);
    est.observe(now, Number.MIN_SAFE_INTEGER);
    est.observe(now, 0);
    for (let i = 0; i < 100; i++) est.observe(now + i * 20, i * 20_000);
    expect(est.targetDelay()).toBeLessThanOrEqual(est.config().maxDelay);
  });
});

describe('Hardening - bounded memory', () => {
  it('a flood of never-completing groups is capped', () => {
    const h = new Harness(live());
    const cap = effectiveMaxTrackedGroups(KAIROS_CAPS.maxGroups);
    for (let g = 1; g <= 10_000; g++) {
      h.add(g * 1000, 5, false); // no keyframes, never complete
    }
    expect(h.buf.getGroupCount()).toBeLessThanOrEqual(cap);
    expect(h.count('FrameDropped', 'GroupLimit')).toBeGreaterThanOrEqual(10_000 - cap);
  });

  it('explicit maxTrackedGroups is honored and terminal groups are reclaimed', () => {
    const h = new Harness(live(), { maxGroups: 2, maxFramesPerGroup: 120, maxTrackedGroups: 3 });
    expect(h.add(0, 0, true)).toBe(true);
    expect(h.add(1, 0, true)).toBe(true);
    expect(h.add(2, 0, true)).toBe(true);
    expect(h.add(3, 0, true)).toBe(false);
    h.buf.skipGroup(1); // terminal → reclaimable
    expect(h.add(3, 0, true)).toBe(true);
    expect(h.buf.getGroupCount()).toBeLessThanOrEqual(3);
  });
});

describe('Hardening - re-entrancy', () => {
  it('the event sink cannot re-enter the buffer', () => {
    const buf = new PlayoutBuffer<Payload>(live(), { ...KAIROS_CAPS, tickProvider: new MockTickProvider() });
    let calls = 0;
    let reentrantAdd = true;
    let reentrantPull = 99;
    buf.setEventSink(() => {
      ++calls;
      reentrantAdd = buf.addFrame({ groupId: 9, objectId: 0, data: new Uint8Array([1]), isKeyframe: true });
      reentrantPull = buf.getReadyFrames().length;
      buf.seekTo(50);
      buf.reset();
      buf.skipGroup(9);
      buf.markGroupComplete(0);
      buf.tick();
      buf.setEventSink(null); // must not replace the running sink
    });
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(true);
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(false);
    expect(calls).toBe(1);
    expect(reentrantAdd).toBe(false);
    expect(reentrantPull).toBe(0);
    expect(buf.getStats().seeks).toBe(0);
    expect(buf.getGroupCount()).toBe(1);
    expect(buf.getGroup(9)).toBeUndefined();
    expect(buf.hasEventSink()).toBe(true);
  });

  it('a throwing sink is reported to onEventSinkError and leaves the buffer usable', () => {
    const errors: { error: unknown; event: Readonly<PlayoutEvent> }[] = [];
    const buf = new PlayoutBuffer<Payload>(live(), {
      ...KAIROS_CAPS,
      tickProvider: new MockTickProvider(),
      onEventSinkError: (error, event) => errors.push({ error, event }),
    });
    buf.setEventSink(() => {
      throw new Error('sink');
    });
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(true);
    expect(() =>
      buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true }),
    ).not.toThrow();
    expect(errors).toHaveLength(1);
    expect((errors[0].error as Error).message).toBe('sink');
    expect(errors[0].event.kind).toBe('FrameDropped');
    expect(errors[0].event.reason).toBe('Duplicate');
    expect(buf.getStats().droppedLateFrames).toBe(1);

    // Still usable with the throwing sink installed (no stuck re-entrancy guard) ...
    expect(buf.addFrame({ groupId: 0, objectId: 1, data: new Uint8Array([1]), isKeyframe: false })).toBe(true);
    expect(buf.getBufferedBytes()).toBe(buf.recomputeBufferedBytes());
    // ... and after clearing it.
    buf.setEventSink(null);
    expect(buf.addFrame({ groupId: 0, objectId: 2, data: new Uint8Array([1]), isKeyframe: false })).toBe(true);
    expect(buf.getGroup(0)!.frames.size).toBe(3);
  });

  it('a throwing sink without onEventSinkError goes to console.error', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const buf = new PlayoutBuffer<Payload>(live(), { ...KAIROS_CAPS, tickProvider: new MockTickProvider() });
      buf.setEventSink(() => {
        throw new Error('sink');
      });
      expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(true);
      expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(buf.addFrame({ groupId: 0, objectId: 1, data: new Uint8Array([1]), isKeyframe: false })).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

/** Range checks mirroring Kairos TimingConfig::validate on the TS live config */
function liveConfigValid(c: LiveReleasePolicyConfig): boolean {
  const finitePos = (x: number) => Number.isFinite(x) && x > 0;
  const finiteNonNeg = (x: number) => Number.isFinite(x) && x >= 0;
  return (
    finitePos(c.maxLatency) &&
    finiteNonNeg(c.jitterDelay) &&
    finitePos(c.estimatedGopDuration) &&
    finiteNonNeg(c.deadlineExtension) &&
    c.catchUpThreshold >= 1 &&
    c.maxCatchUpFrames >= 1 &&
    c.maxActiveGroups >= 1 &&
    c.maxFramesPerGroup >= 1 &&
    finiteNonNeg(c.repairCatchUpBackoff) &&
    (c.catalogFramerate === undefined || finitePos(c.catalogFramerate)) &&
    (c.catalogTimescale === undefined || finitePos(c.catalogTimescale)) &&
    (!c.adaptiveJitter || c.jitterEstimator === undefined ||
      ((c.jitterEstimator.minDelay ?? 0) >= 0 &&
        (c.jitterEstimator.maxDelay ?? 1) >= (c.jitterEstimator.minDelay ?? 0)))
  );
}

describe('Hardening - hostile catalog', () => {
  it('negative, NaN and absurd catalog values still yield valid configs', () => {
    const t: CatalogTrackInfo = {
      isLive: true,
      targetLatency: -500,
      buffers: { target: -1, min: 10_000_000, max: -3 },
      framerate: Number.NaN,
      gopDuration: -1,
      maxGroupDuration: Number.MAX_SAFE_INTEGER,
      avgBitrate: Number.MAX_VALUE,
      timescale: 0,
      frameDurationUs: -20,
      totalGroups: 0,
    };

    const lc = liveConfigFromCatalog(t);
    expect(liveConfigValid(lc.policy)).toBe(true);
    expect(lc.buffer.maxFramesPerGroup).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(lc.buffer.maxBufferedBytes ?? 0)).toBe(true);
    expect(lc.buffer.maxBufferedBytes ?? 0).toBeGreaterThanOrEqual(0);

    const v = sanitizeVodConfig(vodConfigFromCatalog(t));
    expect(v.minBufferFrames).toBeGreaterThanOrEqual(0);
    expect(v.targetFramerate).toBeGreaterThan(0);
    expect(Number.isFinite(v.targetFramerate)).toBe(true);
    expect(v.endGroupId === undefined || v.endGroupId >= 0).toBe(true);

    const a = sanitizeAudioConfig(audioConfigFromCatalog(t));
    expect(a.frameDurationUs).toBeGreaterThan(0);
    expect(a.jitterDelay).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(a.jitterDelay)).toBe(true);
    expect(a.maxExcessLatency).toBeGreaterThan(0);
    expect(validateJitterEstimatorConfig(new JitterEstimator(a.jitterEstimator).config())).toBe(true);

    const kinds: TrackMediaKind[] = ['video', 'audio'];
    for (const kind of kinds) {
      for (const isLive of [undefined, true, false]) {
        const buf = createPlayoutBufferFromCatalog<Payload>(
          { ...t, kind, isLive },
          { tickProvider: new MockTickProvider() },
        );
        expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(true);
      }
    }
    expect(liveConfigFromCatalog({ ...t, framerate: 1e300 }).buffer.maxFramesPerGroup).toBeLessThanOrEqual(100_000);
  });
});

describe('Hardening - v2 surfaces', () => {
  it('DeliveryMonitor survives extreme media times and clock jumps', () => {
    const m = new DeliveryMonitor();
    const t0 = 0;
    m.observe(t0, 0);
    m.observe(t0 + 2000, MAX_MEDIA_TIME_US); // discontinuity
    m.observe(t0 + 4000, 0); // backwards
    m.poll(t0 + 365 * 24 * 3600 * 1000); // a year later
    const r = m.ratio();
    if (r !== undefined) expect(r).toBeGreaterThanOrEqual(0);
  });
});

describe('Hardening - randomized fuzz', () => {
  const makePolicy = (kind: number): ReleasePolicy<Payload> => {
    switch (kind) {
      case 0:
        return new LiveReleasePolicy<Payload>(liveConfigFromProfile('Interactive', {
          adaptiveJitter: true,
          jitterEstimator: { minDelay: 5, maxDelay: 200 },
          skipToLatestGroup: true,
          svcCatchUpDropThreshold: 2,
          svcSpatialCatchUpDropThreshold: 1,
          repairCatchUpBackoff: 50,
        }));
      case 1:
        return new VodReleasePolicy<Payload>({
          minBufferFrames: 3,
          maxWaitTimeMs: 30,
          rebufferThreshold: 1,
          waitForCompleteGop: true,
          endGroupId: 50,
        });
      case 2:
        return new AudioReleasePolicy<Payload>({ maxRateAdjust: 0.05 });
      default:
        return new AdaptiveReleasePolicy<Payload>({ adaptiveJitter: true });
    }
  };

  it('random hostile operation streams keep every invariant', () => {
    const maxGroups = 8;
    const maxBufferedBytes = 4096;
    const cap = effectiveMaxTrackedGroups(maxGroups);

    for (let kind = 0; kind < 4; kind++) {
      let released = 0;
      for (let seed = 1; seed <= 12; seed++) {
        const where = `kind=${kind} seed=${seed}`;
        const h = new Harness(makePolicy(kind), { ...ROOMY, maxGroups, maxBufferedBytes, subgroupsPerGroup: seed % 4 });
        // Cross-track layer links in both directions: this track publishes,
        // and depends on a reference driven at random.
        const published = new LayerProgress();
        const reference = new LayerProgress();
        h.buf.publishProgress(published);
        if (seed % 2 === 0) {
          expect(h.buf.dependOn(reference, seed % 4 === 0 ? 'every-frame' : 'keyframe')).toBe(true);
        }
        const clock = new SharedPlaybackClock(1);
        if (seed % 3 === 0) h.buf.attachClock(PlaybackClockBinding.master(clock.asMaster()));
        if (seed % 3 === 1) h.buf.attachClock(PlaybackClockBinding.slave(clock.asSlave()));

        const rng = mulberry32(seed * 7919 + kind);
        const pick = (n: number): number => rng() % n;
        /** 53-bit safe integer */
        const big = (): number => rng() * 2 ** 21 + (rng() >>> 11);
        /** Peer-controlled "64-bit" value: huge, unsafe, negative or fractional */
        const hostile = (): number => {
          switch (pick(6)) {
            case 0: return big();
            case 1: return big() * 4096; // above MAX_SAFE_INTEGER
            case 2: return -1 - pick(1000);
            case 3: return pick(1000) + 0.5;
            case 4: return rng();
            default: return Number.MAX_SAFE_INTEGER - pick(10);
          }
        };

        for (let step = 0; step < 3000; step++) {
          const op = pick(100);
          if (op < 55) {
            const gid = pick(4) === 0 ? hostile() : pick(60);
            const oid = pick(10) === 0 ? hostile() : pick(40);
            let ts: number | undefined;
            switch (pick(5)) {
              case 0:
                break;
              case 1:
                ts = hostile();
                break;
              default:
                ts = Number.isSafeInteger(gid) && Number.isSafeInteger(oid) && gid >= 0 && oid >= 0
                  ? (gid % 1000) * 1_000_000 + (oid % 1000) * 20_000
                  : 0;
                break;
            }
            // Upstream stamps anywhere from an hour ago to an hour ahead.
            const stamp = pick(6) === 0 ? h.clock.now() + pick(7_200_000) - 3_600_000 : undefined;
            h.buf.addFrame({
              groupId: gid,
              objectId: oid,
              data: new Uint8Array(pick(300)),
              isKeyframe: pick(4) === 0,
              locTimestamp: ts,
              locTimescale: pick(8) === 0 ? rng() : undefined,
              isDiscardable: pick(5) === 0,
              temporalLayerId: pick(4),
              spatialLayerId: pick(3),
              source: pick(10) === 0 ? 'repair' : 'primary',
              subgroupId: pick(3) === 0 ? undefined : pick(4) === 0 ? hostile() : pick(4),
              renditionBitrate: pick(20) === 0 ? big() : undefined,
              receivedAt: stamp,
            });
          } else if (op < 62) {
            h.buf.markGroupComplete(pick(60));
          } else if (op < 65) {
            h.buf.skipGroup(pick(60));
          } else if (op < 66) {
            h.buf.seekTo(pick(60));
          } else if (op < 70) {
            h.buf.tick();
          } else if (op < 72) {
            h.buf.reportDownstreamQueue(pick(10));
          } else if (op < 75) {
            const sg = pick(4) === 0 ? hostile() : pick(4);
            if (pick(2)) {
              h.buf.markSubgroupComplete(pick(60), sg);
            } else {
              h.buf.markSubgroupReset(pick(60), sg);
            }
          } else if (op < 78) {
            const g = pick(8) === 0 ? big() : pick(60);
            switch (pick(5)) {
              case 0: reference.onReleased(g, pick(2) === 0, pick(60_000_000)); break;
              case 1: reference.onObjectsMissing(g); break;
              case 2: reference.onGroupFinished(g); break;
              case 3: reference.onGroupDropped(g); break;
              default: reference.onSeek(g); break;
            }
          } else {
            h.advance(pick(40));
            clock.updateMasterTime(pick(60_000));
            released += h.pull(pick(16) + 1).length;
          }

          const bytes = h.buf.getBufferedBytes();
          if (bytes !== h.buf.recomputeBufferedBytes()) {
            expect.fail(`${where} step=${step}: byte counter drifted (${bytes})`);
          }
          if (bytes > maxBufferedBytes) expect.fail(`${where} step=${step}: ${bytes} bytes over budget`);
          if (h.buf.getGroupCount() > cap) expect.fail(`${where} step=${step}: ${h.buf.getGroupCount()} groups`);
        }

        // Health snapshot, ABR feedback and stats views stay coherent.
        const hh = h.buf.bufferHealth();
        const fb = h.buf.abrFeedback();
        expect(fb.lossRatio, where).toBeGreaterThanOrEqual(0);
        if (fb.deliveryRatio !== undefined) expect(fb.deliveryRatio, where).toBeGreaterThanOrEqual(0);
        expect(hh.bytes, where).toBe(h.buf.getBufferedBytes());
        expect(Object.keys(h.buf.getPolicy().getStats()).length, where).toBeGreaterThan(1);
      }
      // Sanity (not in Kairos): the streams actually exercise release.
      expect(released, `kind=${kind}`).toBeGreaterThan(0);
    }
  });

  it('subgroup-aware gaps never release out of order or after a group is dropped', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const h = new Harness(live(), { ...ROOMY, subgroupsPerGroup: 3 });
      const rng = mulberry32(seed);
      const last = new Map<number, number>();
      const dropped = new Set<number>();
      for (let step = 0; step < 2000; step++) {
        const op = rng() % 10;
        if (op < 6) {
          const gid = rng() % 6;
          const oid = rng() % 30;
          // A pruned group id would be a new group; keep ids unique.
          if (dropped.has(gid)) continue;
          const layer = oid % 4 === 0 ? 0 : oid % 2 === 0 ? 1 : 2;
          h.buf.addFrame({
            groupId: gid, objectId: oid, data: new Uint8Array([gid]),
            isKeyframe: oid === 0, temporalLayerId: layer, subgroupId: layer,
          });
        } else if (op === 6) {
          h.buf.markSubgroupReset(rng() % 6, rng() % 3);
        } else {
          h.advance(rng() % 30);
          for (const f of h.pull()) {
            const gid = f.data[0];
            if (dropped.has(gid)) expect.fail(`seed=${seed} step=${step}: released from dropped group ${gid}`);
            const prev = last.get(gid);
            if (prev !== undefined && !(f.objectId > prev)) {
              expect.fail(`seed=${seed} step=${step}: group ${gid} released ${f.objectId} after ${prev}`);
            }
            last.set(gid, f.objectId);
          }
          for (const e of h.events) {
            if (e.kind === 'GroupDropped') dropped.add(e.groupId);
          }
          h.events.length = 0;
        }
      }
    }
  });

  it('released objects within a group are strictly increasing', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const h = new Harness(live());
      const rng = mulberry32(seed);
      const last = new Map<number, number>();
      for (let step = 0; step < 2000; step++) {
        if (rng() % 3) {
          const gid = rng() % 6;
          const oid = rng() % 30;
          h.buf.addFrame({ groupId: gid, objectId: oid, data: new Uint8Array([gid]), isKeyframe: oid === 0 });
        } else {
          h.advance(rng() % 30);
          for (const f of h.pull()) {
            const gid = f.data[0];
            const prev = last.get(gid);
            if (prev !== undefined && !(f.objectId > prev)) {
              expect.fail(`seed=${seed} step=${step}: group ${gid} released ${f.objectId} after ${prev}`);
            }
            last.set(gid, f.objectId);
          }
        }
      }
    }
  });
});
