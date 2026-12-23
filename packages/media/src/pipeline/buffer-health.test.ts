// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Byte accounting, byte budget, BufferHealth and LOC normalization
 *
 * Port of Kairos `test/test_buffer_health.cpp`, driven by a MockTickProvider.
 *
 * Skipped / adapted:
 * - "PayloadSize / measures common payload types": the C++ PayloadSize trait
 *   (templates over vector / span / smart pointers) has no TS counterpart; the
 *   test is adapted to the buffer's default payload sizer (typed arrays,
 *   ArrayBuffer, string, other → 0) and the `payloadSize` config hook.
 * - "PlayoutBuffer move safety / a moved buffer keeps working": C++ move
 *   semantics only. The factory half of that suite is kept.
 * - `BufferHealth{}.fillRatio()`: TS BufferHealth is a plain snapshot whose
 *   `fillRatio` is a field; the "0 when there is no target / timing" case is
 *   asserted on a real snapshot instead.
 * - "epoch-scale nanosecond timestamps do not overflow": a JS number is exact
 *   only up to 2^53, so an epoch-ns timestamp (~1.79e18) is above
 *   MAX_LOC_TIMESTAMP and is documented to be stripped (undefined). The 90 kHz
 *   epoch case fits and is checked as in Kairos.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LOC_TIMESCALE,
  PlayoutBuffer,
  normalizeToMicros,
  type FrameEntry,
  type GroupState,
  type PlayoutBufferConfig,
} from './playout-buffer';
import type { ReleasePolicy, ReleasePolicyStats } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile, type LiveReleasePolicyConfig } from './live-release-policy';
import { VodReleasePolicy } from './vod-release-policy';
import { AudioReleasePolicy } from './audio-release-policy';
import { createPlayoutBufferFromPreset } from './catalog-policy';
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

  constructor(policy: ReleasePolicy<Payload>, buffer: Partial<PlayoutBufferConfig<Payload>> = {}) {
    this.buf = new PlayoutBuffer<Payload>(policy, { ...KAIROS_CAPS, ...buffer, tickProvider: this.clock });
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

describe('PayloadSize (adapted: default sizer and payloadSize hook)', () => {
  it('measures common payload types', () => {
    const sizeOf = <T>(data: T, payloadSize?: (d: T) => number): number => {
      const buf = new PlayoutBuffer<T>(new VodReleasePolicy<T>(), {
        tickProvider: new MockTickProvider(),
        ...(payloadSize ? { payloadSize } : {}),
      });
      buf.addFrame({ groupId: 0, objectId: 0, data, isKeyframe: true });
      return buf.getBufferedBytes();
    };
    expect(sizeOf(new Uint8Array(7))).toBe(7);
    expect(sizeOf(new Int16Array(4))).toBe(8);
    expect(sizeOf('abcd')).toBe(4);
    expect(sizeOf(new ArrayBuffer(5))).toBe(5);
    expect(sizeOf(new DataView(new ArrayBuffer(9)))).toBe(9);
    expect(sizeOf(42)).toBe(0);
    expect(sizeOf({ len: 123 }, (h) => h.len)).toBe(123);
  });
});

describe('Byte accounting', () => {
  it('counter stays exact through live release, catch-up, skip and prune', () => {
    const h = new Harness(live());
    const exact = (): boolean => h.buf.getBufferedBytes() === h.buf.recomputeBufferedBytes();

    for (let i = 0; i < 10; i++) expect(h.add(0, i, i === 0, undefined, 100 + i)).toBe(true);
    expect(h.buf.getBufferedBytes()).toBe(1045);
    h.advance(40);
    h.pull();
    expect(exact()).toBe(true);
    expect(h.buf.getBufferedBytes()).toBe(0);

    for (let g = 1; g < 10; g++) {
      expect(h.add(g, 0, true, undefined, 50)).toBe(true);
      expect(h.add(g, 1, false, undefined, 50)).toBe(true);
      if (g % 3 === 0) h.buf.skipGroup(g);
      expect(exact()).toBe(true);
    }
    h.advance(500);
    h.pull();
    h.buf.tick();
    h.pull();
    expect(exact()).toBe(true);
  });

  it('counter stays exact through VOD wait timeouts and audio trims', () => {
    const vod = new Harness(
      new VodReleasePolicy<Payload>({ minBufferFrames: 1, enablePacing: false, maxWaitTimeMs: 10 }),
      ROOMY,
    );
    expect(vod.add(0, 0, true, undefined, 10)).toBe(true);
    expect(vod.add(0, 2, false, undefined, 20)).toBe(true);
    expect(vod.add(1, 0, true, undefined, 30)).toBe(true);
    vod.pull();
    vod.advance(20);
    vod.pull();
    expect(vod.buf.getBufferedBytes()).toBe(vod.buf.recomputeBufferedBytes());
    expect(vod.buf.getBufferedBytes()).toBe(0);

    const audio = new Harness(new AudioReleasePolicy<Payload>({ adaptiveJitter: false }), ROOMY);
    expect(audio.add(0, 0, true, 0, 80)).toBe(true);
    audio.advance(41);
    audio.pull();
    for (let i = 1; i <= 30; i++) expect(audio.add(0, i, true, i * 20_000, 80)).toBe(true);
    audio.pull();
    expect(audio.buf.getBufferedBytes()).toBe(audio.buf.recomputeBufferedBytes());
    expect(audio.buf.getBufferedBytes()).toBeLessThan(30 * 80);
  });

  it('maxBufferedBytes refuses frames once full and reclaims terminal groups first', () => {
    const h = new Harness(live(), { maxBufferedBytes: 1000, maxGroups: 16 });
    expect(h.add(0, 0, true, undefined, 600)).toBe(true);
    expect(h.add(0, 1, false, undefined, 300)).toBe(true);
    expect(h.add(0, 2, false, undefined, 200)).toBe(false);
    expect(h.buf.getStats().droppedByteBudget).toBe(1);
    const e = h.first('FrameDropped');
    expect(e).toBeDefined();
    expect(e!.reason).toBe('ByteBudget');
    expect(e!.firstObjectId).toBe(2);

    // Skipping group 0 discards its frames immediately, freeing the budget.
    h.buf.skipGroup(0);
    expect(h.add(1, 0, true, undefined, 900)).toBe(true);
  });

  it('a custom policy that erases directly cannot cause spurious rejections', () => {
    class RawEraser implements ReleasePolicy<Payload> {
      readonly name = 'raw';
      private b!: PlayoutBuffer<Payload>;
      initialize(p: PlayoutBuffer<Payload>): void {
        this.b = p;
      }
      onFrameAdded(_f: FrameEntry<Payload>, _g: GroupState<Payload>): void {}
      onEndOfGroup(_gid: number, _g: GroupState<Payload>): void {}
      getReadyFrames(_max: number): FrameEntry<Payload>[] {
        const out: FrameEntry<Payload>[] = [];
        for (const g of this.b.getAllGroups().values()) {
          for (const f of g.frames.values()) out.push(f);
          g.frames.clear(); // bypasses takeFrame: counter goes stale
        }
        return out;
      }
      tick(_now: number): void {}
      getStats(): ReleasePolicyStats {
        return { policyName: this.name };
      }
      reset(): void {}
    }
    const buf = new PlayoutBuffer<Payload>(new RawEraser(), {
      ...ROOMY,
      maxBufferedBytes: 500,
      tickProvider: new MockTickProvider(),
    });
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array(400), isKeyframe: true })).toBe(true);
    expect(buf.getReadyFrames()).toHaveLength(1);
    expect(buf.getBufferedBytes()).toBe(400); // stale
    expect(buf.addFrame({ groupId: 0, objectId: 1, data: new Uint8Array(400), isKeyframe: false })).toBe(true);
    expect(buf.getBufferedBytes()).toBe(400); // resynchronized, then added
  });
});

