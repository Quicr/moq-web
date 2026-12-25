// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview Catalog-driven policy selection and configuration
 *
 * The MSF catalog already tells the subscriber most of what a playout
 * buffer needs. This module turns a catalog track description into a
 * ready PlayoutBuffer (port of Kairos `catalog.hpp`):
 *
 * | MSF track field                  | Used for                                        |
 * |----------------------------------|-------------------------------------------------|
 * | `isLive`                         | Live / Audio vs VOD policy (absent → Adaptive)  |
 * | `role` / codec (caller-mapped)   | Video vs Audio policy                           |
 * | `targetLatency`                  | latency profile + `maxLatency`                  |
 * | `buffers{target,min,max}`        | jitter delay + adaptive-jitter bounds           |
 * | `gopDuration` / `maxGopDuration` | GOP estimate seed                               |
 * | `maxGroupDuration` + `framerate` | `maxFramesPerGroup` (long GOPs at high fps)     |
 * | `framerate`, `timescale`         | catalog hints, VOD pacing                       |
 * | `totalGroups`                    | VOD `endGroupId` (EndOfTrack)                   |
 * | `avgBitrate`                     | `maxBufferedBytes` sized to the rendition       |
 * | `temporalId` / `spatialId`       | default SVC layer hints for the track's frames  |
 * | `subgroupsPerGroup` (layout hint)| gap finality from per-subgroup stream frontiers |
 *
 * Every catalog value is peer-controlled and is sanitized before use.
 */

import { PlayoutBuffer, type PlayoutBufferConfig } from './playout-buffer.js';
import { MAX_SUBGROUPS_PER_GROUP } from './subgroup-tracker.js';
import type { ReleasePolicy } from './release-policy.js';
import {
  LiveReleasePolicy,
  liveConfigFromProfile,
  type LatencyProfile,
  type LiveReleasePolicyConfig,
} from './live-release-policy.js';
import { VodReleasePolicy, type VodReleasePolicyConfig } from './vod-release-policy.js';
import { AudioReleasePolicy, DEFAULT_AUDIO_POLICY_CONFIG, type AudioReleasePolicyConfig } from './audio-release-policy.js';
import { AdaptiveReleasePolicy, type AdaptiveReleasePolicyConfig } from './adaptive-release-policy.js';
import type { JitterEstimatorConfig } from './jitter-estimator.js';
import type { TickProvider } from './tick-provider.js';

/** Media kind of a catalog track (from MSF `role`, codec or mimeType) */
export type TrackMediaKind = 'video' | 'audio' | 'other';

/** Playout-relevant subset of an MSF catalog track (durations in ms) */
export interface CatalogTrackInfo {
  /** MSF `isLive`; undefined (unknown) selects the adaptive policy */
  isLive?: boolean;
  /** Default 'video'; 'other' (data / captions) is handled like video */
  kind?: TrackMediaKind;
  /** MSF `targetLatency` (ms) */
  targetLatency?: number;
  /** MSF `buffers` (ms) */
  buffers?: { target: number; min?: number; max?: number };
  framerate?: number;
  timescale?: number;
  samplerate?: number;
  gopDuration?: number;
  maxGopDuration?: number;
  maxGroupDuration?: number;
  /** MSF `totalGroups` (VOD); groups are assumed numbered from 0 */
  totalGroups?: number;
  /** MSF `avgBitrate` (bits per second) */
  avgBitrate?: number;
  renderGroup?: number;
  temporalId?: number;
  spatialId?: number;
  /**
   * Subgroups (QUIC streams) per group, if the publisher's layout is known:
   * 1 for single-quality / simulcast tracks, the temporal-layer count for
   * one-temporal-layer-per-subgroup SVC. Not an MSF field; values outside
   * [1, MAX_SUBGROUPS_PER_GROUP] are dropped. See
   * PlayoutBufferConfig.subgroupsPerGroup.
   */
  subgroupsPerGroup?: number;
  /** Audio frame duration in µs (Opus 20 000 default; AAC 1024 samples) */
  frameDurationUs?: number;
}

/** Which shipped policy a track should use */
export type PolicyKind = 'live' | 'vod' | 'audio' | 'adaptive';

