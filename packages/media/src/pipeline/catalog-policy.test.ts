// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Catalog-driven policy selection, configuration mapping and presets
 *
 * Mirrors Kairos `test/test_catalog.cpp`, plus regression checks that the
 * pre-existing factory functions in `playout-buffer-factory.ts` still build
 * the same policy types.
 *
 * Adaptations:
 * - Kairos `timingConfigFromCatalog` → `liveConfigFromCatalog` ({ policy,
 *   buffer }); `makePlayoutBuffer<Payload>(track | preset)` →
 *   `createPlayoutBufferFromCatalog` / `createPlayoutBufferFromPreset`.
 * - `TimingConfig::validate()`, `VodReleasePolicyConfig::validate()` and
 *   `AudioReleasePolicyConfig::validate()` have no TS equivalent: the
 *   relevant fields are asserted to be in range instead.
 * - Kairos `cfg.profile == LatencyProfile::Custom` has no TS field (the TS
 *   live config carries no profile tag); that single assertion is dropped.
 * - Kairos `to_string(PolicyKind::Audio) == "audio"`: PolicyKind is already
 *   a string literal in TS.
 *
 * Skipped: none.
 */

import { describe, it, expect } from 'vitest';
import { PlayoutBuffer, validatePlayoutBufferConfig } from './playout-buffer';
import { LiveReleasePolicy, type LiveReleasePolicyConfig } from './live-release-policy';
import { VodReleasePolicy } from './vod-release-policy';
import { AudioReleasePolicy } from './audio-release-policy';
import { AdaptiveReleasePolicy } from './adaptive-release-policy';
import { MockTickProvider } from './tick-provider';
import {
  audioConfigFromCatalog,
  bufferConfigFromCatalog,
  createPlayoutBufferFromCatalog,
  createPlayoutBufferFromPreset,
  layerHintsFor,
  liveConfigFromCatalog,
  profileForLatency,
  selectPolicy,
  vodConfigFromCatalog,
  type CatalogTrackInfo,
  type PlayoutPreset,
} from './catalog-policy';
import {
  POLICY_PRESETS,
  createAdaptivePlayoutBuffer,
  createDefaultPlayoutBuffer,
  createLivePlayoutBuffer,
  createPlayoutBuffer,
  createPlayoutBufferFromTrack,
  createVodPlayoutBuffer,
} from './playout-buffer-factory';

/** Range checks standing in for Kairos `TimingConfig::validate()` */
function expectValidLive(cfg: LiveReleasePolicyConfig): void {
  expect(cfg.maxLatency).toBeGreaterThan(0);
  expect(cfg.jitterDelay).toBeGreaterThanOrEqual(0);
  expect(cfg.jitterDelay).toBeLessThanOrEqual(cfg.maxLatency);
  expect(cfg.estimatedGopDuration).toBeGreaterThan(0);
  expect(cfg.maxActiveGroups).toBeGreaterThanOrEqual(1);
  expect(cfg.maxFramesPerGroup).toBeGreaterThanOrEqual(1);
  if (cfg.adaptiveJitter && cfg.jitterEstimator) {
    const j = cfg.jitterEstimator;
    expect(j.minDelay!).toBeGreaterThanOrEqual(0);
    expect(j.maxDelay!).toBeGreaterThanOrEqual(j.minDelay!);
    expect(j.initialDelay!).toBeGreaterThanOrEqual(j.minDelay!);
    expect(j.initialDelay!).toBeLessThanOrEqual(j.maxDelay!);
    expect(j.discontinuityThreshold!).toBeGreaterThan(j.maxDelay!);
  }
}

