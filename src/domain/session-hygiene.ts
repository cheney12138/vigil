import type {
  ArchivedHygieneBaseline,
  ArchivedHygieneCacheSample,
  FactEvent,
  RuleAlert,
  SessionDiskFootprint,
  SessionHygieneLevel,
  SessionHygieneReason,
  SessionHygieneReasonCode,
  SessionHygieneReport,
  SessionHygieneTelemetry,
  TurnProjection,
} from './types.js';
import { lookupModelSpec } from './wave-telemetry.js';

/**
 * Pure 0-token Evidence-First V4 Session Hygiene domain engine (Layer 2).
 *
 * Strictly pure: no Node I/O, no clocks, no adapters, no LLMs, no agent-specific branching.
 *
 * Core principle:
 * - Tier A (Hard Rollover Triggers -> `alert` / `rollover_recommended`): only objective
 *   communication/payload/latency degradations that opening `/new` actually fixes.
 * - Tier B (Soft Diagnostics -> `watch` max): subjective longevity/size proxies
 *   (`compaction_count_high`, `disk_footprint_bloat`) NEVER emit standalone `rollover_recommended`.
 * - Multi-Watch Compound Escalation (`multi_watch_compounded`): when multiple active
 *   degradation `watch` signals converge (anchored by objective Tier A signals and excluding
 *   passive `idle_cache_cold`), escalate smoothly to `rollover_recommended` to prevent
 *   single-metric boundary flickering (e.g. latency hovering 0.4s below the 15s hard cutoff).
 */

export interface SessionHygieneThresholds {
  readonly watchCompactionCount: number;
  readonly rolloverCompactionCountWithFloor: number;
  readonly watchPostCompactionFloorRatio: number;
  readonly rolloverPostCompactionFloorRatio: number;
  readonly watchContextFillRatio: number;
  readonly rolloverContextFillRatio: number;
  readonly watchFootprintBytes: number;
  readonly rolloverFootprintBytesHard: number;
  readonly rolloverFootprintBytesWithTurns: number;
  readonly rolloverFootprintMinTurns: number;
  readonly minLatencySamples: number;
  readonly watchLatencyRatio: number;
  readonly watchLatencyMinRecentMs: number;
  readonly rolloverLatencyRatio: number;
  readonly rolloverLatencyMinRecentMs: number;
}

export const DEFAULT_SESSION_HYGIENE_THRESHOLDS: SessionHygieneThresholds = {
  watchCompactionCount: 4,
  rolloverCompactionCountWithFloor: 3,
  watchPostCompactionFloorRatio: 0.35,
  rolloverPostCompactionFloorRatio: 0.45,
  watchContextFillRatio: 0.80,
  rolloverContextFillRatio: 0.90,
  watchFootprintBytes: 80 * 1024 * 1024,
  rolloverFootprintBytesHard: 140 * 1024 * 1024,
  rolloverFootprintBytesWithTurns: 65 * 1024 * 1024,
  rolloverFootprintMinTurns: 35,
  minLatencySamples: 8,
  watchLatencyRatio: 2.0,
  watchLatencyMinRecentMs: 8_000,
  rolloverLatencyRatio: 2.5,
  rolloverLatencyMinRecentMs: 15_000,
};

const DEFAULT_WINDOW_TOKENS = 200_000;
const LIGHTWEIGHT_CHECKPOINT_MAX_TOKENS = 40_000;
const LIGHTWEIGHT_CHECKPOINT_MAX_RATIO = 0.20;

const CACHE_IDLE_TTL_MS = 10 * 60 * 1000;
const CACHE_THRASHING_MIN_CTX_TOKENS = 80_000;
const CACHE_MISS_HIT_RATIO_THRESHOLD = 0.35;
const CACHE_ALERT_STREAK = 3;
const CACHE_WATCH_STREAK = 2;
const CACHE_ALERT_UNCACHED_TOKENS = 400_000;
const CACHE_ALERT_MAX_HIT_RATIO = 0.45;
const CACHE_WATCH_UNCACHED_TOKENS = 250_000;
const CACHE_WATCH_MAX_HIT_RATIO = 0.50;

const MAX_LATENCY_RAW_MS = 180_000;
const LATENCY_OUTPUT_STREAM_TPS = 150;
const LATENCY_MAX_OUTPUT_TOKENS = 1_500;
const LATENCY_MAX_THINKING_LENGTH = 3_000;
const LATENCY_BASELINE_FLOOR_MS = 1_500;
const LATENCY_LOCAL_CAUSE_MIN_TOKENS = 150_000;
const LATENCY_LOCAL_CAUSE_MIN_FILL = 0.65;
const LATENCY_LOCAL_CAUSE_MIN_IMAGES = 6;
const LATENCY_LOCAL_CAUSE_MAX_CACHE_HIT = 0.50;

const MULTIMODAL_WATCH_IMAGES = 6;
const MULTIMODAL_ALERT_IMAGES = 12;
const MULTIMODAL_EXTREME_IMAGES = 20;
const MULTIMODAL_COMPOUND_MAX_CACHE_HIT = 0.50;

const COMPOUND_CONTEXT_FILL_ROLLOVER_RATIO = 0.85;
const LARGE_WINDOW_MIN_TOKENS = 300_000;
const LARGE_WINDOW_WATCH_TOKENS = 250_000;
const LARGE_WINDOW_COMPOUND_ALERT_TOKENS = 350_000;
const LARGE_WINDOW_UNSHRINKABLE_ROLLOVER_TOKENS = 450_000;
const LARGE_WINDOW_HARD_CEILING_TOKENS = 650_000;
const MEMORY_DRIFT_DIRECT_MIN_TOKENS = 180_000;

const WATCH_DISK_WITH_TURNS_BYTES = 50 * 1024 * 1024;
const WATCH_DISK_MIN_TURNS = 40;
const TOKENLESS_MIN_TURNS = 60;
const TOKENLESS_MIN_AGE_HOURS = 3.0;

const TIER_A_WATCH_CODES: ReadonlySet<SessionHygieneReasonCode> = new Set([
  'cache_thrashing',
  'compaction_floor_high',
  'context_fill_high',
  'multimodal_bloat',
  'latency_degraded',
]);
const TIER_B_WATCH_CODES: ReadonlySet<SessionHygieneReasonCode> = new Set([
  'compaction_count_high',
  'disk_footprint_bloat',
]);
const COMPOUND_WATCH_MIN_TIER_A = 2;
const COMPOUND_WATCH_TOTAL_ESCALATION = 4;
const COMPOUND_WATCH_TIER_A_ESCALATION = 3;
const COMPOUND_WATCH_HIGH_PRESSURE_TOTAL = 3;
const COMPOUND_WATCH_SEVERE_COMPACTION_COUNT = 10;
const COMPOUND_WATCH_NEAR_ROLLOVER_LATENCY_RATIO = 0.8;

const IMAGE_FILE_EXTENSION_PATTERN = /\.(?:png|jpe?g|webp|gif|heic)$/i;

interface HygieneAccumulatorState {
  firstTs: number | undefined;
  lastTs: number | undefined;
  compactionCount: number;
  awaitingPostCompactionSample: boolean;
  latestContextTokens: number | undefined;
  postCompactionFloorTokens: number | undefined;
  latestModel: string | undefined;
  latestModelContextWindow: number | undefined;
  lastCompactionTs: number | undefined;
  activeWindowImageCount: number;
  archivedPreCompactionImageCount: number;
  awaitingCacheColdStart: boolean;
  lastCacheActivityTs: number | undefined;
  recentCacheSamples: ArchivedHygieneCacheSample[];
  totalCacheSamplesCount: number;
  trailingCacheMissStreak: number;
  pendingToolCalls: Set<string>;
  lastTurnAnchorTs: number | undefined;
  pendingStartAnchoredNote: { readonly startTs: number; readonly out: number } | undefined;
  earlyLatencySamples: number[];
  recentLatencySamples: number[];
  latencySampleCount: number;
  archivedTotalFacts: number;
  archivedTurnCount: number;
  skipFactId: string | undefined;
}

