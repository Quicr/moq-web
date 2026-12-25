// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Replays the language-neutral playout traces in `__traces__/`
 *
 * The corpus and its format (Kairos `docs/trace-format.md`) are shared with
 * Kairos (C++), which replays the same files in `test_trace_runner.cpp`, so
 * both implementations are held to one behavioral contract. Every `*.trace`
 * file becomes a test case. Configuration defaults follow the C++ runner
 * (Kairos `TimingConfig` / `VodReleasePolicyConfig` / `AudioReleasePolicyConfig`
 * defaults), not the moq-web policy defaults.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlayoutBuffer, type FrameEntry, type PlayoutBufferStats } from './playout-buffer';
import type { ReleasePolicy } from './release-policy';
import { LiveReleasePolicy, liveConfigFromProfile, type LatencyProfile } from './live-release-policy';
import { VodReleasePolicy } from './vod-release-policy';
import { AudioReleasePolicy } from './audio-release-policy';
import { AdaptiveReleasePolicy } from './adaptive-release-policy';
import { MockTickProvider } from './tick-provider';
import {
  DROP_REASONS,
  PLAYOUT_EVENT_KINDS,
  type DropReason,
  type PlayoutEvent,
  type PlayoutEventKind,
} from './playout-events';

const TRACE_DIR = join(dirname(fileURLToPath(import.meta.url)), '__traces__');

type KV = Map<string, string>;

/** `key=value` tokens until a `#` comment; a bare `key` means `key=1` */
function parseKv(tokens: string[]): KV {
  const kv: KV = new Map();
  for (const tok of tokens) {
    if (tok.startsWith('#')) break;
    const eq = tok.indexOf('=');
    if (eq < 0) kv.set(tok, '1');
    else kv.set(tok.slice(0, eq), tok.slice(eq + 1));
  }
  return kv;
}

function num(kv: KV, key: string, dflt: number): number {
  const v = kv.get(key);
  return v === undefined ? dflt : Number(v);
}

function flag(kv: KV, key: string, dflt: boolean): boolean {
  const v = kv.get(key);
  return v === undefined ? dflt : v !== '0';
}

const PROFILES: readonly LatencyProfile[] = ['UltraLow', 'Interactive', 'LowLatencyLive', 'LiveStreaming', 'Broadcast'];

function profileOf(kv: KV): LatencyProfile {
  const p = kv.get('profile') as LatencyProfile | undefined;
  return p && PROFILES.includes(p) ? p : 'Interactive';
}

/** Kairos TimingConfig defaults for the fields the live profiles leave alone */
const KAIROS_TIMING_DEFAULTS = { estimatedGopDuration: 1000, deadlineExtension: 200, maxFramesPerGroup: 120 };

function makeLivePolicy(kv: KV): LiveReleasePolicy<Uint8Array> {
  const base = liveConfigFromProfile(profileOf(kv));
  return new LiveReleasePolicy<Uint8Array>({
    ...base,
    maxLatency: num(kv, 'maxLatency', base.maxLatency),
    jitterDelay: num(kv, 'jitterDelay', base.jitterDelay),
    estimatedGopDuration: num(kv, 'estimatedGop', base.estimatedGopDuration),
    deadlineExtension: num(kv, 'deadlineExtension', KAIROS_TIMING_DEFAULTS.deadlineExtension),
    skipToLatestGroup: flag(kv, 'skipToLatest', base.skipToLatestGroup),
    skipGraceFrames: num(kv, 'skipGraceFrames', base.skipGraceFrames),
    enableCatchUp: flag(kv, 'catchUp', base.enableCatchUp),
    catchUpThreshold: num(kv, 'catchUpThreshold', base.catchUpThreshold),
    maxCatchUpFrames: num(kv, 'maxCatchUpFrames', base.maxCatchUpFrames),
    useLatencyDeadline: flag(kv, 'latencyDeadline', base.useLatencyDeadline),
    svcCatchUpDropThreshold: kv.has('svcDrop') ? num(kv, 'svcDrop', 0) : base.svcCatchUpDropThreshold,
    svcSpatialCatchUpDropThreshold: kv.has('svcSpatialDrop')
      ? num(kv, 'svcSpatialDrop', 0)
      : base.svcSpatialCatchUpDropThreshold,
    repairCatchUpBackoff: num(kv, 'repairBackoff', 0),
    adaptiveJitter: flag(kv, 'adaptiveJitter', false),
    jitterEstimator: { minDelay: num(kv, 'jitterMin', 0), maxDelay: num(kv, 'jitterMax', 500) },
  });
}

