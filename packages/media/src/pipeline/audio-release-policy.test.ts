// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview AudioReleasePolicy: media-clock scheduling, concealment, latency control
 *
 * Mirrors Kairos `test/test_audio_release_policy.cpp`, driven by a
 * MockTickProvider exactly like the Kairos `Harness` (roomyConfig: 64
 * groups / 1000 frames per group).
 *
 * Adaptations:
 * - "defaults validate" / "bad values rejected": TS has no
 *   `AudioReleasePolicyConfig::validate()`; the equivalent is
 *   `sanitizeAudioConfig`, which clamps or falls back instead of rejecting.
 *   The tests assert the defaults are kept and bad values are neutralized.
 * - Kairos `policyStats().find("playback_rate" | "sync_drops" | "sync_holds")`
 *   maps to the typed `AudioPolicyStats` from `policy.getStats()`.
 * - "adaptive jitter raises the playout target": Kairos uses
 *   `std::mt19937{5}`; a seeded LCG generates the same uniform [0, 60] ms
 *   jitter distribution (the bounds asserted are statistical, not seed-exact).
 *
 * Skipped: none.
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, type FrameEntry } from './playout-buffer';
import {
  AudioReleasePolicy,
  DEFAULT_AUDIO_POLICY_CONFIG,
  sanitizeAudioConfig,
  type AudioReleasePolicyConfig,
} from './audio-release-policy';
import { MockTickProvider } from './tick-provider';
import { PlaybackClockBinding, SharedPlaybackClock } from './shared-playback-clock';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

const kBase = 5_000_000_000; // arbitrary media origin (µs)
const kFrame = 20_000; // 20 ms Opus frames

function fixedConfig(): Partial<AudioReleasePolicyConfig> {
  return { adaptiveJitter: false, jitterDelay: 40 };
}

class AudioHarness {
  readonly clock = new MockTickProvider();
  readonly policy: AudioReleasePolicy<Uint8Array>;
  readonly buffer: PlayoutBuffer<Uint8Array>;
  readonly events: PlayoutEvent[] = [];

