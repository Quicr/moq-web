// SPDX-FileCopyrightText: Copyright (c) 2025 Cisco Systems
// SPDX-License-Identifier: BSD-2-Clause

/**
 * @fileoverview MOQT Media Library
 *
 * WebCodecs encoding/decoding with LOC container format for MOQT.
 * Provides complete media capture, encoding, packaging, decoding,
 * and playback pipelines.
 *
 * @packageDocumentation
 *
 * @example
 * ```typescript
 * import {
 *   PublishPipeline,
 *   SubscribePipeline,
 *   H264Encoder,
 *   OpusEncoder,
 *   LOCPackager,
 * } from '@moq-web/media';
 *
 * // Publishing pipeline
 * const publishPipeline = new PublishPipeline({
 *   video: { width: 1280, height: 720, bitrate: 2_000_000, framerate: 30 },
 *   audio: { sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 },
 * });
 *
 * publishPipeline.on('video-object', (obj) => transport.send(obj));
 * await publishPipeline.start(mediaStream);
 *
 * // Subscribe pipeline
 * const subscribePipeline = new SubscribePipeline({
 *   video: { codec: 'avc1.4D401E', codedWidth: 1280, codedHeight: 720 },
 *   audio: { sampleRate: 48000, numberOfChannels: 2 },
 * });
 *
 * subscribePipeline.on('video-frame', (frame) => render(frame));
 * await subscribePipeline.start();
 * ```
 */

// WebCodecs encoders
export { H264Encoder, H264Profiles, getCodecForResolution } from './webcodecs/video-encoder.js';
export type {
  VideoEncoderConfig,
  EncodedVideoFrame,
  VideoEncoderEvent,
} from './webcodecs/video-encoder.js';

export { OpusEncoder } from './webcodecs/audio-encoder.js';
export type {
  OpusEncoderOptions,
  EncodedAudioFrame,
  AudioEncoderEvent,
} from './webcodecs/audio-encoder.js';

// H.264 SPS parser
export { parseH264SPS } from './webcodecs/h264-sps-parser.js';
export type { H264SPSInfo } from './webcodecs/h264-sps-parser.js';

// WebCodecs decoders
export { H264Decoder } from './webcodecs/video-decoder.js';
export type {
  VideoDecoderConfig,
  VideoDecoderEvent,
} from './webcodecs/video-decoder.js';

export { OpusDecoder } from './webcodecs/audio-decoder.js';
export type {
  AudioDecoderConfig,
  AudioDecoderEvent,
} from './webcodecs/audio-decoder.js';

export { AACDecoder } from './webcodecs/aac-decoder.js';
export type {
  AACDecoderConfig,
  AACDecoderEvent,
} from './webcodecs/aac-decoder.js';

// LOC container
export {
  LOCPackager,
  LOCUnpackager,
  MediaType,
  LOCExtensionType,
  QuicRExtensionType,
  QUICR_EXTENSION_SIZES,
  createSimpleLOCPacket,
} from './loc/loc-container.js';
export type {
  LOCVideoOptions,
  LOCAudioOptions,
  LOCHeader,
  LOCExtension,
  LOCFrame,
  VideoFrameMarking,
  VADData,
} from './loc/loc-container.js';

// Timing helpers used internally by release policies (exported for advanced tuning)
export { TimingEstimator } from './pipeline/timing-estimator.js';
export { MonotonicTickProvider, WallClockTickProvider, MockTickProvider } from './pipeline/tick-provider.js';
export type { TickProvider, TickProviderConfig } from './pipeline/tick-provider.js';
export type { TimingEstimatorConfig } from './pipeline/timing-estimator.js';
export {
  ClockSkewEstimator,
  createTimingFeedback,
  serializeTimingFeedback,
  deserializeTimingFeedback,
} from './pipeline/clock-skew-estimator.js';
export type {
  TimingFeedback,
  ClockSkewEstimate,
  ClockSkewEstimatorConfig,
} from './pipeline/clock-skew-estimator.js';

// PlayoutBuffer - New architecture for frame buffering
// Separates storage (PlayoutBuffer) from release logic (ReleasePolicy)
export {
  PlayoutBuffer,
  DEFAULT_BUFFER_CONFIG,
  MAX_OBJECT_ID,
  MAX_LOC_TIMESTAMP,
  MAX_MEDIA_TIME_US,
  MAX_ARRIVAL_AGE_MS,
  DEFAULT_LOC_TIMESCALE,
  normalizeToMicros,
  isTerminalStatus,
  repairRate,
  validatePlayoutBufferConfig,
  playoutBufferConfigError,
} from './pipeline/playout-buffer.js';
export type {
  FrameEntry,
  FrameSource,
  GroupState,
  GroupStatus,
  CompletionReason,
  FrameInput,
  PlayoutBufferStats,
  PlayoutStats,
  PlayoutBufferConfig,
} from './pipeline/playout-buffer.js';