function makePolicy(policy: string, kv: KV): ReleasePolicy<Uint8Array> {
  switch (policy) {
    case 'vod':
      return new VodReleasePolicy<Uint8Array>({
        minBufferFrames: num(kv, 'minBuffer', 10),
        targetFramerate: num(kv, 'fps', 30),
        enablePacing: flag(kv, 'pacing', true),
        maxWaitTimeMs: kv.has('maxWait') ? num(kv, 'maxWait', 0) : Infinity,
        gapSkipMode: kv.get('gapSkip') === 'object' ? 'object' : 'group',
        rebufferThreshold: num(kv, 'rebuffer', 0),
        waitForCompleteGop: flag(kv, 'completeGop', false),
        endGroupId: kv.has('endGroup') ? num(kv, 'endGroup', 0) : undefined,
      });
    case 'audio':
      return new AudioReleasePolicy<Uint8Array>({
        frameDurationUs: num(kv, 'frameUs', 20_000),
        jitterDelay: num(kv, 'jitterDelay', 40),
        adaptiveJitter: flag(kv, 'adaptiveJitter', false),
        maxConcealment: num(kv, 'maxConceal', 100),
        maxExcessLatency: num(kv, 'maxExcess', 200),
        maxRateAdjust: num(kv, 'maxRatePermille', 0) / 1000,
      });
    case 'adaptive':
      return new AdaptiveReleasePolicy<Uint8Array>();
    default:
      return makeLivePolicy(kv);
  }
}

const STAT_NAMES = [
  'framesReceived', 'framesOutput', 'groupsCompleted', 'groupsSkipped', 'groupsExpired',
  'droppedLateFrames', 'skippedMissingFrames', 'catchUpEvents', 'framesFlushed', 'seeks',
  'underruns', 'droppedByteBudget', 'framesRepaired', 'repairedFramesReleased',
] as const satisfies readonly (keyof PlayoutBufferStats)[];

function formatBatch(batch: FrameEntry<Uint8Array>[]): string {
  if (batch.length === 0) return '-';
  return batch.map((f) => `${f.groupId}:${f.objectId}${f.shouldRender ? '' : '~'}`).join(',');
}

interface Harness {
  buffer: PlayoutBuffer<Uint8Array>;
  clock: MockTickProvider;
  events: PlayoutEvent[];
}