describe('Catalog - policy selection', () => {
  it('selectPolicy follows isLive and media kind', () => {
    const t: CatalogTrackInfo = {};
    expect(selectPolicy(t)).toBe('adaptive');
    t.isLive = false;
    expect(selectPolicy(t)).toBe('vod');
    t.kind = 'audio';
    expect(selectPolicy(t)).toBe('vod');
    t.isLive = true;
    expect(selectPolicy(t)).toBe('audio');
    t.kind = 'video';
    expect(selectPolicy(t)).toBe('live');
    t.kind = 'other';
    expect(selectPolicy(t)).toBe('live');
  });

  it('profileForLatency picks the smallest covering profile', () => {
    expect(profileForLatency(40)).toBe('UltraLow');
    expect(profileForLatency(60)).toBe('UltraLow');
    expect(profileForLatency(150)).toBe('Interactive');
    expect(profileForLatency(500)).toBe('LowLatencyLive');
    expect(profileForLatency(2000)).toBe('LiveStreaming');
    expect(profileForLatency(10000)).toBe('Broadcast');
  });

  it('makePlayoutBuffer instantiates the selected policy', () => {
    const t: CatalogTrackInfo = {};
    expect(createPlayoutBufferFromCatalog<Uint8Array>(t).getPolicyName()).toBe('adaptive');
    t.isLive = true;
    expect(createPlayoutBufferFromCatalog<Uint8Array>(t).getPolicyName()).toBe('live');
    t.kind = 'audio';
    expect(createPlayoutBufferFromCatalog<Uint8Array>(t).getPolicyName()).toBe('audio');
    t.isLive = false;
    expect(createPlayoutBufferFromCatalog<Uint8Array>(t).getPolicyName()).toBe('vod');
  });
});

describe('Catalog - configuration mapping', () => {
  it('targetLatency sets the profile and maxLatency', () => {
    const { policy: cfg } = liveConfigFromCatalog({ isLive: true, targetLatency: 150 });
    expectValidLive(cfg);
    expect(cfg.maxLatency).toBe(150);
    expect(cfg.jitterDelay).toBeLessThanOrEqual(75);
    expect(cfg.adaptiveJitter).toBe(false);
  });

  it('buffers map to jitter delay and adaptive bounds', () => {
    const { policy: cfg } = liveConfigFromCatalog({ isLive: true, buffers: { target: 80, min: 30, max: 400 } });
    expectValidLive(cfg);
    expect(cfg.jitterDelay).toBe(80);
    expect(cfg.adaptiveJitter).toBe(true);
    expect(cfg.jitterEstimator?.minDelay).toBe(30);
    expect(cfg.jitterEstimator?.maxDelay).toBe(400);
    expect(cfg.maxLatency).toBeGreaterThanOrEqual(400);
  });

  it("large buffers keep the estimator's discontinuity guard valid", () => {
    const { policy: cfg } = liveConfigFromCatalog({ isLive: true, buffers: { target: 2000, min: 500, max: 6000 } });
    expectValidLive(cfg);
    expect(cfg.jitterEstimator!.discontinuityThreshold!).toBeGreaterThan(cfg.jitterEstimator!.maxDelay!);
  });

  it('GOP hints seed the estimate; long groups at high fps raise maxFramesPerGroup', () => {
    const { policy: cfg, buffer } = liveConfigFromCatalog({ isLive: true, framerate: 60, maxGopDuration: 4000 });
    expect(cfg.estimatedGopDuration).toBe(4000);
    expect(buffer.maxFramesPerGroup).toBeGreaterThanOrEqual(360);
    expect(cfg.maxFramesPerGroup).toBeGreaterThanOrEqual(360);
    expect(cfg.catalogFramerate).toBe(60);
    expect(buffer.catalogFramerate).toBe(60);

    expect(liveConfigFromCatalog({ isLive: true, gopDuration: 2000, maxGopDuration: 4000 }).policy.estimatedGopDuration)
      .toBe(2000);
  });

  it('avgBitrate sizes the byte budget', () => {
    expect(liveConfigFromCatalog({ isLive: true, targetLatency: 1000, avgBitrate: 8_000_000 }).buffer.maxBufferedBytes)
      .toBe(4_000_000); // 1 MB/s * 4 s
    expect(liveConfigFromCatalog({ isLive: true, targetLatency: 100, avgBitrate: 8_000_000 }).buffer.maxBufferedBytes)
      .toBe(2_000_000); // 2 s floor
  });

  it('VOD config: framerate, pre-roll from buffers, endGroupId from totalGroups', () => {
    const v = vodConfigFromCatalog({ isLive: false, buffers: { target: 500 }, framerate: 24, totalGroups: 120 });
    expect(v.minBufferFrames!).toBeGreaterThanOrEqual(1);
    expect(v.targetFramerate).toBeCloseTo(24, 9);
    expect(v.minBufferFrames).toBe(12);
    expect(v.endGroupId).toBe(119);
  });

  it('VOD audio paces at the audio frame rate', () => {
    const v = vodConfigFromCatalog({ isLive: false, kind: 'audio', frameDurationUs: 21_333 });
    expect(Math.abs(v.targetFramerate! - 46.875) / 46.875).toBeLessThanOrEqual(0.001);
    expect(v.minBufferFrames).toBe(1);
  });

  it('audio config from buffers or targetLatency', () => {
    const a = audioConfigFromCatalog({
      isLive: true,
      kind: 'audio',
      buffers: { target: 60, min: 20, max: 250 },
      frameDurationUs: 10_000,
    });
    expect(a.frameDurationUs).toBe(10_000);
    expect(a.jitterDelay).toBe(60);
    expect(a.jitterEstimator?.minDelay).toBe(20);
    expect(a.jitterEstimator?.maxDelay).toBe(250);
    expect(a.jitterEstimator!.discontinuityThreshold!).toBeGreaterThan(a.jitterEstimator!.maxDelay!);

    const a2 = audioConfigFromCatalog({ isLive: true, kind: 'audio', targetLatency: 120 });
    expect(a2.jitterDelay).toBe(60);
    expect(a2.maxExcessLatency).toBe(120);
    expect(a2.jitterEstimator!.maxDelay!).toBeGreaterThanOrEqual(a2.jitterEstimator!.minDelay!);
  });

  it("layer hints come from the track's temporal/spatial IDs", () => {
    const l = layerHintsFor({ temporalId: 2, spatialId: 1 });
    expect(l.temporalLayerId).toBe(2);
    expect(l.spatialLayerId).toBe(1);
    expect(layerHintsFor({}).temporalLayerId).toBe(0);
  });

  it('buffer caps are sized per policy', () => {
    expect(bufferConfigFromCatalog({ isLive: true, kind: 'audio' }).maxGroups!).toBeGreaterThanOrEqual(64);
    expect(bufferConfigFromCatalog({ isLive: false }).maxGroups!).toBeGreaterThanOrEqual(16);
  });
});

