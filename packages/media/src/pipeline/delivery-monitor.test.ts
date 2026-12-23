// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview DeliveryMonitor unit tests and PlayoutBuffer ABR feedback
 *
 * Mirrors Kairos `test/test_delivery_monitor.cpp`.
 *
 * Adaptations:
 * - Wall-clock `time_point`s are ms numbers; Kairos `kT0` (1000 s) is
 *   1_000_000 ms. Transitions are 'none' | 'fell-behind' | 'recovered'.
 * - Kairos `Harness::advanceUs` (wall time only, no ticks) maps to
 *   `MockTickProvider.setNow(now + us / 1000)`; `Harness::advance` to
 *   `advanceBy`.
 * - `abrFeedback().targetDelay` / `lossRatio()` map to `targetDelayMs` /
 *   `lossRatio`; `deliveryMonitor()` to `getDeliveryMonitor()`.
 *
 * Skipped:
 * - "validate() rejects inverted hysteresis": TS has no
 *   `DeliveryMonitorConfig.validate()`; configs are only sanitized
 *   (covered by "degenerate configuration is sanitized").
 */

import { describe, it, expect } from 'vitest';
import { DeliveryMonitor, type DeliveryTransition } from './delivery-monitor';
import { PlayoutBuffer } from './playout-buffer';
import type { ReleasePolicy } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile } from './live-release-policy';
import { VodReleasePolicy } from './vod-release-policy';
import { MockTickProvider } from './tick-provider';
import type { PlayoutEvent, PlayoutEventKind } from './playout-events';

const T0 = 1_000_000;

interface Cursor {
  mediaUs: number;
  wall: number;
}

/**
 * Feed `seconds` of 30 fps media delivered at `speed` × real time.
 * Returns every non-'none' transition.
 */
function feed(m: DeliveryMonitor, seconds: number, speed: number, c: Cursor, bitrate?: number): DeliveryTransition[] {
  const out: DeliveryTransition[] = [];
  const frames = Math.trunc(seconds * 30 * speed);
  const wallStepMs = Math.trunc(33_333 / speed) / 1000;
  for (let i = 0; i < frames; i++) {
    c.wall += wallStepMs;
    c.mediaUs += 33_333;
    const t = m.observe(c.wall, c.mediaUs, bitrate);
    if (t !== 'none') out.push(t);
  }
  return out;
}

const cursor = (): Cursor => ({ mediaUs: 0, wall: T0 });

describe('DeliveryMonitor', () => {
  it('real-time delivery settles in KeepingUp without a transition event', () => {
    const m = new DeliveryMonitor();
    const c = cursor();
    expect(m.state()).toBe('Unknown');
    expect(feed(m, 5.0, 1.0, c)).toEqual([]);
    expect(m.state()).toBe('KeepingUp');
    expect(m.ratio()).toBeDefined();
    expect(m.ratio()!).toBeCloseTo(1.0, 1);
  });

  it('sub-real-time delivery falls behind, then recovers', () => {
    const m = new DeliveryMonitor();
    const c = cursor();
    feed(m, 3.0, 1.0, c);
    let t = feed(m, 4.0, 0.8, c);
    expect(t).toEqual(['fell-behind']);
    expect(m.state()).toBe('FallingBehind');
    expect(Math.abs(m.ratio()! - 0.8)).toBeLessThan(0.8 * 0.05);

    t = feed(m, 4.0, 1.0, c);
    expect(t).toEqual(['recovered']);
  });

  it('a brief slow burst does not flip the state', () => {
    const m = new DeliveryMonitor();
    const c = cursor();
    feed(m, 3.0, 1.0, c);
    // 150 ms at half rate: whichever windows it straddles stay above 0.95.
    expect(feed(m, 0.15, 0.5, c)).toEqual([]);
    expect(feed(m, 3.0, 1.0, c)).toEqual([]);
    expect(m.state()).toBe('KeepingUp');
  });

  it('a ratio inside the hysteresis band holds the current state', () => {
    const m = new DeliveryMonitor();
    const c = cursor();
    feed(m, 3.0, 0.7, c);
    expect(m.state()).toBe('FallingBehind');
    expect(feed(m, 5.0, 0.97, c)).toEqual([]);
    expect(m.state()).toBe('FallingBehind');
  });

  it('poll detects a complete stall', () => {
    const m = new DeliveryMonitor();
    const c = cursor();
    feed(m, 3.0, 1.0, c);
    expect(m.poll(c.wall + 1100)).toBe('none');
    expect(m.poll(c.wall + 2200)).toBe('fell-behind');
    expect(m.ratio()).toBeCloseTo(0, 6);
  });

  it('reordered arrivals do not distort the ratio (frontier is the max)', () => {
    const m = new DeliveryMonitor();
    let wall = T0;
    let media = 0;
    for (let i = 0; i < 300; i++) {
      wall += 33.333;
      media += 33_333;
      // every third frame arrives carrying an older timestamp
      const ts = i % 3 === 2 ? media - 500_000 : media;
      m.observe(wall, ts);
    }
    expect(Math.abs(m.ratio()! - 1.0)).toBeLessThan(0.05);
  });

  it('a media jump beyond maxMediaJump is ignored as a discontinuity', () => {
    const m = new DeliveryMonitor();
    const c = cursor();
    feed(m, 3.0, 1.0, c);
    const before = m.ratio()!;
    c.mediaUs += 60_000_000; // publisher timestamp reset / seek
    feed(m, 1.05, 1.0, c);
    expect(Math.abs(m.ratio()! - before)).toBeLessThan(before * 0.05);
    expect(m.state()).toBe('KeepingUp');
  });

  it('a rendition change restarts the measurement and counts a switch', () => {
    const m = new DeliveryMonitor();
    const c = cursor();
    feed(m, 3.0, 1.0, c, 2_000_000);
    expect(m.renditionBitrate()).toBe(2_000_000);
    expect(m.renditionSwitches()).toBe(0);
    m.observe(c.wall + 1, c.mediaUs + 1, 800_000);
    expect(m.renditionBitrate()).toBe(800_000);
    expect(m.renditionSwitches()).toBe(1);
    expect(m.state()).toBe('Unknown');
    expect(m.ratio()).toBeUndefined();
  });

  it('degenerate configuration is sanitized, never divides by zero', () => {
    const m = new DeliveryMonitor({ window: 0, behindRatio: -1.0, recoveredRatio: -5.0, confirmWindows: 0 });
    expect(m.config().window).toBeGreaterThan(0);
    expect(m.config().confirmWindows).toBeGreaterThanOrEqual(1);
    expect(m.config().behindRatio).toBeLessThanOrEqual(m.config().recoveredRatio);
    const c = cursor();
    feed(m, 1.0, 1.0, c);
    expect(m.ratio()).toBeDefined();
  });
});