function runTrace(name: string, text: string): void {
  let harness: Harness | undefined;
  let policy = 'live';
  const config: KV = new Map();
  let nowMs = 0;

  const ensure = (): Harness => {
    if (harness) return harness;
    const clock = new MockTickProvider();
    const buffer = new PlayoutBuffer<Uint8Array>(makePolicy(policy, config), {
      tickProvider: clock,
      maxGroups: num(config, 'maxActiveGroups', 16),
      maxFramesPerGroup: num(config, 'maxFramesPerGroup', KAIROS_TIMING_DEFAULTS.maxFramesPerGroup),
      maxBufferedBytes: num(config, 'maxBytes', 0),
      subgroupsPerGroup: num(config, 'subgroups', 0),
      datagramObjects: flag(config, 'datagrams', false),
    });
    const events: PlayoutEvent[] = [];
    buffer.setEventSink((e) => events.push({ ...e }));
    harness = { buffer, clock, events };
    return harness;
  };

  const lines = text.split('\n');
  lines.forEach((raw, index) => {
    const where = `${name}:${index + 1}  ${raw.trim()}`;
    const tokens = raw.trim().split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0 || tokens[0].startsWith('#')) return;
    const [head, ...rest] = tokens;

    if (head === 'policy') {
      policy = rest[0];
      return;
    }
    if (head === 'config') {
      for (const [k, v] of parseKv(rest)) config.set(k, v);
      return;
    }
    expect(head, where).toBe('t');

    const at = Number(rest[0]);
    const op = rest[1];
    expect(at, `${where} (time must not decrease)`).toBeGreaterThanOrEqual(nowMs);
    const h = ensure();
    if (at > nowMs) {
      h.clock.advanceBy(at - nowMs);
      nowMs = at;
    }
    const kv = parseKv(rest.slice(2));
    const buf = h.buffer;

    switch (op) {
      case 'add': {
        const accepted = buf.addFrame({
          groupId: num(kv, 'g', 0),
          objectId: num(kv, 'o', 0),
          data: new Uint8Array(num(kv, 'bytes', 8)),
          isKeyframe: flag(kv, 'key', false),
          locTimestamp: kv.has('ts') ? num(kv, 'ts', 0) * 1000 : undefined, // ms → µs
          temporalLayerId: num(kv, 'tl', 0),
          spatialLayerId: num(kv, 'sl', 0),
          isDiscardable: flag(kv, 'disc', false),
          source: flag(kv, 'repair', false) ? 'repair' : 'primary',
          renditionBitrate: kv.has('bitrate') ? num(kv, 'bitrate', 0) : undefined,
          subgroupId: kv.has('sg') ? num(kv, 'sg', 0) : undefined,
        });
        if (kv.has('accepted')) expect(accepted, where).toBe(flag(kv, 'accepted', true));
        break;
      }
      case 'eog':
        buf.markGroupComplete(num(kv, 'g', 0));
        break;
      case 'sgend':
        buf.markSubgroupComplete(num(kv, 'g', 0), num(kv, 'sg', 0));
        break;
      case 'sgreset':
        buf.markSubgroupReset(num(kv, 'g', 0), num(kv, 'sg', 0), flag(kv, 'resumable', false) ? 'resumable' : 'abandoned');
        break;
      case 'skip':
        buf.skipGroup(num(kv, 'g', 0));
        break;
      case 'seek':
        buf.seekTo(num(kv, 'g', 0));
        break;
      case 'tick':
        buf.tick();
        break;
      case 'pull': {
        const batch = buf.getReadyFrames(num(kv, 'max', 100));
        if (kv.has('expect')) expect(formatBatch(batch), where).toBe(kv.get('expect'));
        if (kv.has('count')) expect(batch.length, where).toBe(num(kv, 'count', 0));
        break;
      }
      case 'expect-stat': {
        const stats = buf.getStats();
        for (const [k, v] of kv) {
          expect(STAT_NAMES as readonly string[], `${where}: unknown stat ${k}`).toContain(k);
          expect(stats[k as (typeof STAT_NAMES)[number]], `${where}: ${k}`).toBe(Number(v));
        }
        break;
      }
      case 'expect-events': {
        for (const [k, v] of kv) {
          const colon = k.indexOf(':');
          const kind = (colon < 0 ? k : k.slice(0, colon)) as PlayoutEventKind;
          expect(PLAYOUT_EVENT_KINDS, `${where}: unknown event kind ${k}`).toContain(kind);
          let n: number;
          if (colon < 0) {
            n = h.events.filter((e) => e.kind === kind).length;
          } else {
            const reason = k.slice(colon + 1) as DropReason;
            expect(DROP_REASONS, `${where}: unknown reason ${k}`).toContain(reason);
            n = h.events.filter((e) => e.kind === kind && e.reason === reason).length;
          }
          expect(n, `${where}: ${k}`).toBe(Number(v));
        }
        break;
      }
      case 'expect-active':
        expect(buf.getActiveGroupId(), where).toBe(num(kv, 'g', 0));
        break;
      default:
        throw new Error(`${where}: unknown op ${op}`);
    }
  });
}

describe('Trace corpus (shared with Kairos)', () => {
  const traces = readdirSync(TRACE_DIR).filter((f) => f.endsWith('.trace')).sort();

  it('contains the shared corpus', () => {
    expect(traces.length).toBeGreaterThanOrEqual(19);
  });

  for (const file of traces) {
    it(`replays ${file}`, () => {
      runTrace(file, readFileSync(join(TRACE_DIR, file), 'utf8'));
    });
  }
});