// Subgroup-aware gap finality and cross-track spatial-layer dependencies
export { SubgroupTracker, MAX_SUBGROUPS_PER_GROUP } from './pipeline/subgroup-tracker.js';
export type { GapState, GapVerdict, SubgroupResetKind } from './pipeline/subgroup-tracker.js';
export { LayerProgress } from './pipeline/layer-dependency.js';
export type { LayerDependencyMode, DependencyVerdict } from './pipeline/layer-dependency.js';

// Structured playout events and buffer health
export { PLAYOUT_EVENT_KINDS, DROP_REASONS, makePlayoutEvent } from './pipeline/playout-events.js';
export type {
  PlayoutEvent,
  PlayoutEventKind,
  PlayoutEventSink,
  DropReason,
  BufferHealth,
} from './pipeline/playout-events.js';

// Adaptive jitter estimation
export {
  JitterEstimator,
  DEFAULT_JITTER_ESTIMATOR_CONFIG,
  sanitizeJitterEstimatorConfig,
  validateJitterEstimatorConfig,
} from './pipeline/jitter-estimator.js';
export type { JitterEstimatorConfig } from './pipeline/jitter-estimator.js';

// Delivery-rate monitoring (ABR feedback)
export { DeliveryMonitor, DEFAULT_DELIVERY_MONITOR_CONFIG } from './pipeline/delivery-monitor.js';
export type {
  DeliveryMonitorConfig,
  DeliveryState,
  DeliveryTransition,
  AbrFeedback,
} from './pipeline/delivery-monitor.js';

// Release Policies - Control when frames are released from buffer
export { BaseReleasePolicy } from './pipeline/release-policy.js';
export type { ReleasePolicy, ReleasePolicyStats } from './pipeline/release-policy.js';

// VOD Release Policy - Sequential playback, no skipping
export { VodReleasePolicy, DEFAULT_VOD_POLICY_CONFIG, sanitizeVodConfig } from './pipeline/vod-release-policy.js';
export type { VodReleasePolicyConfig, VodPolicyStats, VodPolicyPhase, GapSkipMode } from './pipeline/vod-release-policy.js';

// Live Release Policy - Deadline-based with jitter buffer (replaces GroupArbiter)
export {
  LiveReleasePolicy,
  DEFAULT_LIVE_POLICY_CONFIG,
  LATENCY_PROFILES,
  liveConfigFromProfile,
  sanitizeLiveConfig,
} from './pipeline/live-release-policy.js';
export type { LiveReleasePolicyConfig, LivePolicyStats, LatencyProfile } from './pipeline/live-release-policy.js';

// Audio Release Policy - Media-clock scheduling with concealment events
export { AudioReleasePolicy, DEFAULT_AUDIO_POLICY_CONFIG, sanitizeAudioConfig } from './pipeline/audio-release-policy.js';
export type { AudioReleasePolicyConfig, AudioPolicyStats } from './pipeline/audio-release-policy.js';

// Adaptive Release Policy - Self-tuning for unknown content
export { AdaptiveReleasePolicy, DEFAULT_ADAPTIVE_POLICY_CONFIG } from './pipeline/adaptive-release-policy.js';
export type { AdaptiveReleasePolicyConfig, AdaptivePolicyStats, DetectedMode } from './pipeline/adaptive-release-policy.js';

// Shared Playback Clock - A/V sync for tracks with same renderGroup
export {
  SharedPlaybackClock,
  PlaybackClockRegistry,
  PlaybackClockBinding,
  MasterView,
  SlaveView,
} from './pipeline/shared-playback-clock.js';
export type {
  SharedPlaybackClockConfig,
  ClockDecision,
  ClockCheckResult,
  ClockRole,
  SyncDropAction,
} from './pipeline/shared-playback-clock.js';

// Presentation Reorder Buffer - Sorts decoded frames by PTS for B-frame support
export { PresentationReorderBuffer } from './pipeline/presentation-reorder-buffer.js';
export type { PresentationReorderBufferConfig } from './pipeline/presentation-reorder-buffer.js';

// PlayoutBuffer Factory - Easy creation based on content type
// Selection modes: catalog-driven, explicit config, or adaptive (default)
export {
  createPlayoutBuffer,
  createPlayoutBufferFromTrack,
  createDefaultPlayoutBuffer,
  createVodPlayoutBuffer,
  createLivePlayoutBuffer,
  createAdaptivePlayoutBuffer,
  POLICY_PRESETS,
  createPlayoutBufferFromCatalog,
  createPlayoutBufferFromPreset,
  makeReleasePolicy,
  selectPolicy,
  profileForLatency,
  layerHintsFor,
  sanitizeCatalogTrack,
  liveConfigFromCatalog,
  vodConfigFromCatalog,
  audioConfigFromCatalog,
  adaptiveConfigFromCatalog,
  bufferConfigFromCatalog,
  presetTrackInfo,
} from './pipeline/playout-buffer-factory.js';
export type {
  TrackPolicyInfo,
  PolicyType,
  PolicyConfig,
  CatalogTrackInfo,
  CatalogLiveConfig,
  CatalogBufferOptions,
  TrackMediaKind,
  PolicyKind,
  PlayoutPreset,
} from './pipeline/playout-buffer-factory.js';