function createHygieneState(baseline?: ArchivedHygieneBaseline): HygieneAccumulatorState {
  const compactionCount = baseline?.archivedCompactionCount ?? 0;
  const earlyLatency = [...(baseline?.earlyLatencySamples ?? [])].slice(0, 4);
  const recentLatency = [...(baseline?.recentLatencySamples ?? earlyLatency)].slice(-4);
  const recentCache = [...(baseline?.recentCacheSamples ?? [])].slice(-4);
  const preCompactionImages = baseline?.archivedPreCompactionImageCount ?? 0;
  const activeImages =
    baseline?.activeWindowImageCount ?? (compactionCount === 0 ? preCompactionImages : 0);

  return {
    firstTs: baseline?.firstTs,
    lastTs: baseline?.lastTs,
    compactionCount,
    awaitingPostCompactionSample: baseline?.awaitingPostCompactionSample ?? false,
    latestContextTokens: baseline?.latestContextTokens,
    postCompactionFloorTokens: baseline?.postCompactionFloorTokens,
    latestModel: baseline?.latestModel,
    latestModelContextWindow: baseline?.latestModelContextWindow,
    lastCompactionTs: baseline?.lastCompactionTs,
    activeWindowImageCount: activeImages,
    archivedPreCompactionImageCount: preCompactionImages,
    awaitingCacheColdStart: baseline?.awaitingCacheColdStart ?? true,
    lastCacheActivityTs: baseline?.lastCacheActivityTs,
    recentCacheSamples: recentCache,
    totalCacheSamplesCount: baseline?.totalCacheSamplesCount ?? recentCache.length,
    trailingCacheMissStreak: baseline?.trailingCacheMissStreak ?? 0,
    pendingToolCalls: new Set(baseline?.pendingToolCallIds ?? []),
    lastTurnAnchorTs: baseline?.lastTurnAnchorTs,
    pendingStartAnchoredNote: baseline?.pendingStartAnchoredNote,
    earlyLatencySamples: earlyLatency,
    recentLatencySamples: recentLatency,
    latencySampleCount: baseline?.latencySampleCount ?? earlyLatency.length,
    archivedTotalFacts: baseline?.archivedTotalFacts ?? 0,
    archivedTurnCount: baseline?.archivedTurnCount ?? 0,
    skipFactId: baseline?.skipFactId,
  };
}

function pushNormalizedLatencySample(
  rawMs: number,
  out: number,
  state: HygieneAccumulatorState,
): void {
  if (!Number.isFinite(rawMs) || rawMs <= 0 || rawMs > MAX_LATENCY_RAW_MS) {
    return;
  }
  const outputMs = (out / LATENCY_OUTPUT_STREAM_TPS) * 1000;
  const effectivePrefillMs = Math.max(0, rawMs - outputMs);
  if (state.earlyLatencySamples.length < 4) {
    state.earlyLatencySamples.push(effectivePrefillMs);
  }
  state.recentLatencySamples.push(effectivePrefillMs);
  if (state.recentLatencySamples.length > 4) {
    state.recentLatencySamples.shift();
  }
  state.latencySampleCount += 1;
}

function pushCacheSample(sample: ArchivedHygieneCacheSample, state: HygieneAccumulatorState): void {
  state.recentCacheSamples.push(sample);
  if (state.recentCacheSamples.length > 4) {
    state.recentCacheSamples.shift();
  }
  state.totalCacheSamplesCount += 1;
  if (
    sample.ctx >= CACHE_THRASHING_MIN_CTX_TOKENS &&
    sample.hitRatio < CACHE_MISS_HIT_RATIO_THRESHOLD
  ) {
    state.trailingCacheMissStreak += 1;
  } else {
    state.trailingCacheMissStreak = 0;
  }
}