  constructor(config: Partial<AudioReleasePolicyConfig> = fixedConfig()) {
    this.policy = new AudioReleasePolicy<Uint8Array>(config);
    this.buffer = new PlayoutBuffer<Uint8Array>(this.policy, {
      tickProvider: this.clock,
      maxGroups: 64,
      maxFramesPerGroup: 1000,
    });
    this.buffer.setEventSink((e) => this.events.push({ ...e }));
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  add(gid: number, oid: number, key: boolean, tsUs?: number): boolean {
    return this.buffer.addFrame({
      groupId: gid,
      objectId: oid,
      data: new Uint8Array(1).fill(oid & 0xff),
      isKeyframe: key,
      locTimestamp: tsUs,
    });
  }

  pull(max = 100): FrameEntry<Uint8Array>[] {
    return this.buffer.getReadyFrames(max);
  }

  /** Frame `i` of the stream: 10 frames per group, LOC media time i*20 ms */
  frame(i: number, timed = true): boolean {
    return this.add(Math.trunc(i / 10), i % 10, true, timed ? kBase + i * kFrame : undefined);
  }

  /** Advance in 1 ms steps, pulling each step; returns frame indices released */
  run(ms: number): number[] {
    const out: number[] = [];
    for (let t = 0; t < ms; t++) {
      this.advance(1);
      for (const f of this.pull(16)) {
        out.push(Math.trunc((f.mediaTimeUs! - kBase) / kFrame));
      }
    }
    return out;
  }

  count(kind: PlayoutEventKind, reason?: DropReason): number {
    return this.events.filter((e) => e.kind === kind && (reason === undefined || e.reason === reason)).length;
  }

  first(kind: PlayoutEventKind): PlayoutEvent | undefined {
    return this.events.find((e) => e.kind === kind);
  }
}

/** Deterministic uniform integer generator in [lo, hi] (Park–Miller LCG) */
function seededInts(seed: number, lo: number, hi: number): () => number {
  let s = seed;
  return () => {
    s = (s * 48271) % 2147483647;
    return lo + (s % (hi - lo + 1));
  };
}

describe('AudioReleasePolicy - config', () => {
  it('defaults validate', () => {
    const c = sanitizeAudioConfig();
    expect(c).toEqual({ ...DEFAULT_AUDIO_POLICY_CONFIG, jitterEstimator: { ...DEFAULT_AUDIO_POLICY_CONFIG.jitterEstimator } });
    expect(c.frameDurationUs).toBeGreaterThan(0);
    expect(c.adaptiveJitter).toBe(true);
  });

  it('bad values rejected', () => {
    // Kairos rejects; TS clamps a zero frame duration to its 100 µs floor
    // and falls back to the default for an out-of-range rate adjustment.
    let c = sanitizeAudioConfig({ ...fixedConfig(), frameDurationUs: 0 });
    expect(c.frameDurationUs).toBeGreaterThan(0);
    c = sanitizeAudioConfig({ ...fixedConfig(), maxRateAdjust: 0.6 });
    expect(c.maxRateAdjust).toBe(DEFAULT_AUDIO_POLICY_CONFIG.maxRateAdjust);
  });
});

describe('AudioReleasePolicy - scheduling', () => {
  it('first frame plays one playout delay after arrival', () => {
    const h = new AudioHarness();
    expect(h.frame(0)).toBe(true);
    h.advance(39);
    expect(h.pull()).toHaveLength(0);
    h.advance(1);
    const out = h.pull();
    expect(out).toHaveLength(1);
    expect(out[0].mediaTimeUs).toBe(kBase);
    expect(h.policy.isPlaying()).toBe(true);
    expect(h.buffer.getPolicyName()).toBe('audio');
  });

  it('steady stream: every frame exactly once, on its media-clock slot', () => {
    const h = new AudioHarness();
    const released: number[] = [];
    for (let i = 0; i < 50; i++) {
      expect(h.frame(i)).toBe(true);
      released.push(...h.run(20));
    }
    expect(released.length).toBeGreaterThanOrEqual(47);
    released.forEach((v, i) => expect(v).toBe(i));
    expect(h.count('ObjectsMissing')).toBe(0);
    expect(h.policy.getConcealedFrames()).toBe(0);
    // Level hovers around the playout delay.
    expect(h.policy.getBufferLevel()).toBeGreaterThanOrEqual(20);
    expect(h.policy.getBufferLevel()).toBeLessThanOrEqual(60);
  });

  it('reordered arrival during pre-roll starts at the earliest frame', () => {
    const h = new AudioHarness();
    expect(h.frame(1)).toBe(true);
    h.advance(5);
    expect(h.frame(0)).toBe(true);
    expect(h.run(80)).toEqual([0, 1]);
    expect(h.policy.getLateDrops()).toBe(0);
  });

  it('one object per group is handled (groups complete and prune)', () => {
    const h = new AudioHarness();
    for (let i = 0; i < 40; i++) {
      expect(h.add(i, 0, true, kBase + i * kFrame)).toBe(true);
      h.run(20);
    }
    expect(h.buffer.getGroupCount()).toBeLessThanOrEqual(64);
    expect(h.buffer.getStats().groupsCompleted).toBeGreaterThanOrEqual(30);
  });

  it('frames without timestamps are paced and stamped with synthesized media time', () => {
    const h = new AudioHarness();
    for (let i = 0; i < 5; i++) expect(h.frame(i, false)).toBe(true);
    h.advance(40);
    const first = h.pull();
    expect(first).toHaveLength(1);
    h.advance(20);
    const second = h.pull();
    expect(second).toHaveLength(1);
    expect(second[0].mediaTimeUs! - first[0].mediaTimeUs!).toBe(kFrame);
  });
});

describe('AudioReleasePolicy - loss handling', () => {
  it('a missing frame is concealed at its due time with exact media span', () => {
    const h = new AudioHarness();
    expect(h.frame(0)).toBe(true);
    expect(h.frame(1)).toBe(true);
    expect(h.frame(3)).toBe(true);
    expect(h.run(110)).toEqual([0, 1, 3]); // slot 4 (end of stream) is due at 120
    expect(h.count('ObjectsMissing', 'Concealed')).toBe(1);
    const e = h.first('ObjectsMissing')!;
    expect(e.mediaTimeUs).toBe(kBase + 2 * kFrame);
    expect(e.durationUs).toBe(kFrame);
    expect(e.count).toBe(1);
    expect(h.policy.getConcealedFrames()).toBe(1);
  });

  it('a frame arriving after its slot was concealed is dropped as late', () => {
    const h = new AudioHarness();
    expect(h.frame(0)).toBe(true);
    expect(h.frame(1)).toBe(true);
    expect(h.frame(3)).toBe(true);
    h.run(85); // slot 2 (due at 80 ms) concealed
    expect(h.frame(2)).toBe(true);
    h.run(40);
    expect(h.policy.getLateDrops()).toBe(1);
    expect(h.count('FrameDropped', 'LateArrival')).toBe(1);
  });

  it('starvation conceals up to maxConcealment, then Underrun and re-anchor', () => {
    const h = new AudioHarness();
    for (let i = 0; i < 3; i++) expect(h.frame(i)).toBe(true);
    h.run(300);
    expect(h.count('Underrun')).toBe(1);
    expect(h.buffer.getStats().underruns).toBe(1);
    expect(h.policy.isPlaying()).toBe(false);
    expect(h.buffer.bufferHealth().underrun).toBe(true);
    // 100 ms of concealment = 5 slots before giving up.
    expect(h.policy.getConcealedFrames()).toBe(5);

    // The stream comes back much later: re-anchor, no late drops, Resumed.
    expect(h.frame(100)).toBe(true);
    expect(h.run(39)).toEqual([]);
    expect(h.run(2)).toEqual([100]);
    expect(h.count('Resumed')).toBe(1);
    expect(h.buffer.bufferHealth().underrun).toBe(false);
  });

  it('a gap longer than maxConcealment stops concealing and jumps', () => {
    const h = new AudioHarness();
    expect(h.frame(0)).toBe(true);
    expect(h.frame(10)).toBe(true); // 180 ms gap: within the latency ceiling, beyond concealment
    expect(h.run(150)).toEqual([0]);
    expect(h.run(20)).toEqual([10]); // played at 160 ms instead of 240 ms
    expect(h.policy.getConcealedFrames()).toBe(5);
    expect(h.count('Underrun')).toBe(0);
  });

  it('a gap beyond the latency ceiling is jumped at once and reported', () => {
    const h = new AudioHarness();
    expect(h.frame(0)).toBe(true);
    expect(h.frame(40)).toBe(true); // 780 ms gap
    expect(h.run(42)).toEqual([0, 40]);
    expect(h.policy.getConcealedFrames()).toBe(0);
    const e = h.first('ObjectsMissing');
    expect(e).toBeDefined();
    expect(e!.reason).toBe('LatencyTrim');
    expect(e!.mediaTimeUs).toBe(kBase + kFrame);
    expect(e!.durationUs).toBe(39 * kFrame);
  });
});

describe('AudioReleasePolicy - latency control', () => {
  it('a burst far beyond the target is trimmed back to it', () => {
    const h = new AudioHarness();
    expect(h.frame(0)).toBe(true);
    h.run(41);
    for (let i = 1; i <= 30; i++) expect(h.frame(i)).toBe(true); // 600 ms arrive at once
    h.run(1);
    expect(h.policy.getLatencyTrims()).toBe(1);
    const e = h.first('FrameDropped');
    expect(e).toBeDefined();
    expect(e!.reason).toBe('LatencyTrim');
    expect(e!.count).toBeGreaterThanOrEqual(25);
    expect(h.policy.getBufferLevel()).toBeLessThanOrEqual(60);
  });

  it('rate hint stays at 1.0 when disabled', () => {
    const h = new AudioHarness();
    expect(h.frame(0)).toBe(true);
    h.run(41);
    for (let i = 1; i <= 8; i++) expect(h.frame(i)).toBe(true);
    h.run(1);
    expect(h.policy.getPlaybackRate()).toBeCloseTo(1.0, 9);
  });

  it('rate hint speeds up above target and slows down below it', () => {
    const h = new AudioHarness({ ...fixedConfig(), maxRateAdjust: 0.05 });
    expect(h.frame(0)).toBe(true);
    h.run(41);
    for (let i = 1; i <= 8; i++) expect(h.frame(i)).toBe(true); // ~160 ms queued vs 40 target
    h.run(1);
    expect(h.policy.getPlaybackRate()).toBeGreaterThan(1.0);
    expect(h.policy.getPlaybackRate()).toBeLessThanOrEqual(1.05 + 1e-9);

    // Drain until the buffer is nearly empty: rate drops below nominal.
    h.run(170);
    expect(h.policy.getPlaybackRate()).toBeLessThan(1.0);
    expect(h.policy.getPlaybackRate()).toBeGreaterThanOrEqual(0.95 - 1e-9);
    expect(h.policy.getStats().playbackRate).toBeCloseTo(h.policy.getPlaybackRate(), 9);
  });

  it('adaptive jitter raises the playout target on a jittery path', () => {
    const h = new AudioHarness({ jitterDelay: 20 }); // adaptive by default
    const jit = seededInts(5, 0, 60);
    const arrivals: Array<[number, number]> = []; // (arrival ms, frame index)
    for (let i = 0; i < 400; i++) arrivals.push([i * 20 + jit(), i]);
    arrivals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    let next = 0;
    for (let t = 0; t < 400 * 20 + 200; t++) {
      while (next < arrivals.length && arrivals[next][0] <= t) {
        h.frame(arrivals[next++][1]);
      }
      h.advance(1);
      h.pull(16);
    }
    expect(h.policy.targetDelayMs()).toBeGreaterThanOrEqual(50);
    expect(h.policy.targetDelayMs()).toBeLessThanOrEqual(75);
    expect(h.buffer.bufferHealth().targetDelayMs).toBe(h.policy.targetDelayMs());
    const est = h.policy.getJitterEstimator();
    expect(est).not.toBeNull();
    expect(est!.isWarm()).toBe(true);
  });
});

describe('AudioReleasePolicy - clock and seek', () => {
  it('as master, released frames advance the shared clock', () => {
    const h = new AudioHarness();
    const clock = new SharedPlaybackClock(1);
    expect(h.buffer.attachClock(PlaybackClockBinding.master(clock.asMaster()))).toBe(true);
    for (let i = 0; i < 3; i++) expect(h.frame(i)).toBe(true);
    h.run(90);
    expect(clock.getMasterTime()).toBe(Math.trunc((kBase + 2 * kFrame) / 1000));
  });

  it('as slave, frames behind the master are discarded and ahead are held', () => {
    const h = new AudioHarness();
    const clock = new SharedPlaybackClock(1, { maxAheadMs: 30, maxBehindMs: 30 });
    expect(h.buffer.attachClock(PlaybackClockBinding.slave(clock.asSlave(), 'discard'))).toBe(true);

    clock.updateMasterTime(Math.trunc((kBase + 100_000) / 1000));
    expect(h.frame(0)).toBe(true); // 100 ms behind master → discard
    expect(h.frame(5)).toBe(true); // on time
    h.run(200);
    expect(h.count('FrameDropped', 'SyncBehind')).toBe(1);
    expect(h.policy.getStats().syncDrops).toBe(1);

    expect(h.frame(20)).toBe(true); // 300 ms ahead of master → held
    h.run(400);
    expect(h.policy.getStats().syncHolds).toBeGreaterThan(0);
    expect(h.buffer.bufferHealth().frames).toBe(1);
  });

  it('seek re-anchors the schedule on the next arrival', () => {
    const h = new AudioHarness();
    for (let i = 0; i < 5; i++) expect(h.frame(i)).toBe(true);
    h.run(60);
    h.buffer.seekTo(10);
    expect(h.policy.isPlaying()).toBe(false);
    expect(h.frame(100)).toBe(true); // group 10
    expect(h.run(41)).toEqual([100]);
    expect(h.policy.getLateDrops()).toBe(0);
  });
});