// Backpressure control
export { BackpressureController } from './pipeline/backpressure.js';
export type {
  QueuedItem,
  BackpressureConfig,
  BackpressureStats,
} from './pipeline/backpressure.js';

// Pipelines
export { PublishPipeline } from './pipeline/publish-pipeline.js';
export type {
  PublishPipelineConfig,
  PublishedObject,
  PipelineEvent,
} from './pipeline/publish-pipeline.js';

export { SubscribePipeline } from './pipeline/subscribe-pipeline.js';
export type {
  SubscribePipelineConfig,
  ReceivedObject,
  SubscribePipelineEvent,
  JitterSample,
} from './pipeline/subscribe-pipeline.js';

// Media Session
export { MediaSession } from './session/index.js';
export type {
  SessionState,
  MediaSessionEventType,
  MediaConfig,
  MediaSubscribeOptions,
  MediaPublishOptions,
  MediaSessionOptions,
  WorkerConfig,
} from './session/index.js';
export { getResolutionConfig } from './session/index.js';

// Web Workers - LOC-only encode (kept for main-thread encoding pipelines)
export {
  EncodeWorkerClient,
  createEncodeWorker,
  prepareForTransfer,
  prepareMultipleForTransfer,
} from './workers/index.js';
export type {
  EncodeWorkerRequest,
  EncodeWorkerResponse,
  EncodeWorkerConfig,
} from './workers/index.js';

// Web Workers - Codec + LOC (WebCodecs in worker)
export {
  CodecEncodeWorkerClient,
  CodecDecodeWorkerClient,
} from './workers/index.js';
export type {
  CodecEncodeWorkerConfig,
  VideoEncoderWorkerConfig,
  AudioEncoderWorkerConfig,
  VideoEncodedResult,
  AudioEncodedResult,
  CodecDecodeWorkerConfig,
  VideoDecoderWorkerConfig,
  AudioDecoderWorkerConfig,
  VideoDecodedResult,
  AudioDecodedResult,
} from './workers/index.js';

// Voice Activity Detection
export { BaseVAD, LibfvadVAD, SileroVAD } from './vad/index.js';
export type {
  VAD,
  VADConfig,
  VADResult,
  VADEvents,
  VADProvider,
  LibfvadModule,
  SileroVADFactory,
} from './vad/index.js';

// Experience Profiles
export {
  EXPERIENCE_PROFILES,
  EXPERIENCE_PROFILE_ORDER,
  getExperienceProfile,
  profileFromTargetLatency,
  detectCurrentProfile,
} from './profiles/index.js';
export type {
  ExperienceProfileName,
  DefinedProfileName,
  ExperienceProfileSettings,
  ExperienceProfile,
} from './profiles/index.js';

// VOD Loader
export { VODLoader } from './vod/vod-loader.js';
export type { VODLoadProgress, VODLoaderOptions, VODPreloadMetadata, VODAudioMetadata } from './vod/vod-loader.js';

// VOD Fetch Controller - Adaptive buffer-aware fetching for smooth VOD playback
export { VodFetchController, createVodFetchController } from './vod/vod-fetch-controller.js';
export type { VodFetchConfig, VodFetchEvents } from './vod/vod-fetch-controller.js';

// VOD Fetch Strategies
export type { FetchStrategy, FetchDecision, FetchStrategyContext } from './vod/fetch-strategy.js';
export { SbrFetchStrategy, DEFAULT_SBR_CONFIG } from './vod/sbr-fetch-strategy.js';
export type { SbrConfig } from './vod/sbr-fetch-strategy.js';
export { AbrFetchStrategy, DEFAULT_ABR_FETCH_CONFIG } from './vod/abr-fetch-strategy.js';
export type { AbrFetchConfig } from './vod/abr-fetch-strategy.js';

// MP4 Parser (for advanced use - VODLoader uses this internally)
export { MP4Parser } from './vod/mp4-parser.js';
export type { VideoTrackInfo, AudioTrackInfo, SampleEntry, MP4ParseResult } from './vod/mp4-parser.js';

// ABR (Adaptive Bitrate) Controller
export { ABRController, DEFAULT_ABR_CONFIG } from './abr/index.js';
export type {
  ABRTrack,
  ABRAlgorithm,
  ABRControllerConfig,
  ABRStats,
} from './abr/index.js';