describe('Catalog - presets', () => {
  it('every preset builds a valid buffer with the expected policy', () => {
    const rows: Array<[PlayoutPreset, string]> = [
      ['video-call', 'live'],
      ['audio-call', 'audio'],
      ['gaming', 'live'],
      ['live-sports', 'live'],
      ['webinar', 'live'],
      ['broadcast', 'live'],
      ['vod', 'vod'],
      ['dvr', 'vod'],
      ['unknown', 'adaptive'],
    ];
    for (const [preset, name] of rows) {
      const buf = createPlayoutBufferFromPreset<Uint8Array>(preset);
      expect(buf.getPolicyName(), preset).toBe(name);
      const policy = buf.getPolicy();
      if (policy instanceof LiveReleasePolicy) expectValidLive(policy.getConfig());
    }
  });

  it('VideoCall enables skip-to-latest and adaptive jitter', () => {
    const buf = createPlayoutBufferFromPreset<Uint8Array>('video-call');
    const live = buf.getPolicy() as LiveReleasePolicy<Uint8Array>;
    expect(live).toBeInstanceOf(LiveReleasePolicy);
    expect(live.getConfig().skipToLatestGroup).toBe(true);
    expect(live.getConfig().adaptiveJitter).toBe(true);
    expect(live.getJitterEstimator()).not.toBeNull();
    expect(live.getConfig().maxLatency).toBe(150);
  });

  it('Dvr bounds waits and rebuffers; Broadcast disables catch-up', () => {
    const dvr = createPlayoutBufferFromPreset<Uint8Array>('dvr');
    const vod = dvr.getPolicy() as VodReleasePolicy<Uint8Array>;
    expect(vod).toBeInstanceOf(VodReleasePolicy);
    expect(vod.getConfig().maxWaitTimeMs).toBe(2000);
    expect(vod.getConfig().rebufferThreshold).toBe(2);

    const bc = createPlayoutBufferFromPreset<Uint8Array>('broadcast');
    const live = bc.getPolicy() as LiveReleasePolicy<Uint8Array>;
    expect(live).toBeInstanceOf(LiveReleasePolicy);
    expect(live.getConfig().enableCatchUp).toBe(false);
  });

  it('presets accept a custom tick provider', () => {
    const clock = new MockTickProvider();
    const buf = createPlayoutBufferFromPreset<Uint8Array>('audio-call', { tickProvider: clock });
    expect(buf.addFrame({ groupId: 0, objectId: 0, data: new Uint8Array([1]), isKeyframe: true, locTimestamp: 0 }))
      .toBe(true);
    clock.advanceBy(200);
    expect(buf.getReadyFrames()).toHaveLength(1);
  });
});