describe('BufferHealth', () => {
  it('reports frames, bytes, groups and media span', () => {
    const cfg = liveConfigFromProfile('Interactive', { catalogFramerate: 25 });
    const h = new Harness(new LiveReleasePolicy<Payload>(cfg), { catalogFramerate: 25 });
    expect(h.add(0, 0, true, 1_000_000, 10)).toBe(true);
    expect(h.add(0, 1, false, 1_040_000, 10)).toBe(true);
    expect(h.add(1, 0, true, 1_080_000, 10)).toBe(true);
    const hh = h.buf.bufferHealth();
    expect(hh.frames).toBe(3);
    expect(hh.groups).toBe(2);
    expect(hh.bytes).toBe(30);
    expect(hh.hasMediaTiming).toBe(true);
    expect(hh.bufferedDurationMs).toBe(120); // 80 ms span + one 40 ms frame
    expect(hh.targetDelayMs).toBe(cfg.jitterDelay);
    expect(hh.fillRatio).toBeCloseTo(120 / cfg.jitterDelay);
    expect(hh.underrun).toBe(false);
  });

  it('without timestamps the duration is unknown', () => {
    const h = new Harness(live());
    expect(h.add(0, 0, true)).toBe(true);
    const hh = h.buf.bufferHealth();
    expect(hh.hasMediaTiming).toBe(false);
    expect(hh.bufferedDurationMs).toBe(0);
    expect(hh.fillRatio).toBe(0);
  });

  it('media time is normalized from the LOC timescale', () => {
    const h = new Harness(live());
    expect(h.buf.addFrame({
      groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true,
      locTimestamp: 90_000, locTimescale: 90_000,
    })).toBe(true);
    expect(h.buf.addFrame({
      groupId: 0, objectId: 1, data: new Uint8Array([1]), isKeyframe: false,
      locTimestamp: 99_000, locTimescale: 90_000,
    })).toBe(true);
    expect(h.buf.bufferHealth().bufferedDurationMs).toBe(100);
    h.advance(40);
    const out = h.pull();
    expect(out).toHaveLength(2);
    expect(out[0].mediaTimeUs).toBe(1_000_000);
    expect(out[1].mediaTimeUs).toBe(1_100_000);
  });
});

describe('normalizeToMicros', () => {
  it('common timescales', () => {
    expect(normalizeToMicros(90_000, 90_000)).toBe(1_000_000);
    expect(normalizeToMicros(48_000, 48_000)).toBe(1_000_000);
    expect(normalizeToMicros(1_500, 1_000)).toBe(1_500_000);
    expect(normalizeToMicros(12_345, DEFAULT_LOC_TIMESCALE)).toBe(12_345);
    expect(normalizeToMicros(12_345, 0)).toBe(12_345);
  });

  it('epoch-scale timestamps do not overflow (ns above 2^53 is stripped)', () => {
    const ms90k = 161_100_000_000_000; // epoch seconds * 90 kHz
    expect(normalizeToMicros(ms90k, 90_000)).toBe(1_790_000_000_000_000);
    // Kairos: 1'790'000'000'123'456'789 ns → 1'790'000'000'123'456 µs. Not
    // representable as a JS number; documented to be stripped.
    expect(normalizeToMicros(Number(1_790_000_000_123_456_789n), 1_000_000_000)).toBeUndefined();
  });
});

describe('PlayoutBuffer factory', () => {
  it('factory-returned buffers are usable', () => {
    const buf = createPlayoutBufferFromPreset<Payload>('video-call', { tickProvider: new MockTickProvider() });
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true })).toBe(true);
    expect(buf.getGroupCount()).toBe(1);
  });
});