/**
 * Policy selection rule
 *
 * - `isLive === false` → vod (audio and video alike: no latency pressure)
 * - `isLive === true`, audio → audio
 * - `isLive === true`, otherwise → live
 * - `isLive` unknown → adaptive
 */
export function selectPolicy(t: CatalogTrackInfo): PolicyKind {
  if (t.isLive === undefined) return 'adaptive';
  if (!t.isLive) return 'vod';
  return t.kind === 'audio' ? 'audio' : 'live';
}

/** Smallest latency profile whose budget covers `targetMs` */
export function profileForLatency(targetMs: number): LatencyProfile {
  if (targetMs <= 60) return 'UltraLow';
  if (targetMs <= 200) return 'Interactive';
  if (targetMs <= 800) return 'LowLatencyLive';
  if (targetMs <= 3000) return 'LiveStreaming';
  return 'Broadcast';
}

/** Default SVC layer IDs to stamp on FrameInput for a layer track */
export function layerHintsFor(t: CatalogTrackInfo): { temporalLayerId: number; spatialLayerId: number } {
  const layer = (v: number | undefined) => (v !== undefined && Number.isInteger(v) && v >= 0 && v <= 255 ? v : 0);
  return { temporalLayerId: layer(t.temporalId), spatialLayerId: layer(t.spatialId) };
}

const MAX_DURATION_MS = 60_000;

function clampDur(v: number | undefined): number | undefined {
  if (v === undefined || Number.isNaN(v)) return undefined;
  return Math.min(Math.max(v, 0), MAX_DURATION_MS);
}

/**
 * Clamp every catalog field into a sane range: durations to [0, 60 s],
 * framerate to (0, 1000], bitrate to 100 Gbit/s; invalid optionals dropped.
 */
export function sanitizeCatalogTrack(raw: CatalogTrackInfo): CatalogTrackInfo {
  const t: CatalogTrackInfo = { ...raw };
  t.targetLatency = clampDur(t.targetLatency);
  t.gopDuration = clampDur(t.gopDuration) || undefined;
  t.maxGopDuration = clampDur(t.maxGopDuration) || undefined;
  t.maxGroupDuration = clampDur(t.maxGroupDuration);
  if (t.buffers) {
    let min = clampDur(t.buffers.min);
    let max = clampDur(t.buffers.max);
    if (min !== undefined && max !== undefined && min > max) [min, max] = [max, min];
    t.buffers = { target: clampDur(t.buffers.target) ?? 0, min, max };
  }
  if (t.framerate !== undefined && !(t.framerate > 0 && t.framerate <= 1000)) t.framerate = undefined;
  if (t.timescale !== undefined && !(Number.isInteger(t.timescale) && t.timescale > 0)) t.timescale = undefined;
  if (t.avgBitrate !== undefined) {
    t.avgBitrate = t.avgBitrate > 0 ? Math.min(t.avgBitrate, 100_000_000_000) : undefined;
  }
  if (t.totalGroups !== undefined && !(Number.isSafeInteger(t.totalGroups) && t.totalGroups > 0)) {
    t.totalGroups = undefined;
  }
  if (
    t.subgroupsPerGroup !== undefined &&
    !(Number.isInteger(t.subgroupsPerGroup) && t.subgroupsPerGroup >= 1 && t.subgroupsPerGroup <= MAX_SUBGROUPS_PER_GROUP)
  ) {
    t.subgroupsPerGroup = undefined;
  }
  if (t.frameDurationUs !== undefined) {
    t.frameDurationUs = Number.isNaN(t.frameDurationUs)
      ? undefined
      : Math.min(Math.max(t.frameDurationUs, 100), 1_000_000);
  }
  return t;
}

function groupSpan(t: CatalogTrackInfo): number | undefined {
  return t.maxGroupDuration ?? t.maxGopDuration ?? t.gopDuration;
}