function stepHygieneState(
  state: HygieneAccumulatorState,
  facts: readonly FactEvent[],
  countArchivedFacts: boolean,
): void {
  for (const fact of facts) {
    if (state.skipFactId !== undefined && fact.id === state.skipFactId) {
      continue;
    }
    if (countArchivedFacts) {
      state.archivedTotalFacts += 1;
    }
    if (Number.isFinite(fact.ts)) {
      state.firstTs = state.firstTs === undefined ? fact.ts : Math.min(state.firstTs, fact.ts);
      state.lastTs = state.lastTs === undefined ? fact.ts : Math.max(state.lastTs, fact.ts);
    }

    switch (fact.kind) {
      case 'session_meta': {
        state.awaitingCacheColdStart = true;
        state.pendingStartAnchoredNote = undefined;
        break;
      }
      case 'user_prompt': {
        const imgDelta = toNonNegativeInt(fact.imageCount);
        state.activeWindowImageCount += imgDelta;
        if (state.compactionCount === 0) {
          state.archivedPreCompactionImageCount += imgDelta;
        }
        state.pendingStartAnchoredNote = undefined;
        if (state.pendingToolCalls.size === 0 && Number.isFinite(fact.ts)) {
          state.lastTurnAnchorTs = fact.ts;
        }
        break;
      }
      case 'action_started': {
        if (typeof fact.callId === 'string' && fact.callId.length > 0) {
          state.pendingToolCalls.add(fact.callId);
        }
        state.lastTurnAnchorTs = undefined;
        if (isImageReadAction(fact.tool, fact.targetPath)) {
          state.activeWindowImageCount += 1;
          if (state.compactionCount === 0) {
            state.archivedPreCompactionImageCount += 1;
          }
        }
        break;
      }
      case 'action_finished': {
        if (typeof fact.callId === 'string' && fact.callId.length > 0) {
          state.pendingToolCalls.delete(fact.callId);
        }
        if (Number.isFinite(fact.ts)) {
          if (state.pendingStartAnchoredNote !== undefined) {
            const pending = state.pendingStartAnchoredNote;
            state.pendingStartAnchoredNote = undefined;
            pushNormalizedLatencySample(fact.ts - pending.startTs, pending.out, state);
          }
          state.lastCacheActivityTs = fact.ts;
          if (state.pendingToolCalls.size === 0) {
            state.lastTurnAnchorTs = fact.ts;
          }
        }
        break;
      }
      case 'lifecycle': {
        if (fact.state === 'waiting_user' || fact.state === 'compacting') {
          state.lastTurnAnchorTs = undefined;
          state.pendingStartAnchoredNote = undefined;
        } else if (
          fact.state === 'executing_tool' &&
          state.pendingStartAnchoredNote !== undefined &&
          Number.isFinite(fact.ts)
        ) {
          const pending = state.pendingStartAnchoredNote;
          state.pendingStartAnchoredNote = undefined;
          pushNormalizedLatencySample(fact.ts - pending.startTs, pending.out, state);
        }
        break;
      }
      case 'branch_switched': {
        state.lastTurnAnchorTs = undefined;
        state.pendingStartAnchoredNote = undefined;
        break;
      }
      case 'compaction': {
        if (
          fact.tokensBefore !== undefined &&
          Number.isFinite(fact.tokensBefore) &&
          fact.tokensBefore > 0
        ) {
          const estimatedWindow =
            state.latestModelContextWindow ??
            (state.latestModel !== undefined ? lookupModelSpec(state.latestModel)?.contextWindow : undefined) ??
            DEFAULT_WINDOW_TOKENS;
          if (
            fact.tokensBefore <
            Math.min(LIGHTWEIGHT_CHECKPOINT_MAX_TOKENS, estimatedWindow * LIGHTWEIGHT_CHECKPOINT_MAX_RATIO)
          ) {
            break;
          }
        }
        state.compactionCount += 1;
        state.awaitingPostCompactionSample = true;
        state.latestContextTokens = undefined;
        state.activeWindowImageCount = 0;
        state.awaitingCacheColdStart = true;
        state.recentCacheSamples = [];
        state.totalCacheSamplesCount = 0;
        state.trailingCacheMissStreak = 0;
        state.lastTurnAnchorTs = undefined;
        state.pendingStartAnchoredNote = undefined;
        state.pendingToolCalls.clear();
        if (Number.isFinite(fact.ts)) {
          state.lastCompactionTs = fact.ts;
        }
        break;
      }
      case 'assistant_note': {
        state.pendingStartAnchoredNote = undefined;
        const prevModel = state.latestModel;
        const model = nonEmptyText(fact.model);
        const modelChanged = model !== undefined && prevModel !== undefined && model !== prevModel;
        if (model !== undefined) {
          state.latestModel = model;
        }
        if (modelChanged) {
          state.latestModelContextWindow = undefined;
          state.awaitingCacheColdStart = true;
          state.recentCacheSamples = [];
          state.totalCacheSamplesCount = 0;
          state.trailingCacheMissStreak = 0;
          state.earlyLatencySamples = [];
          state.recentLatencySamples = [];
          state.latencySampleCount = 0;
          state.lastTurnAnchorTs = undefined;
        }
        if (
          fact.modelContextWindow !== undefined &&
          Number.isFinite(fact.modelContextWindow) &&
          fact.modelContextWindow > 0
        ) {
          state.latestModelContextWindow = Math.round(fact.modelContextWindow);
        }

        // Aborted/errored steps (e.g. 300-token error payloads) must not corrupt
        // context watermarks, post-compaction floors, cache samples, or latency samples.
        if (fact.stopReason === 'error') {
          state.lastTurnAnchorTs = undefined;
          break;
        }

        const out = toNonNegativeInt(fact.outputTokens);
        const tot = toNonNegativeInt(fact.totalTokens);
        const stepInput = tot >= out ? tot - out : 0;
        const hasCacheSplit =
          fact.uncachedInputTokens !== undefined || fact.cacheReadTokens !== undefined;
        const uncached = toNonNegativeInt(fact.uncachedInputTokens);
        const cacheRead = toNonNegativeInt(fact.cacheReadTokens);
        const rawCacheCtx = uncached + cacheRead;
        const contextTok =
          stepInput > 0 ? stepInput : (tot > 0 ? tot : (hasCacheSplit && rawCacheCtx > 0 ? rawCacheCtx : 0));

        if (contextTok > 0) {
          state.latestContextTokens = contextTok;
          if (state.awaitingPostCompactionSample) {
            state.postCompactionFloorTokens = contextTok;
            state.awaitingPostCompactionSample = false;
          }
        }

        const isIdleGapColdStart =
          state.lastCacheActivityTs !== undefined &&
          Number.isFinite(fact.ts) &&
          fact.ts - state.lastCacheActivityTs > CACHE_IDLE_TTL_MS;
        const isColdStart = state.awaitingCacheColdStart || isIdleGapColdStart;

        if (hasCacheSplit && !isColdStart) {
          const ctx = rawCacheCtx > 0 ? rawCacheCtx : (state.latestContextTokens ?? 0);
          pushCacheSample(
            {
              ctx,
              uncached,
              cacheRead,
              hitRatio: ctx > 0 ? clampRatio(cacheRead / ctx) : 1,
            },
            state,
          );
        }
        state.awaitingCacheColdStart = false;
        if (Number.isFinite(fact.ts)) {
          state.lastCacheActivityTs = fact.ts;
        }

        const thinkingLen = toNonNegativeInt(fact.thinkingLength);
        if (fact.responseDurationMs !== undefined && Number.isFinite(fact.responseDurationMs)) {
          if (out <= LATENCY_MAX_OUTPUT_TOKENS && thinkingLen <= LATENCY_MAX_THINKING_LENGTH) {
            pushNormalizedLatencySample(fact.responseDurationMs, out, state);
          }
        } else if (fact.timestampAnchor === 'start') {
          if (
            fact.stopReason === 'tool_use' &&
            Number.isFinite(fact.ts) &&
            out <= LATENCY_MAX_OUTPUT_TOKENS &&
            thinkingLen <= LATENCY_MAX_THINKING_LENGTH
          ) {
            state.pendingStartAnchoredNote = { startTs: fact.ts, out };
          }
        } else if (
          state.lastTurnAnchorTs !== undefined &&
          state.pendingToolCalls.size === 0 &&
          Number.isFinite(fact.ts)
        ) {
          const rawMs = fact.ts - state.lastTurnAnchorTs;
          if (out <= LATENCY_MAX_OUTPUT_TOKENS && thinkingLen <= LATENCY_MAX_THINKING_LENGTH) {
            pushNormalizedLatencySample(rawMs, out, state);
          }
        }
        state.lastTurnAnchorTs = undefined;
        break;
      }
      default: {
        break;
      }
    }
  }
}

/**
 * Fold evicted prefix facts into an immutable `ArchivedHygieneBaseline` so bounded
 * sliding-window telemetry matches an unbounded ledger exactly.
 */
export function foldHygieneBaseline(
  baseline: ArchivedHygieneBaseline | undefined,
  evictedFacts: readonly FactEvent[],
  options?: { readonly archivedTurnCount?: number; readonly skipFactId?: string },
): ArchivedHygieneBaseline {
  const state = createHygieneState(baseline);
  stepHygieneState(state, evictedFacts, true);
  const effectiveArchivedTurnCount = options?.archivedTurnCount ?? state.archivedTurnCount;
  const effectiveSkipFactId = options?.skipFactId ?? state.skipFactId;

  return {
    ...(state.firstTs === undefined ? {} : { firstTs: state.firstTs }),
    ...(state.lastTs === undefined ? {} : { lastTs: state.lastTs }),
    archivedTurnCount: effectiveArchivedTurnCount,
    archivedCompactionCount: state.compactionCount,
    ...(state.lastCompactionTs === undefined ? {} : { lastCompactionTs: state.lastCompactionTs }),
    ...(state.postCompactionFloorTokens === undefined
      ? {}
      : { postCompactionFloorTokens: state.postCompactionFloorTokens }),
    awaitingPostCompactionSample: state.awaitingPostCompactionSample,
    ...(state.latestContextTokens === undefined
      ? {}
      : { latestContextTokens: state.latestContextTokens }),
    ...(state.latestModel === undefined ? {} : { latestModel: state.latestModel }),
    ...(state.latestModelContextWindow === undefined
      ? {}
      : { latestModelContextWindow: state.latestModelContextWindow }),
    earlyLatencySamples: [...state.earlyLatencySamples],
    recentLatencySamples: [...state.recentLatencySamples],
    latencySampleCount: state.latencySampleCount,
    archivedTotalFacts: state.archivedTotalFacts,
    archivedPreCompactionImageCount: state.archivedPreCompactionImageCount,
    activeWindowImageCount: state.activeWindowImageCount,
    awaitingCacheColdStart: state.awaitingCacheColdStart,
    ...(state.lastCacheActivityTs === undefined
      ? {}
      : { lastCacheActivityTs: state.lastCacheActivityTs }),
    recentCacheSamples: [...state.recentCacheSamples],
    totalCacheSamplesCount: state.totalCacheSamplesCount,
    trailingCacheMissStreak: state.trailingCacheMissStreak,
    pendingToolCallIds: [...state.pendingToolCalls],
    ...(state.lastTurnAnchorTs === undefined ? {} : { lastTurnAnchorTs: state.lastTurnAnchorTs }),
    ...(state.pendingStartAnchoredNote === undefined
      ? {}
      : { pendingStartAnchoredNote: state.pendingStartAnchoredNote }),
    ...(effectiveSkipFactId === undefined ? {} : { skipFactId: effectiveSkipFactId }),
  };
}

