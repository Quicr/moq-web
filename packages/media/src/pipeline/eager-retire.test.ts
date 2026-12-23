// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview PlayoutBuffer.retireTerminalPrefix and the audio policy's
 * eager pruning of one-object-per-group tracks
 *
 * Port of Kairos `test/test_eager_retire.cpp`, driven by a MockTickProvider.
 * Kairos `retiredBelow()` → `getRetiredBelow()`, `hasGroup(g)` →
 * `getGroup(g) !== undefined`.
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, type FrameEntry, type PlayoutBufferConfig } from './playout-buffer';
import type { ReleasePolicy } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile } from './live-release-policy';
import { AudioReleasePolicy } from './audio-release-policy';
import { MockTickProvider } from './tick-provider';
import type { DropReason, PlayoutEvent, PlayoutEventKind } from './playout-events';

type Payload = Uint8Array;

/** Kairos `roomyConfig()` caps */
const ROOMY = { maxGroups: 64, maxFramesPerGroup: 1000 };

class Harness {
  readonly clock = new MockTickProvider();
  readonly events: PlayoutEvent[] = [];
  readonly buf: PlayoutBuffer<Payload>;

  constructor(policy: ReleasePolicy<Payload>, buffer: Partial<PlayoutBufferConfig<Payload>> = ROOMY) {
    this.buf = new PlayoutBuffer<Payload>(policy, { ...buffer, tickProvider: this.clock });
    this.buf.setEventSink((e) => this.events.push({ ...e }));
  }

  advance(ms: number): void {
    this.clock.advanceBy(ms);
  }

  add(gid: number, oid: number, key: boolean, tsUs?: number): boolean {
    return this.buf.addFrame({
      groupId: gid,
      objectId: oid,
      data: new Uint8Array([oid & 0xff]),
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
}

class AudioHarness extends Harness {
  constructor() {
    super(new AudioReleasePolicy<Payload>({ adaptiveJitter: false, jitterDelay: 40 }), ROOMY);
  }

  /** One 20 ms Opus frame per group, arriving on time */
  play(from: number, count: number): void {
    for (let g = from; g < from + count; g++) {
      expect(this.add(g, 0, true, g * 20_000)).toBe(true);
      this.advance(20);
      this.pull();
    }
  }
}

function livePolicy(): LiveReleasePolicy<Payload> {
  return new LiveReleasePolicy<Payload>(liveConfigFromProfile('Interactive'));
}

describe('Eager group retirement', () => {
  it('audio keeps the group map O(1) instead of maxActiveGroups', () => {
    const h = new AudioHarness();
    h.play(0, 500);
    expect(h.buf.getGroupCount()).toBeLessThanOrEqual(4);
    expect(h.buf.getRetiredBelow()).toBeGreaterThanOrEqual(490);
    expect(h.buf.getStats().groupsCompleted).toBeGreaterThanOrEqual(490);
  });

  it('a frame for a retired group is refused as LateArrival', () => {
    const h = new AudioHarness();
    h.play(0, 50);
    const below = h.buf.getRetiredBelow();
    expect(below).toBeGreaterThan(10);
    expect(h.add(5, 0, true, 5 * 20_000)).toBe(false);
    expect(h.count('FrameDropped', 'LateArrival')).toBe(1);
    expect(h.buf.getGroupCount()).toBeLessThanOrEqual(4);
  });

  it('seeking back lowers the watermark so older groups are accepted', () => {
    const h = new AudioHarness();
    h.play(0, 50);
    h.buf.seekTo(10);
    expect(h.buf.getRetiredBelow()).toBeLessThanOrEqual(10);
    expect(h.add(10, 0, true, 10 * 20_000)).toBe(true);
    expect(h.add(9, 0, true, 9 * 20_000)).toBe(false); // below the seek floor
  });

  it('reset clears the watermark', () => {
    const h = new AudioHarness();
    h.play(0, 20);
    h.buf.reset();
    expect(h.buf.getRetiredBelow()).toBe(0);
    expect(h.add(1, 0, true, 20_000)).toBe(true);
  });

  it('only the terminal prefix below the active group is retired', () => {
    const h = new Harness(livePolicy());
    expect(h.add(1, 0, true)).toBe(true);
    expect(h.add(2, 0, true)).toBe(true);
    expect(h.add(3, 0, true)).toBe(true);
    h.buf.skipGroup(1);
    h.buf.setActiveGroupId(3);
    h.buf.skipGroup(2);
    expect(h.buf.retireTerminalPrefix()).toBe(2);
    expect(h.buf.getRetiredBelow()).toBe(3);
    expect(h.buf.getGroup(3)).toBeDefined();

    // Group 3 is active and non-terminal: nothing more to retire.
    expect(h.buf.retireTerminalPrefix()).toBe(0);
    // A non-terminal group stops the walk even if terminal groups follow.
    expect(h.add(4, 0, true)).toBe(true);
    h.buf.skipGroup(4);
    expect(h.buf.retireTerminalPrefix()).toBe(0);
  });

  it('the live policy never retires eagerly', () => {
    const cfg = liveConfigFromProfile('Interactive');
    const h = new Harness(new LiveReleasePolicy<Payload>(cfg));
    for (let g = 0; g < 20; g++) {
      expect(h.add(g, 0, true)).toBe(true);
      h.buf.markGroupComplete(g);
      h.advance(cfg.jitterDelay + 1);
      h.pull();
    }
    expect(h.buf.getRetiredBelow()).toBe(0);
  });
});