/** Keeps the estimator's range ordered and its discontinuity guard above it */
function normalizeEstimator(jc: Partial<JitterEstimatorConfig>): Partial<JitterEstimatorConfig> {
  const minDelay = jc.minDelay ?? 0;
  let maxDelay = Math.max(jc.maxDelay ?? 500, minDelay);
  if (maxDelay <= 0) maxDelay = 1;
  const initialDelay = Math.min(Math.max(jc.initialDelay ?? 50, minDelay), maxDelay);
  const floor = maxDelay * 2 + 1;
  return {
    ...jc,
    minDelay,
    maxDelay,
    initialDelay,
    discontinuityThreshold: Math.max(jc.discontinuityThreshold ?? 3000, floor),
  };
}

/** Live policy and buffer configuration derived from a catalog track */
export interface CatalogLiveConfig {
  policy: LiveReleasePolicyConfig;
  buffer: Partial<PlayoutBufferConfig>;
}

/**
 * Live-video tuning plus buffer limits from a catalog track (Kairos
 * `timingConfigFromCatalog`)
 */
export function liveConfigFromCatalog(raw: CatalogTrackInfo): CatalogLiveConfig {
  const t = sanitizeCatalogTrack(raw);

  let profile: LatencyProfile = 'Interactive';
  if (t.targetLatency !== undefined) {
    profile = profileForLatency(t.targetLatency);
  } else if (t.buffers) {
    profile = profileForLatency(t.buffers.max ?? t.buffers.target * 2);
  } else if (t.isLive === false) {
    profile = 'Broadcast';
  }
  const cfg = liveConfigFromProfile(profile, { deadlineExtension: 200 });
  const buffer: Partial<PlayoutBufferConfig> = { maxGroups: 4, maxFramesPerGroup: 120 };

  if (t.targetLatency !== undefined && t.targetLatency > 0) {
    cfg.maxLatency = t.targetLatency;
    cfg.jitterDelay = Math.min(cfg.jitterDelay, Math.trunc(cfg.maxLatency / 2));
  }

  if (t.buffers) {
    const b = t.buffers;
    cfg.jitterDelay = b.target;
    if (b.min !== undefined || b.max !== undefined) {
      cfg.adaptiveJitter = true;
      cfg.jitterEstimator = normalizeEstimator({
        minDelay: b.min ?? 0,
        maxDelay: b.max ?? Math.max(b.target * 2, b.target + 50),
        initialDelay: b.target,
      });
    }
    if (t.targetLatency === undefined) {
      // Deadline must leave room for the largest buffer plus a GOP-ish margin.
      const ceiling = b.max ?? b.target * 2;
      cfg.maxLatency = Math.max(cfg.maxLatency, ceiling + cfg.deadlineExtension);
    }
  }

  if (t.gopDuration !== undefined || t.maxGopDuration !== undefined) {
    cfg.estimatedGopDuration = (t.gopDuration ?? t.maxGopDuration)!;
  }

  if (t.framerate !== undefined) {
    cfg.catalogFramerate = t.framerate;
    buffer.catalogFramerate = t.framerate;
    const span = groupSpan(t);
    if (span !== undefined) {
      // 1.5x headroom over the declared group span.
      const needed = Math.ceil(((t.framerate * span) / 1000) * 1.5);
      buffer.maxFramesPerGroup = Math.max(buffer.maxFramesPerGroup!, Math.min(needed, 100_000));
    }
  }
  if (t.timescale !== undefined) {
    cfg.catalogTimescale = t.timescale;
    buffer.catalogTimescale = t.timescale;
  }
  if (t.subgroupsPerGroup !== undefined) {
    buffer.subgroupsPerGroup = t.subgroupsPerGroup;
  }

  if (t.avgBitrate !== undefined) {
    // Four latency windows of payload, never less than two seconds.
    const windowMs = Math.max(cfg.maxLatency * 4, 2000);
    buffer.maxBufferedBytes = Math.floor(((t.avgBitrate / 8) * windowMs) / 1000);
  }

  if (cfg.adaptiveJitter && cfg.jitterEstimator) {
    cfg.jitterEstimator = normalizeEstimator(cfg.jitterEstimator);
  }
  cfg.maxActiveGroups = buffer.maxGroups!;
  cfg.maxFramesPerGroup = buffer.maxFramesPerGroup!;
  return { policy: cfg, buffer };
}