describe('playout-buffer-factory - existing factories keep their policy types', () => {
  it('default, explicit and convenience factories build the same policies as before', () => {
    expect(createDefaultPlayoutBuffer<Uint8Array>().getPolicy()).toBeInstanceOf(AdaptiveReleasePolicy);
    expect(createAdaptivePlayoutBuffer<Uint8Array>().getPolicy()).toBeInstanceOf(AdaptiveReleasePolicy);
    expect(createVodPlayoutBuffer<Uint8Array>().getPolicy()).toBeInstanceOf(VodReleasePolicy);
    expect(createLivePlayoutBuffer<Uint8Array>().getPolicy()).toBeInstanceOf(LiveReleasePolicy);

    expect(createPlayoutBuffer<Uint8Array>().getPolicy()).toBeInstanceOf(AdaptiveReleasePolicy);
    expect(createPlayoutBuffer<Uint8Array>('vod').getPolicy()).toBeInstanceOf(VodReleasePolicy);
    expect(createPlayoutBuffer<Uint8Array>('live').getPolicy()).toBeInstanceOf(LiveReleasePolicy);
    expect(createPlayoutBuffer<Uint8Array>('adaptive').getPolicy()).toBeInstanceOf(AdaptiveReleasePolicy);
    expect(createPlayoutBuffer<Uint8Array>('audio').getPolicy()).toBeInstanceOf(AudioReleasePolicy);
  });

  it('createPlayoutBufferFromTrack maps isLive to vod / live', () => {
    const vodBuf = createPlayoutBufferFromTrack<Uint8Array>({ isLive: false, framerate: 25 });
    const vod = vodBuf.getPolicy();
    expect(vod).toBeInstanceOf(VodReleasePolicy);
    expect((vod as VodReleasePolicy<Uint8Array>).getConfig().targetFramerate).toBe(25);
    expect((vod as VodReleasePolicy<Uint8Array>).getConfig().enablePacing).toBe(true);

    expect(createPlayoutBufferFromTrack<Uint8Array>({ isLive: true }).getPolicy()).toBeInstanceOf(LiveReleasePolicy);
    expect(createPlayoutBufferFromTrack<Uint8Array>({ isLive: true, experienceProfile: 'ultra-low' }).getPolicy())
      .toBeInstanceOf(LiveReleasePolicy);
  });

  it('POLICY_PRESETS build the expected policy for every entry', () => {
    const expected: Record<keyof typeof POLICY_PRESETS, string> = {
      videoCalling: 'live',
      liveSports: 'live',
      webinar: 'live',
      broadcast: 'live',
      vod: 'vod',
      dvr: 'vod',
      gaming: 'live',
      unknown: 'adaptive',
      audioCall: 'audio',
    };
    for (const [key, name] of Object.entries(expected) as Array<[keyof typeof POLICY_PRESETS, string]>) {
      const buf: PlayoutBuffer<Uint8Array> = POLICY_PRESETS[key]<Uint8Array>();
      expect(buf.getPolicyName(), key).toBe(name);
    }
    const dvr = POLICY_PRESETS.dvr<Uint8Array>().getPolicy() as VodReleasePolicy<Uint8Array>;
    expect(dvr.getConfig().maxWaitTimeMs).toBe(5000);
  });
});

describe('Catalog - subgroup layout', () => {
  it('subgroupsPerGroup flows into the config; out-of-range values are dropped', () => {
    const t: CatalogTrackInfo = { isLive: true, kind: 'video' };
    t.subgroupsPerGroup = 3;
    expect(liveConfigFromCatalog(t).buffer.subgroupsPerGroup).toBe(3);
    t.subgroupsPerGroup = 0;
    expect(liveConfigFromCatalog(t).buffer.subgroupsPerGroup ?? 0).toBe(0);
    t.subgroupsPerGroup = 200;
    const cfg = liveConfigFromCatalog(t).buffer;
    expect(cfg.subgroupsPerGroup ?? 0).toBe(0);
    expect(validatePlayoutBufferConfig(cfg)).toBe(true);
    // TS-only: the value reaches the buffer built from the catalog.
    expect(createPlayoutBufferFromCatalog<Uint8Array>({ isLive: false, subgroupsPerGroup: 2 }).getSubgroupsPerGroup()).toBe(2);
  });
});