function nonEmptyText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function toNonNegativeInt(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.round(value);
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return Number(value.toFixed(4));
}

function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function isImageReadAction(tool: string, targetPath: string | undefined): boolean {
  if (targetPath === undefined) {
    return false;
  }
  const normalizedTool = tool.trim().toLowerCase();
  if (normalizedTool !== 'read_file' && normalizedTool !== 'view_file') {
    return false;
  }
  return IMAGE_FILE_EXTENSION_PATTERN.test(targetPath.trim());
}

/**
 * Format a byte count into a compact human-readable string (e.g. `46 MB`, `1.2 GB`, `820 KB`).
 */
export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;

  if (bytes < kb) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < mb) {
    return `${Math.round(bytes / kb)} KB`;
  }
  if (bytes < gb) {
    const value = bytes / mb;
    return value >= 10 ? `${Math.round(value)} MB` : `${Number(value.toFixed(1))} MB`;
  }
  const value = bytes / gb;
  return `${Number(value.toFixed(1))} GB`;
}

/**
 * Extract pure session longevity, compaction floor, context fill, prompt-cache thrashing,
 * active-window image count, token-normalized prefill latency, and current-turn error-loop
 * telemetry from Layer 1 facts, turns, and alerts.
 */
export function extractSessionHygieneTelemetry(input: {
  readonly facts: readonly FactEvent[];
  readonly turns: readonly TurnProjection[];
  readonly alerts: readonly RuleAlert[];
  readonly nowMs?: number;
  readonly baseline?: ArchivedHygieneBaseline;
}): SessionHygieneTelemetry {
  const state = createHygieneState(input.baseline);
  stepHygieneState(state, input.facts, false);

  const {
    firstTs,
    lastTs,
    compactionCount,
    latestContextTokens,
    postCompactionFloorTokens,
    latestModel,
    latestModelContextWindow,
    lastCompactionTs,
    activeWindowImageCount,
    lastCacheActivityTs,
    recentCacheSamples,
    totalCacheSamplesCount,
    trailingCacheMissStreak,
    earlyLatencySamples,
    recentLatencySamples,
    latencySampleCount,
    archivedTurnCount,
  } = state;

  let sessionAgeHours = 0;
  if (firstTs !== undefined && lastTs !== undefined) {
    const effectiveNow =
      input.nowMs !== undefined && Number.isFinite(input.nowMs) ? input.nowMs : lastTs;
    const endTs = Math.max(lastTs, effectiveNow);
    sessionAgeHours = Math.max(0, Number(((endTs - firstTs) / 3_600_000).toFixed(2)));
  }

  const spec = latestModel === undefined ? undefined : lookupModelSpec(latestModel);
  const contextWindowTokens = latestModelContextWindow ?? spec?.contextWindow;
  const contextFillRatio =
    latestContextTokens !== undefined &&
    latestContextTokens > 0 &&
    contextWindowTokens !== undefined &&
    contextWindowTokens > 0
      ? clampRatio(latestContextTokens / contextWindowTokens)
      : undefined;
  const postCompactionFloorRatio =
    postCompactionFloorTokens !== undefined &&
    postCompactionFloorTokens > 0 &&
    contextWindowTokens !== undefined &&
    contextWindowTokens > 0
      ? clampRatio(postCompactionFloorTokens / contextWindowTokens)
      : undefined;

  let recentCacheHitRatio: number | undefined;
  let recentUncachedTokens: number | undefined;
  let cacheMissStreak: number | undefined;
  if (totalCacheSamplesCount > 0 && recentCacheSamples.length > 0) {
    recentCacheHitRatio = clampRatio(median(recentCacheSamples.map((sample) => sample.hitRatio)));
    if (totalCacheSamplesCount >= 3) {
      recentUncachedTokens = recentCacheSamples
        .slice(-3)
        .reduce((sum, sample) => sum + sample.uncached, 0);
    }
    cacheMissStreak = trailingCacheMissStreak;
  }

  let earlyMedianLatencyMs: number | undefined;
  let recentMedianLatencyMs: number | undefined;
  let latencyDegradationRatio: number | undefined;
  if (latencySampleCount >= DEFAULT_SESSION_HYGIENE_THRESHOLDS.minLatencySamples) {
    earlyMedianLatencyMs = Math.round(median(earlyLatencySamples));
    recentMedianLatencyMs = Math.round(median(recentLatencySamples));
    const effectiveBaselineMs = Math.max(earlyMedianLatencyMs, LATENCY_BASELINE_FLOOR_MS);
    latencyDegradationRatio = Number((recentMedianLatencyMs / effectiveBaselineMs).toFixed(2));
  }

  const lastTurn = input.turns.length > 0 ? input.turns[input.turns.length - 1] : undefined;
  const lastTurnStartedAt =
    lastTurn !== undefined && Number.isFinite(lastTurn.startedAt)
      ? lastTurn.startedAt
      : undefined;

  const hasMemoryDriftAlert = input.alerts.some(
    (alert) =>
      alert.resolved !== true &&
      alert.code === 'error_loop' &&
      (lastCompactionTs === undefined || alert.detectedAt >= lastCompactionTs) &&
      (lastTurnStartedAt === undefined || alert.detectedAt >= lastTurnStartedAt),
  );

  return {
    compactionCount,
    ...(latestContextTokens === undefined ? {} : { latestContextTokens }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
    ...(postCompactionFloorTokens === undefined ? {} : { postCompactionFloorTokens }),
    ...(postCompactionFloorRatio === undefined ? {} : { postCompactionFloorRatio }),
    ...(recentCacheHitRatio === undefined ? {} : { recentCacheHitRatio }),
    ...(recentUncachedTokens === undefined ? {} : { recentUncachedTokens }),
    ...(cacheMissStreak === undefined ? {} : { cacheMissStreak }),
    ...(activeWindowImageCount > 0 ? { activeWindowImageCount } : {}),
    sessionAgeHours,
    turnCount: archivedTurnCount + input.turns.length,
    ...(earlyMedianLatencyMs === undefined ? {} : { earlyMedianLatencyMs }),
    ...(recentMedianLatencyMs === undefined ? {} : { recentMedianLatencyMs }),
    ...(latencyDegradationRatio === undefined ? {} : { latencyDegradationRatio }),
    latencySampleCount,
    hasMemoryDriftAlert,
    ...(latestModel === undefined ? {} : { model: latestModel }),
    ...(lastCacheActivityTs === undefined ? {} : { lastCacheActivityTs }),
  };
}

function mergeThresholds(
  overrides: Partial<SessionHygieneThresholds> | undefined,
): SessionHygieneThresholds {
  if (overrides === undefined) {
    return DEFAULT_SESSION_HYGIENE_THRESHOLDS;
  }
  return {
    watchCompactionCount:
      overrides.watchCompactionCount ?? DEFAULT_SESSION_HYGIENE_THRESHOLDS.watchCompactionCount,
    rolloverCompactionCountWithFloor:
      overrides.rolloverCompactionCountWithFloor ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverCompactionCountWithFloor,
    watchPostCompactionFloorRatio:
      overrides.watchPostCompactionFloorRatio ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.watchPostCompactionFloorRatio,
    rolloverPostCompactionFloorRatio:
      overrides.rolloverPostCompactionFloorRatio ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverPostCompactionFloorRatio,
    watchContextFillRatio:
      overrides.watchContextFillRatio ?? DEFAULT_SESSION_HYGIENE_THRESHOLDS.watchContextFillRatio,
    rolloverContextFillRatio:
      overrides.rolloverContextFillRatio ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverContextFillRatio,
    watchFootprintBytes:
      overrides.watchFootprintBytes ?? DEFAULT_SESSION_HYGIENE_THRESHOLDS.watchFootprintBytes,
    rolloverFootprintBytesHard:
      overrides.rolloverFootprintBytesHard ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverFootprintBytesHard,
    rolloverFootprintBytesWithTurns:
      overrides.rolloverFootprintBytesWithTurns ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverFootprintBytesWithTurns,
    rolloverFootprintMinTurns:
      overrides.rolloverFootprintMinTurns ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverFootprintMinTurns,
    minLatencySamples:
      overrides.minLatencySamples ?? DEFAULT_SESSION_HYGIENE_THRESHOLDS.minLatencySamples,
    watchLatencyRatio:
      overrides.watchLatencyRatio ?? DEFAULT_SESSION_HYGIENE_THRESHOLDS.watchLatencyRatio,
    watchLatencyMinRecentMs:
      overrides.watchLatencyMinRecentMs ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.watchLatencyMinRecentMs,
    rolloverLatencyRatio:
      overrides.rolloverLatencyRatio ?? DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverLatencyRatio,
    rolloverLatencyMinRecentMs:
      overrides.rolloverLatencyMinRecentMs ??
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverLatencyMinRecentMs,
  };
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return '0';
  }
  if (tokens >= 1_000_000) {
    return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return `${Math.round(tokens)}`;
}

function buildHygieneSummary(params: {
  readonly reasons: readonly SessionHygieneReason[];
  readonly compactionCount: number;
  readonly postCompactionFloorRatio?: number;
  readonly contextFillRatio?: number;
  readonly latestContextTokens?: number;
  readonly contextWindowTokens?: number;
  readonly recentCacheHitRatio?: number;
  readonly recentUncachedTokens?: number;
  readonly activeWindowImageCount?: number;
  readonly recentMedianLatencyMs?: number;
  readonly irreversibleBytes?: number;
  readonly turnCount: number;
  readonly idleMinutes?: number;
}): string {
  const parts: string[] = [];
  let addedCompaction = false;
  let addedContextSize = false;
  const hasIdleColdReason = params.reasons.some((reason) => reason.code === 'idle_cache_cold');

  for (const reason of params.reasons) {
    if (parts.length >= 3) {
      break;
    }
    switch (reason.code) {
      case 'cache_thrashing': {
        if (
          params.recentUncachedTokens !== undefined &&
          params.recentCacheHitRatio !== undefined
        ) {
          parts.push(
            `未命中 ${formatCompactTokens(params.recentUncachedTokens)} (缓存 ${Math.round(params.recentCacheHitRatio * 100)}%)`,
          );
        } else if (params.recentCacheHitRatio !== undefined) {
          parts.push(`缓存命中 ${Math.round(params.recentCacheHitRatio * 100)}%`);
        } else {
          parts.push('缓存持续未命中');
        }
        break;
      }
      case 'compaction_floor_high': {
        if (addedCompaction) {
          break;
        }
        addedCompaction = true;
        if (params.postCompactionFloorRatio !== undefined) {
          const pct = Math.round(params.postCompactionFloorRatio * 100);
          parts.push(`历史冗余 ${pct}% (压缩 ${params.compactionCount} 次)`);
        } else {
          parts.push(`已压缩 ${params.compactionCount} 次`);
        }
        break;
      }
      case 'compaction_count_high': {
        if (addedCompaction || hasIdleColdReason) {
          break;
        }
        addedCompaction = true;
        parts.push(`已压缩 ${params.compactionCount} 次 · 细节易失真`);
        break;
      }
      case 'context_fill_high': {
        if (addedContextSize) {
          break;
        }
        const isLargeWindowCap =
          params.latestContextTokens !== undefined &&
          params.contextWindowTokens !== undefined &&
          params.contextWindowTokens > LARGE_WINDOW_MIN_TOKENS &&
          params.latestContextTokens >= LARGE_WINDOW_WATCH_TOKENS &&
          (params.contextFillRatio ?? 0) < DEFAULT_SESSION_HYGIENE_THRESHOLDS.watchContextFillRatio;
        if (isLargeWindowCap && params.latestContextTokens !== undefined) {
          parts.push(`上下文 ${formatCompactTokens(params.latestContextTokens)}`);
          addedContextSize = true;
        } else if (params.contextFillRatio !== undefined) {
          parts.push(`上下文 ${Math.round(params.contextFillRatio * 100)}%`);
          addedContextSize = true;
        }
        break;
      }
      case 'multimodal_bloat': {
        parts.push(
          params.activeWindowImageCount !== undefined
            ? `携带 ${params.activeWindowImageCount} 张图片`
            : '活跃图片偏多',
        );
        break;
      }
      case 'latency_degraded': {
        parts.push(
          params.recentMedianLatencyMs !== undefined
            ? `响应 ${(params.recentMedianLatencyMs / 1000).toFixed(1)}s`
            : '响应明显变慢',
        );
        break;
      }
      case 'disk_footprint_bloat': {
        parts.push(
          params.irreversibleBytes !== undefined && params.irreversibleBytes > 0
            ? `日志 ${formatCompactBytes(params.irreversibleBytes)}`
            : `已推进 ${params.turnCount} 轮`,
        );
        break;
      }
      case 'memory_drift_compounded': {
        parts.push('高水位叠加报错循环');
        break;
      }
      case 'multi_watch_compounded': {
        const activeWatchCount = params.reasons.filter(
          (r) =>
            r.severity === 'watch' &&
            (TIER_A_WATCH_CODES.has(r.code) || TIER_B_WATCH_CODES.has(r.code)),
        ).length;
        parts.push(activeWatchCount > 0 ? `${activeWatchCount} 项预警叠加` : '多项预警叠加');
        break;
      }
      case 'idle_cache_cold': {
        if (params.idleMinutes !== undefined && params.latestContextTokens !== undefined) {
          if (addedContextSize) {
            parts.push(`已闲置 ${params.idleMinutes} 分钟`);
          } else {
            parts.push(
              `已闲置 ${params.idleMinutes} 分钟 · 上下文 ${formatCompactTokens(params.latestContextTokens)}`,
            );
            addedContextSize = true;
          }
        } else {
          parts.push('对话闲置变重');
        }
        break;
      }
    }
  }

  if (parts.length > 0) {
    return parts.slice(0, 3).join(' · ');
  }

  const healthyParts: string[] = [];
  if (params.turnCount > 0) {
    healthyParts.push(`${params.turnCount} 轮`);
  }
  if (params.contextFillRatio !== undefined) {
    healthyParts.push(`上下文 ${Math.round(params.contextFillRatio * 100)}%`);
  }
  if (params.irreversibleBytes !== undefined && params.irreversibleBytes > 0) {
    healthyParts.push(`日志 ${formatCompactBytes(params.irreversibleBytes)}`);
  }
  return healthyParts.length > 0 ? healthyParts.slice(0, 3).join(' · ') : '上下文与磁盘体量正常';
}

/**
 * Evaluate pure 0-token Evidence-First V4 Session Hygiene from telemetry and optional disk footprint.
 * Gracefully degrades when token telemetry or disk footprint is absent.
 */
export function evaluateSessionHygiene(input: {
  readonly sessionId: string;
  readonly telemetry?: SessionHygieneTelemetry;
  readonly footprint?: SessionDiskFootprint;
  readonly thresholds?: Partial<SessionHygieneThresholds>;
  readonly globalNetworkCongestionDetected?: boolean;
  readonly nowMs?: number;
  readonly isRunning?: boolean;
  readonly coldCacheAlertEnabled?: boolean;
}): SessionHygieneReport {
  const t = mergeThresholds(input.thresholds);
  const telemetry = input.telemetry;
  const footprint = input.footprint;

  const compactionCount = telemetry?.compactionCount ?? 0;
  const contextFillRatio = telemetry?.contextFillRatio;
  const latestContextTokens = telemetry?.latestContextTokens;
  const postCompactionFloorRatio = telemetry?.postCompactionFloorRatio;
  const postCompactionFloorTokens = telemetry?.postCompactionFloorTokens;
  const recentCacheHitRatio = telemetry?.recentCacheHitRatio;
  const recentUncachedTokens = telemetry?.recentUncachedTokens;
  const cacheMissStreak = telemetry?.cacheMissStreak ?? 0;
  const activeWindowImageCount = telemetry?.activeWindowImageCount;
  const sessionAgeHours = telemetry?.sessionAgeHours ?? 0;
  const turnCount = telemetry?.turnCount ?? 0;
  const hasMemoryDriftAlert = telemetry?.hasMemoryDriftAlert ?? false;
  const latencySampleCount = telemetry?.latencySampleCount ?? 0;
  const recentMedianLatencyMs = telemetry?.recentMedianLatencyMs;
  const latencyDegradationRatio = telemetry?.latencyDegradationRatio;
  const irreversibleBytes =
    footprint !== undefined ? Math.max(0, footprint.totalBytes - footprint.tempFileBytes) : undefined;
  const effectiveIrreversible = irreversibleBytes ?? 0;

  const rawWindowTokens =
    telemetry?.contextWindowTokens !== undefined &&
    Number.isFinite(telemetry.contextWindowTokens) &&
    telemetry.contextWindowTokens > 0
      ? telemetry.contextWindowTokens
      : undefined;
  const windowTokens = rawWindowTokens ?? DEFAULT_WINDOW_TOKENS;

  const floorWatchRatio = Math.min(0.35, 220_000 / windowTokens);
  const floorRolloverRatio = Math.min(0.45, 300_000 / windowTokens);
  const floorElevatedRatio = Math.min(0.22, 180_000 / windowTokens);

  const effectiveFloorWatch =
    input.thresholds?.watchPostCompactionFloorRatio ?? floorWatchRatio;
  const effectiveFloorRollover =
    input.thresholds?.rolloverPostCompactionFloorRatio ?? floorRolloverRatio;

  const isTokenlessAgent =
    contextFillRatio === undefined &&
    postCompactionFloorRatio === undefined &&
    latestContextTokens === undefined &&
    recentCacheHitRatio === undefined &&
    compactionCount === 0;

  const reasons: SessionHygieneReason[] = [];

  // --------------------------------------------------------------------------
  // Tier A.1: cache_thrashing (Objective prompt-cache thrashing / uncached prefill)
  // --------------------------------------------------------------------------
  const hasCacheAlert =
    cacheMissStreak >= CACHE_ALERT_STREAK ||
    ((recentUncachedTokens ?? 0) >= CACHE_ALERT_UNCACHED_TOKENS &&
      (recentCacheHitRatio ?? 1) < CACHE_ALERT_MAX_HIT_RATIO);
  const hasCacheWatch =
    !hasCacheAlert &&
    (cacheMissStreak === CACHE_WATCH_STREAK ||
      ((recentUncachedTokens ?? 0) >= CACHE_WATCH_UNCACHED_TOKENS &&
        (recentCacheHitRatio ?? 1) < CACHE_WATCH_MAX_HIT_RATIO));

  if (hasCacheAlert || hasCacheWatch) {
    const hitPct = recentCacheHitRatio !== undefined ? Math.round(recentCacheHitRatio * 100) : 0;
    const detail =
      recentUncachedTokens !== undefined && recentCacheHitRatio !== undefined
        ? `近 3 步未命中缓存 ${formatCompactTokens(recentUncachedTokens)}（命中率 ${hitPct}%），每轮重算严重拖慢响应`
        : `连续 ${cacheMissStreak} 步缓存命中率仅 ${hitPct}%，每轮重算严重拖慢响应`;
    reasons.push({
      code: 'cache_thrashing',
      severity: hasCacheAlert ? 'alert' : 'watch',
      label: '缓存持续未命中',
      detail,
    });
  }

  // --------------------------------------------------------------------------
  // Tier A.5 pre-evaluation: latency_degraded (with Hard Guard 1 & Hard Guard 2)
  // --------------------------------------------------------------------------
  const hasLocalContextCause =
    (latestContextTokens ?? 0) >= LATENCY_LOCAL_CAUSE_MIN_TOKENS ||
    (contextFillRatio ?? 0) >= LATENCY_LOCAL_CAUSE_MIN_FILL ||
    (activeWindowImageCount ?? 0) >= LATENCY_LOCAL_CAUSE_MIN_IMAGES ||
    (recentCacheHitRatio ?? 1) < LATENCY_LOCAL_CAUSE_MAX_CACHE_HIT ||
    (postCompactionFloorRatio ?? 0) >= effectiveFloorWatch;

  const canEvaluateLatency =
    input.globalNetworkCongestionDetected !== true &&
    hasLocalContextCause &&
    latencySampleCount >= t.minLatencySamples &&
    recentMedianLatencyMs !== undefined &&
    latencyDegradationRatio !== undefined;

  const hasLatencyAlert =
    canEvaluateLatency &&
    recentMedianLatencyMs >= t.rolloverLatencyMinRecentMs &&
    latencyDegradationRatio >= t.rolloverLatencyRatio;
  const hasLatencyWatch =
    canEvaluateLatency &&
    !hasLatencyAlert &&
    recentMedianLatencyMs >= t.watchLatencyMinRecentMs &&
    latencyDegradationRatio >= t.watchLatencyRatio;

  // --------------------------------------------------------------------------
  // Tier A.2: compaction_floor_high (Unshrinkable post-compaction payload floor)
  // --------------------------------------------------------------------------
  let hasCompactionFloorReason = false;
  if (postCompactionFloorRatio !== undefined) {
    const floorPct = Math.round(postCompactionFloorRatio * 100);
    if (
      (compactionCount >= 2 && postCompactionFloorRatio >= effectiveFloorRollover) ||
      (compactionCount >= t.rolloverCompactionCountWithFloor &&
        postCompactionFloorRatio >= effectiveFloorWatch)
    ) {
      hasCompactionFloorReason = true;
      reasons.push({
        code: 'compaction_floor_high',
        severity: 'alert',
        label: '压缩后历史冗余偏高',
        detail: `已压缩 ${compactionCount} 次，压缩后残留上下文仍占 ${floorPct}%`,
      });
    } else if (compactionCount >= 1 && postCompactionFloorRatio >= effectiveFloorWatch) {
      hasCompactionFloorReason = true;
      reasons.push({
        code: 'compaction_floor_high',
        severity: 'watch',
        label: '压缩后历史冗余偏高',
        detail: `已压缩 ${compactionCount} 次，压缩后残留上下文占 ${floorPct}%`,
      });
    }
  }

  // --------------------------------------------------------------------------
  // Tier A.3: context_fill_high (True active context payload ceiling)
  // --------------------------------------------------------------------------
  const isLargeWindow = windowTokens > LARGE_WINDOW_MIN_TOKENS;
  const hasLargeWindowAlert =
    isLargeWindow &&
    latestContextTokens !== undefined &&
    (latestContextTokens >= LARGE_WINDOW_HARD_CEILING_TOKENS ||
      (latestContextTokens >= LARGE_WINDOW_UNSHRINKABLE_ROLLOVER_TOKENS &&
        compactionCount >= 2 &&
        (postCompactionFloorRatio ?? 0) >= floorElevatedRatio) ||
      (latestContextTokens >= LARGE_WINDOW_COMPOUND_ALERT_TOKENS &&
        (hasCacheAlert || hasLatencyAlert || hasMemoryDriftAlert)));
  const hasLargeWindowWatch =
    isLargeWindow &&
    latestContextTokens !== undefined &&
    latestContextTokens >= LARGE_WINDOW_WATCH_TOKENS;

  if (contextFillRatio !== undefined || hasLargeWindowWatch || hasLargeWindowAlert) {
    const fillPct = contextFillRatio !== undefined ? Math.round(contextFillRatio * 100) : 0;
    const ratioAlert =
      contextFillRatio !== undefined &&
      (contextFillRatio >= t.rolloverContextFillRatio ||
        (contextFillRatio >= COMPOUND_CONTEXT_FILL_ROLLOVER_RATIO &&
          compactionCount >= 2 &&
          (postCompactionFloorRatio ?? 0) >= floorElevatedRatio));
    const ratioWatch = contextFillRatio !== undefined && contextFillRatio >= t.watchContextFillRatio;

    if (ratioAlert || hasLargeWindowAlert) {
      const detail =
        !ratioAlert && latestContextTokens !== undefined
          ? `当前上下文已达 ${formatCompactTokens(latestContextTokens)} tokens（占大窗口 ${fillPct}%），注意衰减与延迟上升`
          : `当前上下文水位已达 ${fillPct}%`;
      reasons.push({
        code: 'context_fill_high',
        severity: 'alert',
        label: '上下文窗口接近上限',
        detail,
      });
    } else if (ratioWatch || hasLargeWindowWatch) {
      const detail =
        !ratioWatch && latestContextTokens !== undefined
          ? (postCompactionFloorRatio ?? 0) < floorElevatedRatio
            ? `当前上下文已达 ${formatCompactTokens(latestContextTokens)} tokens（占大窗口 ${fillPct}%），可先 /compact 减负`
            : `当前上下文已达 ${formatCompactTokens(latestContextTokens)} tokens（占大窗口 ${fillPct}%），长上下文易稀释注意力`
          : `当前上下文水位已达 ${fillPct}%`;
      reasons.push({
        code: 'context_fill_high',
        severity: 'watch',
        label: '上下文水位偏高',
        detail,
      });
    }
  }

  // --------------------------------------------------------------------------
  // Tier A.4: multimodal_bloat (Active-window images since last compaction)
  // Active-window images are cleanly cleared by /compact, so healthy-cache,
  // low-latency sessions with 6–11 images stay `watch` (suggest /compact) and
  // only escalate to `alert` when objective degradation or extreme overload hits.
  // --------------------------------------------------------------------------
  const imageCount = activeWindowImageCount ?? 0;
  if (imageCount >= MULTIMODAL_WATCH_IMAGES) {
    const hasChronicHeavyImages =
      compactionCount >= t.watchCompactionCount &&
      ((latestContextTokens ?? 0) >= LATENCY_LOCAL_CAUSE_MIN_TOKENS ||
        (input.globalNetworkCongestionDetected !== true &&
          (recentMedianLatencyMs ?? 0) >= t.watchLatencyMinRecentMs));
    const hasHeavyImageCompound =
      imageCount >= MULTIMODAL_ALERT_IMAGES &&
      (hasLatencyWatch ||
        (postCompactionFloorRatio ?? 0) >= floorElevatedRatio ||
        (contextFillRatio ?? 0) >= t.watchContextFillRatio ||
        hasChronicHeavyImages);
    const isMultimodalAlert =
      imageCount >= MULTIMODAL_EXTREME_IMAGES ||
      hasLatencyAlert ||
      hasCacheAlert ||
      (recentCacheHitRatio ?? 1) < MULTIMODAL_COMPOUND_MAX_CACHE_HIT ||
      hasHeavyImageCompound;
    reasons.push({
      code: 'multimodal_bloat',
      severity: isMultimodalAlert ? 'alert' : 'watch',
      label: '活跃窗口图片偏多',
      detail: isMultimodalAlert
        ? hasChronicHeavyImages && !hasLatencyAlert && !hasLatencyWatch && !hasCacheAlert
          ? `当前上下文仍携带 ${imageCount} 张图片且会话已累计压缩 ${compactionCount} 次，建议切换新会话`
          : `当前上下文仍携带 ${imageCount} 张图片且已引发缓存/延迟退化，建议切换新会话`
        : `当前上下文仍携带 ${imageCount} 张图片，可先 /compact 清理避免缓存失效与 TTFT 飙升`,
    });
  }

  // --------------------------------------------------------------------------
  // Tier A.5: latency_degraded (Corroborated, network-jitter-immune TTFT degradation)
  // --------------------------------------------------------------------------
  if (
    (hasLatencyAlert || hasLatencyWatch) &&
    recentMedianLatencyMs !== undefined &&
    latencyDegradationRatio !== undefined
  ) {
    reasons.push({
      code: 'latency_degraded',
      severity: hasLatencyAlert ? 'alert' : 'watch',
      label: '首字响应明显变慢',
      detail: `近 4 步首字响应中位数 ${(recentMedianLatencyMs / 1000).toFixed(1)}s（较早期放大 ${latencyDegradationRatio.toFixed(1)}x）`,
    });
  }

  // --------------------------------------------------------------------------
  // Tier A.6: memory_drift_compounded (Only amplifies with Tier A context condition)
  // --------------------------------------------------------------------------
  const hasTierAContextCondition =
    reasons.some(
      (r) =>
        r.code === 'compaction_floor_high' ||
        r.code === 'cache_thrashing' ||
        r.code === 'multimodal_bloat' ||
        r.code === 'context_fill_high',
    ) || (latestContextTokens ?? 0) >= MEMORY_DRIFT_DIRECT_MIN_TOKENS;
  if (hasMemoryDriftAlert && hasTierAContextCondition) {
    reasons.push({
      code: 'memory_drift_compounded',
      severity: 'alert',
      label: '高水位叠加报错循环',
      detail: '重会话当轮出现持续报错循环，建议直接切换新会话止损',
    });
  }

  // --------------------------------------------------------------------------
  // Tier B.0: idle_cache_cold (Opt-in proactive efficiency hint; strictly `watch`
  // so an idle completed conversation never flashes a red error box)
  // --------------------------------------------------------------------------
  let idleMinutes: number | undefined;
  if (
    input.coldCacheAlertEnabled === true &&
    input.isRunning !== true &&
    latestContextTokens !== undefined &&
    latestContextTokens >= 120_000 &&
    telemetry?.lastCacheActivityTs !== undefined &&
    input.nowMs !== undefined &&
    Number.isFinite(input.nowMs)
  ) {
    const idleMs = input.nowMs - telemetry.lastCacheActivityTs;
    if (idleMs >= 10 * 60_000 && idleMs <= 8 * 3_600_000) {
      idleMinutes = Math.max(10, Math.round(idleMs / 60_000));
      reasons.push({
        code: 'idle_cache_cold',
        severity: 'watch',
        label: '对话已闲置，开新窗更快',
        detail: `当前对话约 ${formatCompactTokens(latestContextTokens)}，已闲置 ${idleMinutes} 分钟。继续追问会从头重算整段历史导致明显变慢，建议复制摘要开新对话。`,
      });
    }
  }

  // --------------------------------------------------------------------------
  // Tier B — Soft Diagnostic Indicators (STRICTLY `severity: 'watch'` MAX!)
  // --------------------------------------------------------------------------
  if (compactionCount >= t.watchCompactionCount && !hasCompactionFloorReason) {
    reasons.push({
      code: 'compaction_count_high',
      severity: 'watch',
      label: '上下文多次压缩',
      detail: `会话已累计压缩 ${compactionCount} 次，留意信息丢失`,
    });
  }

  const tempCount = footprint?.tempFileCount ?? 0;
  const tempBytes = footprint?.tempFileBytes ?? 0;
  const diskDetail =
    tempCount > 0
      ? `不可逆会话日志 ${formatCompactBytes(effectiveIrreversible)}（另有 ${tempCount} 个可清理临时文件 ${formatCompactBytes(tempBytes)}）`
      : `不可逆会话日志占用 ${formatCompactBytes(effectiveIrreversible)}`;

  const hasDiskWatch =
    effectiveIrreversible >= t.watchFootprintBytes ||
    (effectiveIrreversible >= WATCH_DISK_WITH_TURNS_BYTES && turnCount >= WATCH_DISK_MIN_TURNS);
  const hasTokenlessLongevityWatch =
    isTokenlessAgent && turnCount >= TOKENLESS_MIN_TURNS && sessionAgeHours >= TOKENLESS_MIN_AGE_HOURS;

  if (hasDiskWatch || hasTokenlessLongevityWatch) {
    reasons.push({
      code: 'disk_footprint_bloat',
      severity: 'watch',
      label: hasDiskWatch ? '会话磁盘产物偏大' : '长会话持续推进',
      detail: hasDiskWatch
        ? diskDetail
        : `长会话已推进 ${turnCount} 轮 (${sessionAgeHours.toFixed(1)}h)`,
    });
  }

  // --------------------------------------------------------------------------
  // Multi-Watch Compound Escalation (Anti-flicker convergence across active watches)
  // Excludes passive `idle_cache_cold` and NEVER triggers from Tier B proxies alone.
  // --------------------------------------------------------------------------
  const hasAlertAlready = reasons.some((reason) => reason.severity === 'alert');
  if (!hasAlertAlready) {
    const tierAWatches = reasons.filter(
      (reason) => reason.severity === 'watch' && TIER_A_WATCH_CODES.has(reason.code),
    );
    const tierBWatches = reasons.filter(
      (reason) => reason.severity === 'watch' && TIER_B_WATCH_CODES.has(reason.code),
    );
    const activeWatchReasons = [...tierAWatches, ...tierBWatches];

    const nearRolloverLatencyMinMs = Math.max(
      t.watchLatencyMinRecentMs,
      Math.round(t.rolloverLatencyMinRecentMs * COMPOUND_WATCH_NEAR_ROLLOVER_LATENCY_RATIO),
    );
    const hasNearRolloverLatencyWatch =
      hasLatencyWatch &&
      recentMedianLatencyMs !== undefined &&
      latencyDegradationRatio !== undefined &&
      latencyDegradationRatio >= t.rolloverLatencyRatio &&
      recentMedianLatencyMs >= nearRolloverLatencyMinMs;
    const hasSevereCompactionPressure =
      compactionCount >= COMPOUND_WATCH_SEVERE_COMPACTION_COUNT;
    const hasCacheAndLatencyPressure = hasCacheWatch && hasLatencyWatch;

    const shouldEscalateMultiWatch =
      tierAWatches.length >= COMPOUND_WATCH_TIER_A_ESCALATION ||
      (tierAWatches.length >= COMPOUND_WATCH_MIN_TIER_A &&
        activeWatchReasons.length >= COMPOUND_WATCH_TOTAL_ESCALATION) ||
      (hasNearRolloverLatencyWatch &&
        activeWatchReasons.length >= COMPOUND_WATCH_HIGH_PRESSURE_TOTAL) ||
      (tierAWatches.length >= COMPOUND_WATCH_MIN_TIER_A &&
        activeWatchReasons.length >= COMPOUND_WATCH_HIGH_PRESSURE_TOTAL &&
        (hasSevereCompactionPressure || hasCacheAndLatencyPressure));

    if (shouldEscalateMultiWatch) {
      const watchLabels = activeWatchReasons.map((reason) => reason.label).join('、');
      reasons.push({
        code: 'multi_watch_compounded',
        severity: 'alert',
        label: '多项预警复合升级',
        detail: `同时命中 ${activeWatchReasons.length} 项会话退化信号（${watchLabels}），综合负载已高，建议直接切换新会话`,
      });
    }
  }

  // Sort: alert first, then watch (stable relative order by code evaluation priority)
  const orderedReasons = [
    ...reasons.filter((reason) => reason.severity === 'alert'),
    ...reasons.filter((reason) => reason.severity === 'watch'),
  ];

  let level: SessionHygieneLevel = 'healthy';
  if (orderedReasons.some((reason) => reason.severity === 'alert')) {
    level = 'rollover_recommended';
  } else if (orderedReasons.length > 0) {
    level = 'watch';
  }

  let headline =
    level === 'rollover_recommended'
      ? '建议切换新会话'
      : level === 'watch'
        ? '长会话留意收口'
        : '会话状态轻快';
  if (orderedReasons.some((reason) => reason.code === 'idle_cache_cold') && level === 'watch') {
    headline = '对话已闲置，开新窗更快';
  }

  const summary = buildHygieneSummary({
    reasons: orderedReasons,
    compactionCount,
    postCompactionFloorRatio,
    contextFillRatio,
    latestContextTokens,
    contextWindowTokens: rawWindowTokens,
    recentCacheHitRatio,
    recentUncachedTokens,
    activeWindowImageCount,
    recentMedianLatencyMs,
    irreversibleBytes,
    turnCount,
    ...(idleMinutes === undefined ? {} : { idleMinutes }),
  });

  const inspectPath = nonEmptyText(footprint?.inspectPath);
  const trashablePaths =
    footprint !== undefined && footprint.trashablePaths.length > 0
      ? [...footprint.trashablePaths]
      : undefined;

  return {
    sessionId: input.sessionId,
    level,
    headline,
    summary,
    reasons: orderedReasons,
    compactionCount,
    ...(latestContextTokens === undefined ? {} : { latestContextTokens }),
    ...(rawWindowTokens === undefined ? {} : { contextWindowTokens: rawWindowTokens }),
    ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
    ...(postCompactionFloorRatio === undefined ? {} : { postCompactionFloorRatio }),
    ...(postCompactionFloorTokens === undefined ? {} : { postCompactionFloorTokens }),
    ...(recentCacheHitRatio === undefined ? {} : { recentCacheHitRatio }),
    ...(recentUncachedTokens === undefined ? {} : { recentUncachedTokens }),
    ...(activeWindowImageCount === undefined ? {} : { activeWindowImageCount }),
    sessionAgeHours,
    turnCount,
    ...(latencyDegradationRatio === undefined ? {} : { latencyDegradationRatio }),
    ...(recentMedianLatencyMs === undefined ? {} : { recentMedianLatencyMs }),
    ...(footprint === undefined
      ? {}
      : {
          totalFootprintBytes: footprint.totalBytes,
          tempFileCount: footprint.tempFileCount,
          tempFileBytes: footprint.tempFileBytes,
        }),
    ...(inspectPath === undefined ? {} : { inspectPath }),
    ...(trashablePaths === undefined ? {} : { trashablePaths }),
    ...(idleMinutes === undefined ? {} : { idleMinutes }),
  };
}