/** VOD policy configuration from a catalog track */
export function vodConfigFromCatalog(raw: CatalogTrackInfo): Partial<VodReleasePolicyConfig> {
  const t = sanitizeCatalogTrack(raw);
  const v: Partial<VodReleasePolicyConfig> = { minBufferFrames: 10, targetFramerate: 30 };
  if (t.kind === 'audio') {
    const frameMs = t.frameDurationUs !== undefined ? t.frameDurationUs / 1000 : 20;
    v.targetFramerate = 1000 / frameMs;
    v.minBufferFrames = 1;
  } else if (t.framerate !== undefined && t.framerate >= 1) {
    v.targetFramerate = t.framerate;
  }
  if (t.buffers && t.buffers.target > 0) {
    const frames = Math.ceil((v.targetFramerate! * t.buffers.target) / 1000);
    v.minBufferFrames = Math.min(Math.max(frames, 1), 10_000);
  }
  if (t.totalGroups !== undefined) {
    v.endGroupId = t.totalGroups - 1;
  }
  return v;
}

/** Audio policy configuration from a catalog track */
export function audioConfigFromCatalog(raw: CatalogTrackInfo): Partial<AudioReleasePolicyConfig> {
  const t = sanitizeCatalogTrack(raw);
  const a: Partial<AudioReleasePolicyConfig> = {};
  const jc: Partial<JitterEstimatorConfig> = { ...DEFAULT_AUDIO_POLICY_CONFIG.jitterEstimator };
  let jitterDelay = DEFAULT_AUDIO_POLICY_CONFIG.jitterDelay;
  if (t.frameDurationUs !== undefined && t.frameDurationUs > 0) {
    a.frameDurationUs = t.frameDurationUs;
  }
  if (t.buffers) {
    jitterDelay = t.buffers.target;
    if (t.buffers.min !== undefined) jc.minDelay = t.buffers.min;
    if (t.buffers.max !== undefined) jc.maxDelay = t.buffers.max;
  } else if (t.targetLatency !== undefined) {
    // Spend at most half the end-to-end budget on the playout buffer.
    jitterDelay = Math.max(10, Math.trunc(t.targetLatency / 2));
    jc.maxDelay = Math.max(jitterDelay, t.targetLatency);
  }
  if (t.targetLatency !== undefined) {
    a.maxExcessLatency = Math.max(40, t.targetLatency);
  }
  jc.initialDelay = jitterDelay;
  a.jitterDelay = jitterDelay;
  a.jitterEstimator = normalizeEstimator(jc);
  return a;
}

/** Adaptive policy configuration from a catalog track (isLive unknown) */
export function adaptiveConfigFromCatalog(raw: CatalogTrackInfo): Partial<AdaptiveReleasePolicyConfig> {
  const t = sanitizeCatalogTrack(raw);
  const ac: Partial<AdaptiveReleasePolicyConfig> = {};
  if (t.targetLatency !== undefined) {
    ac.liveMaxLatencyMs = t.targetLatency;
    ac.liveJitterDelayMs = Math.min(100, Math.trunc(t.targetLatency / 2));
  }
  return ac;
}

/** Build the policy chosen by selectPolicy() for a catalog track */
export function makeReleasePolicy<T>(t: CatalogTrackInfo): ReleasePolicy<T> {
  switch (selectPolicy(t)) {
    case 'vod':
      return new VodReleasePolicy<T>(vodConfigFromCatalog(t));
    case 'audio':
      return new AudioReleasePolicy<T>(audioConfigFromCatalog(t));
    case 'live':
      return new LiveReleasePolicy<T>(liveConfigFromCatalog(t).policy);
    case 'adaptive':
      return new AdaptiveReleasePolicy<T>(adaptiveConfigFromCatalog(t));
  }
}

/** Buffer configuration for a track (caps sized per policy) */
export function bufferConfigFromCatalog(t: CatalogTrackInfo): Partial<PlayoutBufferConfig> {
  const buffer = { ...liveConfigFromCatalog(t).buffer };
  switch (selectPolicy(t)) {
    case 'vod':
    case 'adaptive':
      buffer.maxGroups = Math.max(buffer.maxGroups ?? 4, 16);
      break;
    case 'audio':
      // Audio is often one object per group: allow many small groups.
      buffer.maxGroups = Math.max(buffer.maxGroups ?? 4, 64);
      break;
    case 'live':
      break;
  }
  return buffer;
}