describe('PlayoutBuffer - ABR feedback', () => {
  interface Harness {
    buffer: PlayoutBuffer<Uint8Array>;
    clock: MockTickProvider;
    events: PlayoutEvent[];
  }

  /** Kairos roomyConfig() with maxLatency 5000 and catch-up effectively off */
  const abrConfig = () => liveConfigFromProfile('Interactive', { maxLatency: 5000, catchUpThreshold: 1000 });

  function makeHarness(policy: ReleasePolicy<Uint8Array> = new LiveReleasePolicy<Uint8Array>(abrConfig())): Harness {
    const clock = new MockTickProvider();
    const buffer = new PlayoutBuffer<Uint8Array>(policy, { tickProvider: clock, maxGroups: 64, maxFramesPerGroup: 1000 });
    const events: PlayoutEvent[] = [];
    buffer.setEventSink((e) => events.push({ ...e }));
    return { buffer, clock, events };
  }

  const count = (h: Harness, kind: PlayoutEventKind): number => h.events.filter((e) => e.kind === kind).length;
  const first = (h: Harness, kind: PlayoutEventKind): PlayoutEvent | undefined => h.events.find((e) => e.kind === kind);

  interface StreamPos {
    gid: number;
    oid: number;
    mediaUs: number;
  }

  /** 30 fps frames of 1 s groups, arriving at `speed` × real time. */
  function stream(h: Harness, p: StreamPos, seconds: number, speed: number, bitrate: number | undefined): void {
    const frames = Math.trunc(seconds * 30 * speed);
    for (let i = 0; i < frames; i++) {
      h.clock.setNow(h.clock.now() + Math.trunc(33_333 / speed) / 1000);
      expect(h.buffer.addFrame({
        groupId: p.gid, objectId: p.oid, data: new Uint8Array([1]), isKeyframe: p.oid === 0,
        locTimestamp: p.mediaUs, renditionBitrate: bitrate,
      })).toBe(true);
      p.mediaUs += 33_333;
      if (++p.oid === 30) {
        h.buffer.markGroupComplete(p.gid);
        p.gid++;
        p.oid = 0;
      }
      h.buffer.getReadyFrames(100);
    }
  }

  const start = (): StreamPos => ({ gid: 0, oid: 0, mediaUs: 0 });

  it('abrFeedback reports rendition, delivery and buffer level', () => {
    const h = makeHarness();
    stream(h, start(), 4.0, 1.0, 2_500_000);
    const fb = h.buffer.abrFeedback();
    expect(fb.renditionBitrate).toBe(2_500_000);
    expect(fb.delivery).toBe('KeepingUp');
    expect(fb.deliveryRatio).toBeDefined();
    expect(Math.abs(fb.deliveryRatio! - 1.0)).toBeLessThan(0.05);
    expect(fb.targetDelayMs).toBe(abrConfig().jitterDelay);
    expect(fb.framesReceived).toBe(120);
    expect(fb.lossRatio).toBeCloseTo(0, 6);
    expect(count(h, 'FallingBehind')).toBe(0);
  });

  it('FallingBehind / DeliveryRecovered carry the rendition bitrate and ratio', () => {
    const h = makeHarness();
    const p = start();
    stream(h, p, 3.0, 1.0, 4_000_000);
    stream(h, p, 4.0, 0.7, 4_000_000);
    const fell = first(h, 'FallingBehind');
    expect(fell).toBeDefined();
    expect(fell!.renditionBitrate).toBe(4_000_000);
    expect(fell!.deliveryRatio).toBeDefined();
    expect(fell!.deliveryRatio!).toBeLessThan(0.95);
    expect(h.buffer.abrFeedback().delivery).toBe('FallingBehind');

    stream(h, p, 4.0, 1.0, 4_000_000);
    expect(count(h, 'DeliveryRecovered')).toBe(1);
  });

  it('counters are attributed to the rendition since the last switch', () => {
    const h = makeHarness();
    const p = start();
    stream(h, p, 1.0, 1.0, 4_000_000);
    // already released -> dropped
    expect(h.buffer.addFrame({ groupId: 0, objectId: 5, data: new Uint8Array([1]), isKeyframe: false })).toBe(false);
    expect(h.buffer.abrFeedback().framesDropped).toBe(1);

    // Switch down: next group carries the lower bitrate.
    if (p.oid !== 0) {
      h.buffer.markGroupComplete(p.gid);
      p.gid++;
      p.oid = 0;
    }
    stream(h, p, 1.0, 1.0, 1_000_000);
    const fb = h.buffer.abrFeedback();
    expect(fb.renditionBitrate).toBe(1_000_000);
    expect(fb.renditionSwitches).toBe(1);
    expect(fb.framesDropped).toBe(0);
    expect(fb.framesReceived).toBe(30);
  });

  it("GroupDropped events carry the dropped group's rendition", () => {
    const h = makeHarness();
    expect(h.buffer.addFrame({
      groupId: 3, objectId: 0, data: new Uint8Array([1]), isKeyframe: true, renditionBitrate: 900_000,
    })).toBe(true);
    h.buffer.skipGroup(3);
    const ev = first(h, 'GroupDropped');
    expect(ev).toBeDefined();
    expect(ev!.renditionBitrate).toBe(900_000);
  });

  it('repaired frames do not feed the delivery measurement', () => {
    const h = makeHarness();
    for (let i = 0; i < 90; i++) {
      h.clock.advanceBy(33);
      expect(h.buffer.addRepairedFrame({
        groupId: 0, objectId: i, data: new Uint8Array([1]), isKeyframe: i === 0, locTimestamp: i * 33_333,
      })).toBe(true);
    }
    expect(h.buffer.getDeliveryMonitor().ratio()).toBeUndefined();
  });

  it('a seek restarts the delivery measurement', () => {
    const h = makeHarness();
    const p = start();
    stream(h, p, 3.0, 1.0, undefined);
    expect(h.buffer.abrFeedback().delivery).toBe('KeepingUp');
    h.buffer.seekTo(p.gid);
    expect(h.buffer.abrFeedback().delivery).toBe('Unknown');
  });

  it('a finished VOD track is not reported as falling behind', () => {
    const h = makeHarness(new VodReleasePolicy<Uint8Array>({ minBufferFrames: 1, enablePacing: false, endGroupId: 0 }));
    for (let i = 0; i < 60; i++) {
      h.clock.advanceBy(33);
      expect(h.buffer.addFrame({
        groupId: 0, objectId: i, data: new Uint8Array([1]), isKeyframe: i === 0, locTimestamp: i * 33_333,
      })).toBe(true);
      h.buffer.getReadyFrames(100);
    }
    h.buffer.markGroupComplete(0);
    for (let i = 0; i < 10; i++) h.buffer.getReadyFrames(100);
    expect(count(h, 'EndOfTrack')).toBe(1);
    for (let i = 0; i < 10; i++) {
      h.clock.advanceBy(1000);
      h.buffer.getReadyFrames(100);
    }
    expect(count(h, 'FallingBehind')).toBe(0);
  });
});