/** Options shared by the catalog / preset factories */
export interface CatalogBufferOptions<T> {
  tickProvider?: TickProvider;
  /** Applied on top of the catalog-derived buffer config */
  bufferConfig?: Partial<PlayoutBufferConfig<T>>;
}

/** Build a PlayoutBuffer for a catalog track */
export function createPlayoutBufferFromCatalog<T>(
  track: CatalogTrackInfo,
  options: CatalogBufferOptions<T> = {},
): PlayoutBuffer<T> {
  return new PlayoutBuffer<T>(makeReleasePolicy<T>(track), {
    ...bufferConfigFromCatalog(track),
    ...(options.tickProvider ? { tickProvider: options.tickProvider } : {}),
    ...options.bufferConfig,
  });
}

/**
 * Named starting points when no catalog is available
 *
 * - `video-call`: interactive live video, skip-to-latest, adaptive jitter 20–150 ms
 * - `audio-call`: live audio, adaptive jitter 20–200 ms, 150 ms latency ceiling
 * - `gaming`: ultra-low latency video, adaptive jitter 5–50 ms
 * - `live-sports`: low-latency live video, adaptive jitter 30–300 ms
 * - `webinar`: live streaming (seconds of latency), smooth
 * - `broadcast`: broadcast latency, no catch-up
 * - `vod`: sequential, paced, waits for every frame
 * - `dvr`: VOD over a relay cache: 2 s gap timeout, rebuffer on underrun
 * - `unknown`: adaptive detection
 */
export type PlayoutPreset =
  | 'video-call'
  | 'audio-call'
  | 'gaming'
  | 'live-sports'
  | 'webinar'
  | 'broadcast'
  | 'vod'
  | 'dvr'
  | 'unknown';

/** Catalog description equivalent to a preset */
export function presetTrackInfo(preset: PlayoutPreset): CatalogTrackInfo {
  switch (preset) {
    case 'video-call':
      return { isLive: true, buffers: { target: 40, min: 20, max: 150 }, targetLatency: 150 };
    case 'audio-call':
      return { isLive: true, kind: 'audio', buffers: { target: 40, min: 20, max: 200 }, targetLatency: 150 };
    case 'gaming':
      return { isLive: true, buffers: { target: 10, min: 5, max: 50 }, targetLatency: 50 };
    case 'live-sports':
      return { isLive: true, buffers: { target: 60, min: 30, max: 300 }, targetLatency: 500 };
    case 'webinar':
      return { isLive: true, targetLatency: 2000 };
    case 'broadcast':
      return { isLive: true, targetLatency: 5000 };
    case 'vod':
    case 'dvr':
      return { isLive: false };
    case 'unknown':
      return {};
  }
}

/** Build a PlayoutBuffer from a preset */
export function createPlayoutBufferFromPreset<T>(
  preset: PlayoutPreset,
  options: CatalogBufferOptions<T> = {},
): PlayoutBuffer<T> {
  const t = presetTrackInfo(preset);
  let policy: ReleasePolicy<T>;
  switch (preset) {
    case 'video-call':
    case 'gaming': {
      const live = liveConfigFromCatalog(t).policy;
      live.skipToLatestGroup = true;
      live.skipGraceFrames = preset === 'gaming' ? 1 : 2;
      policy = new LiveReleasePolicy<T>(live);
      break;
    }
    case 'broadcast': {
      const live = liveConfigFromCatalog(t).policy;
      live.enableCatchUp = false;
      policy = new LiveReleasePolicy<T>(live);
      break;
    }
    case 'dvr':
      policy = new VodReleasePolicy<T>({
        ...vodConfigFromCatalog(t),
        maxWaitTimeMs: 2000,
        gapSkipMode: 'group',
        rebufferThreshold: 2,
      });
      break;
    default:
      policy = makeReleasePolicy<T>(t);
      break;
  }
  return new PlayoutBuffer<T>(policy, {
    ...bufferConfigFromCatalog(t),
    ...(options.tickProvider ? { tickProvider: options.tickProvider } : {}),
    ...options.bufferConfig,
  });
}
