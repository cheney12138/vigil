import type {
  ArchivedHygieneBaseline,
  ArchivedHygieneCacheSample,
  CacheKeepaliveConfig,
  CacheWarmthProjection,
  FactEvent,
  HostPresenceState,
  HygieneDecisionSeverity,
  HygieneGuidanceTier,
  HygieneRecommendedAction,
  HygieneSuppressedReason,
  ResolvedContextBudget,
  RuleAlert,
  SessionAutoCompactStatus,
  SessionDiskFootprint,
  SessionHygieneCopy,
  SessionHygieneDecision,
  SessionHygieneEvidenceLine,
  SessionHygieneLevel,
  SessionHygieneReason,
  SessionHygieneReasonCode,
  SessionHygieneReport,
  SessionHygieneSuppressionInput,
  SessionHygieneSurfaceFlags,
  SessionHygieneTelemetry,
  TurnProjection,
} from './types.js';
import {
  calibrateEmpiricalTtlMs,
  evaluateCacheWarmth,
  isSyntheticKeepaliveFact,
  resolveModelCacheProfile,
} from './cache-warmth.js';
import { resolveEffectiveContextWindow } from './wave-telemetry.js';

export interface SessionHygieneCacheKeepaliveContext {
  readonly agentType?: string;
  readonly facts?: readonly FactEvent[];
  readonly isSubagent?: boolean;
  readonly isHeadless?: boolean;
  readonly hasPendingInteraction?: boolean;
  readonly isSessionPaused?: boolean;
  readonly keepalivePingCount?: number;
  readonly keepaliveTokensSpent?: number;
  readonly keepaliveCircuitBroken?: boolean;
  readonly isPinging?: boolean;
  readonly activeKeepaliveCount?: number;
  readonly maxConcurrentKeepalives?: number;
  readonly withinConcurrencyCap?: boolean;
  readonly sidecarAvailable?: boolean;
  readonly hostPresence?: HostPresenceState;
  readonly config?: Partial<CacheKeepaliveConfig>;
}

/**
 * Pure 0-token Orthogonal Causal Session Hygiene SSOT engine (Layer 2).
 *
 * Strictly pure: no Node I/O, no clocks, no adapters, no LLMs, no agent-specific branching.
 *
 * Core Causal Closure Axiom:
 * - Reversible payload pressure (D1: context fill / active images -> `/compact`) can NEVER
 *   escalate across categories into `new_session`, regardless of how many collinear symptoms
 *   or historical `compactionCount` ticks accumulate.
 * - Only physical `/compact` failure (D2: unshrinkable floor saturation, D3a: intra-burst
 *   prefix cache destruction with high floor / post-compaction recurrence, D3b: high-context
 *   or post-compaction unresolved error loop) can recommend `new_session`.
 * - Disk footprint (`SessionDiskFootprint`) is passed through solely for temp-file cleanup
 *   and NEVER alters context `/compact` vs `new_session` decisions.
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
  watchPostCompactionFloorRatio: 0.40,
  rolloverPostCompactionFloorRatio: 0.50,
  watchContextFillRatio: 0.80,
  rolloverContextFillRatio: 0.85,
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

// Strictly < Anthropic 5-minute ephemeral prompt-cache TTL
const CACHE_IDLE_TTL_MS = 240_000;
const CACHE_THRASHING_MIN_CTX_TOKENS = 80_000;
const CACHE_MISS_HIT_RATIO_THRESHOLD = 0.35;

const PREFIX_MIN_PREV_CTX_TOKENS = 100_000;
const PREFIX_MISS_RETENTION_THRESHOLD = 0.30;
const PREFIX_ALERT_STREAK = 3;
const PREFIX_THRASH_MIN_FLOOR_TOKENS = 100_000;

const MAX_LATENCY_RAW_MS = 180_000;
const LATENCY_OUTPUT_STREAM_TPS = 150;
const LATENCY_MAX_OUTPUT_TOKENS = 1_500;
const LATENCY_MAX_THINKING_LENGTH = 3_000;
const LATENCY_BASELINE_FLOOR_MS = 1_500;

const IMAGE_FILE_EXTENSION_PATTERN = /\.(?:png|jpe?g|webp|gif|heic)$/i;
const IMAGE_READ_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'view_file',
  'read',
  'view_image',
]);

// Orthogonal causal model thresholds
const DRIFT_MIN_FILL_RATIO = 0.65;
const DRIFT_MIN_CONTEXT_TOKENS = 180_000;
const DRIFT_SCALING_MIN_CEILING = 250_000;
const DRIFT_POST_COMPACTION_GRACE_TURNS = 2;

const FLOOR_ROLLOVER_RATIO = 0.50;
const FLOOR_ROLLOVER_MIN_FILL_RATIO = 0.80;
const FLOOR_RETENTION_MIN_FLOOR_RATIO = 0.38;
const FLOOR_RETENTION_MIN_RATIO = 0.75;
const FLOOR_RETENTION_MIN_FILL_RATIO = 0.85;
const BUDGET_FLOOR_ROLLOVER_RATIO = 0.65;
const FLOOR_WATCH_RATIO = 0.40;
const FLOOR_WATCH_MIN_FILL_RATIO = 0.75;

const AUTO_COMPACT_MANAGED_CEILING_RATIO = 0.85;
const AUTO_COMPACT_MANAGED_BUFFER_TOKENS = 32_000;

const COMPACT_MIN_RECLAIM_RATIO = 0.25;
const COMPACT_MIN_RECLAIM_TOKENS = 80_000;
const COMPACT_FILL_RATIO = 0.85;
const COMPACT_IMAGE_COUNT = 12;
const COMPACT_IMAGE_MIN_FILL_RATIO = 0.70;

const WATCH_FILL_RATIO = 0.80;
const WATCH_IMAGE_COUNT = 8;
const WATCH_IMAGE_MIN_FILL_RATIO = 0.60;

const POST_COMPACTION_GRACE_TURNS = 3;
const SNOOZE_BREAKOUT_FILL_RATIO = 0.92;
const SNOOZE_BREAKOUT_DELTA_RATIO = 0.20;

const IDLE_COLD_MIN_CONTEXT_TOKENS = 120_000;
const IDLE_COLD_MIN_FILL_RATIO = 0.45;
const IDLE_COLD_MIN_MS = 10 * 60_000;
const IDLE_COLD_MAX_MS = 8 * 3_600_000;

interface HygieneAccumulatorState {
  firstTs: number | undefined;
  lastTs: number | undefined;
  compactionCount: number;
  awaitingPostCompactionSample: boolean;
  latestContextTokens: number | undefined;
  postCompactionFloorTokens: number | undefined;
  lastPreCompactionTokens: number | undefined;
  compactionRetentionRatio: number | undefined;
  promptCount: number;
  turnCountAtLastCompaction: number | undefined;
  latestModel: string | undefined;
  latestModelContextWindow: number | undefined;
  lastCompactionTs: number | undefined;
  activeWindowPromptImageCount: number;
  activeWindowImagePaths: Set<string>;
  confirmedImagePaths: Set<string>;
  pendingImageCalls: Map<string, string>;
  archivedPreCompactionImageCount: number;
  awaitingCacheColdStart: boolean;
  lastCacheActivityTs: number | undefined;
  lastLlmStepTs: number | undefined;
  lastStepContextTokens: number | undefined;
  prefixRetentionRatio: number | undefined;
  trailingPrefixMissStreak: number;
  hadPrefixThrashBeforeCompaction: boolean;
  hadPrefixThrashInWindow: boolean;
  everSawCacheHit: boolean;
  everSawCacheHitModel: string | undefined;
  latestProvider: string | undefined;
  keepalivePingCount: number;
  keepaliveTokensSpent: number;
  keepaliveCircuitBroken: boolean;
  recentCacheSamples: ArchivedHygieneCacheSample[];
  totalCacheSamplesCount: number;
  trailingCacheMissStreak: number;
  pendingToolCalls: Set<string>;
  lastTurnAnchorTs: number | undefined;
  pendingStartAnchoredNote: { readonly startTs: number; readonly out: number } | undefined;
  earlyLatencySamples: number[];
  recentLatencySamples: number[];
  latencySampleCount: number;
  explicitLatencySampleCount: number;
  archivedTotalFacts: number;
  archivedTurnCount: number;
  sessionAgentType: string | undefined;
  skipFactId: string | undefined;
}

function createHygieneState(baseline?: ArchivedHygieneBaseline): HygieneAccumulatorState {
  const compactionCount = baseline?.archivedCompactionCount ?? 0;
  const earlyLatency = [...(baseline?.earlyLatencySamples ?? [])].slice(0, 4);
  const recentLatency = [...(baseline?.recentLatencySamples ?? earlyLatency)].slice(-4);
  const recentCache = [...(baseline?.recentCacheSamples ?? [])].slice(-4);
  const preCompactionImages = baseline?.archivedPreCompactionImageCount ?? 0;
  const imagePaths = new Set<string>(baseline?.activeWindowImagePaths ?? []);
  const confirmedPaths = new Set<string>(baseline?.confirmedImagePaths ?? []);
  const pendingImageCalls = new Map<string, string>();
  for (const entry of baseline?.pendingImageCalls ?? []) {
    pendingImageCalls.set(entry.callId, entry.path);
  }
  const activePromptImages =
    baseline?.activeWindowPromptImageCount ??
    (baseline?.activeWindowImagePaths === undefined
      ? (baseline?.activeWindowImageCount ?? (compactionCount === 0 ? preCompactionImages : 0))
      : 0);

  const baselineEverSawCacheHit =
    baseline?.everSawCacheHit === true &&
    (baseline.everSawCacheHitModel === undefined ||
      baseline.everSawCacheHitModel === baseline.latestModel);
  const everSawCacheHit =
    baselineEverSawCacheHit ||
    (baseline?.recentCacheSamples?.some((sample) => sample.hitRatio > 0) ?? false);
  const everSawCacheHitModel = baselineEverSawCacheHit
    ? (baseline?.everSawCacheHitModel ?? baseline?.latestModel)
    : everSawCacheHit
      ? baseline?.latestModel
      : undefined;

  return {
    firstTs: baseline?.firstTs,
    lastTs: baseline?.lastTs,
    compactionCount,
    awaitingPostCompactionSample: baseline?.awaitingPostCompactionSample ?? false,
    latestContextTokens: baseline?.latestContextTokens,
    postCompactionFloorTokens: baseline?.postCompactionFloorTokens,
    lastPreCompactionTokens: baseline?.lastPreCompactionTokens,
    compactionRetentionRatio: baseline?.compactionRetentionRatio,
    promptCount: baseline?.promptCount ?? 0,
    turnCountAtLastCompaction: baseline?.turnCountAtLastCompaction,
    latestModel: baseline?.latestModel,
    latestModelContextWindow: baseline?.latestModelContextWindow,
    lastCompactionTs: baseline?.lastCompactionTs,
    activeWindowPromptImageCount: activePromptImages,
    activeWindowImagePaths: imagePaths,
    confirmedImagePaths: confirmedPaths,
    pendingImageCalls,
    archivedPreCompactionImageCount: preCompactionImages,
    awaitingCacheColdStart: baseline?.awaitingCacheColdStart ?? true,
    lastCacheActivityTs: baseline?.lastCacheActivityTs,
    lastLlmStepTs: baseline?.lastLlmStepTs,
    lastStepContextTokens: baseline?.lastStepContextTokens,
    prefixRetentionRatio: baseline?.prefixRetentionRatio,
    trailingPrefixMissStreak: baseline?.trailingPrefixMissStreak ?? 0,
    hadPrefixThrashBeforeCompaction: baseline?.hadPrefixThrashBeforeCompaction ?? false,
    hadPrefixThrashInWindow: baseline?.hadPrefixThrashInWindow ?? false,
    everSawCacheHit,
    everSawCacheHitModel,
    latestProvider: undefined,
    keepalivePingCount: 0,
    keepaliveTokensSpent: 0,
    keepaliveCircuitBroken: false,
    recentCacheSamples: recentCache,
    totalCacheSamplesCount: baseline?.totalCacheSamplesCount ?? recentCache.length,
    trailingCacheMissStreak: baseline?.trailingCacheMissStreak ?? 0,
    pendingToolCalls: new Set(baseline?.pendingToolCallIds ?? []),
    lastTurnAnchorTs: baseline?.lastTurnAnchorTs,
    pendingStartAnchoredNote: baseline?.pendingStartAnchoredNote,
    earlyLatencySamples: earlyLatency,
    recentLatencySamples: recentLatency,
    latencySampleCount: baseline?.latencySampleCount ?? earlyLatency.length,
    explicitLatencySampleCount: baseline?.explicitLatencySampleCount ?? 0,
    archivedTotalFacts: baseline?.archivedTotalFacts ?? 0,
    archivedTurnCount: baseline?.archivedTurnCount ?? 0,
    sessionAgentType: baseline?.sessionAgentType,
    skipFactId: baseline?.skipFactId,
  };
}

function pushNormalizedLatencySample(
  rawMs: number,
  out: number,
  state: HygieneAccumulatorState,
  isExplicitDuration = false,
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
  if (isExplicitDuration) {
    state.explicitLatencySampleCount += 1;
  }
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

function activeImageCountOf(state: HygieneAccumulatorState): number {
  return state.activeWindowPromptImageCount + state.activeWindowImagePaths.size;
}

function hasPendingImageCallForPath(
  pendingImageCalls: ReadonlyMap<string, string>,
  targetPath: string,
): boolean {
  for (const path of pendingImageCalls.values()) {
    if (path === targetPath) {
      return true;
    }
  }
  return false;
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
    if (isSyntheticKeepaliveFact(fact)) {
      if (fact.kind === 'assistant_note') {
        const spent =
          toNonNegativeInt(fact.totalTokens) > 0
            ? toNonNegativeInt(fact.totalTokens)
            : toNonNegativeInt(fact.uncachedInputTokens) +
              toNonNegativeInt(fact.cacheReadTokens) +
              toNonNegativeInt(fact.cacheWriteTokens) +
              toNonNegativeInt(fact.outputTokens);
        if (spent > 0) {
          state.keepaliveTokensSpent += spent;
        }
        const hasError =
          fact.stopReason === 'error' ||
          (fact.errorMessage !== undefined && fact.errorMessage.trim().length > 0);
        if (
          !hasError &&
          fact.cacheReadTokens !== undefined &&
          Number.isFinite(fact.cacheReadTokens) &&
          fact.cacheReadTokens > 0
        ) {
          if (Number.isFinite(fact.ts)) {
            state.lastCacheActivityTs = fact.ts;
            state.lastLlmStepTs = fact.ts;
          }
          state.keepalivePingCount += 1;
          state.everSawCacheHit = true;
          state.everSawCacheHitModel = state.latestModel ?? nonEmptyText(fact.model);
        } else if (fact.cacheReadTokens === 0) {
          state.keepaliveCircuitBroken = true;
        }
      }
      continue;
    }
    if (Number.isFinite(fact.ts)) {
      state.firstTs = state.firstTs === undefined ? fact.ts : Math.min(state.firstTs, fact.ts);
      state.lastTs = state.lastTs === undefined ? fact.ts : Math.max(state.lastTs, fact.ts);
    }

    switch (fact.kind) {
      case 'session_meta': {
        state.sessionAgentType = nonEmptyText(fact.agentType) ?? state.sessionAgentType;
        state.awaitingCacheColdStart = true;
        state.pendingStartAnchoredNote = undefined;
        break;
      }
      case 'user_prompt': {
        state.promptCount += 1;
        state.keepalivePingCount = 0;
        state.keepaliveCircuitBroken = false;
        const imgDelta = toNonNegativeInt(fact.imageCount);
        state.activeWindowPromptImageCount += imgDelta;
        if (state.compactionCount === 0) {
          state.archivedPreCompactionImageCount = activeImageCountOf(state);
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
        if (isImageReadAction(fact.tool, fact.targetPath) && fact.targetPath !== undefined) {
          const normalizedPath = fact.targetPath.trim();
          if (normalizedPath.length > 0) {
            if (typeof fact.callId === 'string' && fact.callId.length > 0) {
              state.pendingImageCalls.set(fact.callId, normalizedPath);
            }
            state.activeWindowImagePaths.add(normalizedPath);
            if (state.compactionCount === 0) {
              state.archivedPreCompactionImageCount = activeImageCountOf(state);
            }
          }
        }
        break;
      }
      case 'action_finished': {
        if (typeof fact.callId === 'string' && fact.callId.length > 0) {
          state.pendingToolCalls.delete(fact.callId);
          const pendingImgPath = state.pendingImageCalls.get(fact.callId);
          if (pendingImgPath !== undefined) {
            state.pendingImageCalls.delete(fact.callId);
            if (fact.isError) {
              if (
                !state.confirmedImagePaths.has(pendingImgPath) &&
                !hasPendingImageCallForPath(state.pendingImageCalls, pendingImgPath)
              ) {
                state.activeWindowImagePaths.delete(pendingImgPath);
              }
            } else {
              state.confirmedImagePaths.add(pendingImgPath);
            }
            if (state.compactionCount === 0) {
              state.archivedPreCompactionImageCount = activeImageCountOf(state);
            }
          }
        }
        if (Number.isFinite(fact.ts)) {
          if (state.pendingStartAnchoredNote !== undefined) {
            const pending = state.pendingStartAnchoredNote;
            state.pendingStartAnchoredNote = undefined;
            pushNormalizedLatencySample(fact.ts - pending.startTs, pending.out, state, false);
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
          pushNormalizedLatencySample(fact.ts - pending.startTs, pending.out, state, false);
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
          fact.tokensBefore >= 0
        ) {
          const estimatedWindow =
            resolveEffectiveContextWindow({
              ...(state.latestModel === undefined ? {} : { model: state.latestModel }),
              ...(state.latestModelContextWindow === undefined
                ? {}
                : { explicitWindow: state.latestModelContextWindow }),
              ...(state.latestContextTokens === undefined
                ? {}
                : { observedContextTokens: state.latestContextTokens }),
              ...(state.sessionAgentType === undefined ? {} : { agentType: state.sessionAgentType }),
            }) ?? DEFAULT_WINDOW_TOKENS;
          if (
            fact.tokensBefore <
            Math.min(
              LIGHTWEIGHT_CHECKPOINT_MAX_TOKENS,
              estimatedWindow * LIGHTWEIGHT_CHECKPOINT_MAX_RATIO,
            )
          ) {
            break;
          }
        }
        const preCompaction =
          fact.tokensBefore !== undefined &&
          Number.isFinite(fact.tokensBefore) &&
          fact.tokensBefore > 0
            ? Math.round(fact.tokensBefore)
            : state.latestContextTokens;
        if (preCompaction !== undefined && preCompaction > 0) {
          state.lastPreCompactionTokens = preCompaction;
        }
        if (state.hadPrefixThrashInWindow) {
          state.hadPrefixThrashBeforeCompaction = true;
        }
        state.compactionCount += 1;
        state.turnCountAtLastCompaction = state.promptCount;
        const afterTokens =
          fact.tokensAfter !== undefined &&
          Number.isFinite(fact.tokensAfter) &&
          fact.tokensAfter > 0
            ? Math.round(fact.tokensAfter)
            : undefined;
        if (afterTokens !== undefined) {
          state.latestContextTokens = afterTokens;
          state.postCompactionFloorTokens = afterTokens;
          state.awaitingPostCompactionSample = false;
          state.lastStepContextTokens = afterTokens;
          if (state.lastPreCompactionTokens !== undefined && state.lastPreCompactionTokens > 0) {
            state.compactionRetentionRatio = clampRatio(
              afterTokens / state.lastPreCompactionTokens,
            );
          }
        } else {
          state.awaitingPostCompactionSample = true;
          state.compactionRetentionRatio = undefined;
          state.latestContextTokens = undefined;
          state.lastStepContextTokens = undefined;
        }
        state.activeWindowPromptImageCount = 0;
        state.activeWindowImagePaths.clear();
        state.confirmedImagePaths.clear();
        state.pendingImageCalls.clear();
        state.awaitingCacheColdStart = true;
        state.recentCacheSamples = [];
        state.totalCacheSamplesCount = 0;
        state.trailingCacheMissStreak = 0;
        state.prefixRetentionRatio = undefined;
        state.trailingPrefixMissStreak = 0;
        state.hadPrefixThrashInWindow = false;
        state.recentLatencySamples = [];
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
        const provider = nonEmptyText(fact.provider);
        const modelChanged = model !== undefined && prevModel !== undefined && model !== prevModel;
        if (model !== undefined) {
          state.latestModel = model;
        }
        if (provider !== undefined) {
          state.latestProvider = provider;
        }
        if (modelChanged) {
          state.latestModelContextWindow = undefined;
          state.latestProvider = provider;
          state.awaitingCacheColdStart = true;
          state.recentCacheSamples = [];
          state.totalCacheSamplesCount = 0;
          state.trailingCacheMissStreak = 0;
          state.lastStepContextTokens = undefined;
          state.lastLlmStepTs = undefined;
          state.prefixRetentionRatio = undefined;
          state.trailingPrefixMissStreak = 0;
          state.hadPrefixThrashInWindow = false;
          state.everSawCacheHit = false;
          state.everSawCacheHitModel = undefined;
          state.earlyLatencySamples = [];
          state.recentLatencySamples = [];
          state.latencySampleCount = 0;
          state.explicitLatencySampleCount = 0;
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
          stepInput > 0
            ? stepInput
            : tot > 0
              ? tot
              : hasCacheSplit && rawCacheCtx > 0
                ? rawCacheCtx
                : 0;

        if (contextTok > 0) {
          state.latestContextTokens = contextTok;
          if (state.awaitingPostCompactionSample) {
            state.postCompactionFloorTokens = contextTok;
            state.awaitingPostCompactionSample = false;
            if (state.lastPreCompactionTokens !== undefined && state.lastPreCompactionTokens > 0) {
              state.compactionRetentionRatio = clampRatio(
                contextTok / state.lastPreCompactionTokens,
              );
            }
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

        if (cacheRead > 0) {
          state.everSawCacheHit = true;
          state.everSawCacheHitModel = state.latestModel;
        }
        const isPrefixIdleGap =
          state.lastLlmStepTs !== undefined &&
          Number.isFinite(fact.ts) &&
          fact.ts - state.lastLlmStepTs > CACHE_IDLE_TTL_MS;
        if (isPrefixIdleGap) {
          state.trailingPrefixMissStreak = 0;
        }
        if (
          hasCacheSplit &&
          !state.awaitingCacheColdStart &&
          !isPrefixIdleGap &&
          state.lastStepContextTokens !== undefined &&
          state.lastStepContextTokens >= PREFIX_MIN_PREV_CTX_TOKENS
        ) {
          const rho = clampRatio(cacheRead / state.lastStepContextTokens);
          state.prefixRetentionRatio = rho;
          if (state.everSawCacheHit && rho < PREFIX_MISS_RETENTION_THRESHOLD) {
            state.trailingPrefixMissStreak += 1;
            if (state.trailingPrefixMissStreak >= PREFIX_ALERT_STREAK) {
              state.hadPrefixThrashInWindow = true;
            }
          } else {
            state.trailingPrefixMissStreak = 0;
          }
        }

        if (contextTok > 0) {
          state.lastStepContextTokens = contextTok;
        }
        state.awaitingCacheColdStart = false;
        if (Number.isFinite(fact.ts)) {
          state.lastCacheActivityTs = fact.ts;
          state.lastLlmStepTs = fact.ts;
        }

        const thinkingLen = toNonNegativeInt(fact.thinkingLength);
        if (fact.responseDurationMs !== undefined && Number.isFinite(fact.responseDurationMs)) {
          if (out <= LATENCY_MAX_OUTPUT_TOKENS && thinkingLen <= LATENCY_MAX_THINKING_LENGTH) {
            pushNormalizedLatencySample(fact.responseDurationMs, out, state, true);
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
            pushNormalizedLatencySample(rawMs, out, state, false);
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
  const activeImages = activeImageCountOf(state);
  const pendingImageCallsList = Array.from(state.pendingImageCalls.entries()).map(
    ([callId, path]) => ({ callId, path }),
  );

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
    ...(state.lastPreCompactionTokens === undefined
      ? {}
      : { lastPreCompactionTokens: state.lastPreCompactionTokens }),
    ...(state.compactionRetentionRatio === undefined
      ? {}
      : { compactionRetentionRatio: state.compactionRetentionRatio }),
    promptCount: state.promptCount,
    ...(state.turnCountAtLastCompaction === undefined
      ? {}
      : { turnCountAtLastCompaction: state.turnCountAtLastCompaction }),
    ...(state.latestModel === undefined ? {} : { latestModel: state.latestModel }),
    ...(state.latestModelContextWindow === undefined
      ? {}
      : { latestModelContextWindow: state.latestModelContextWindow }),
    earlyLatencySamples: [...state.earlyLatencySamples],
    recentLatencySamples: [...state.recentLatencySamples],
    latencySampleCount: state.latencySampleCount,
    explicitLatencySampleCount: state.explicitLatencySampleCount,
    archivedTotalFacts: state.archivedTotalFacts,
    archivedPreCompactionImageCount: state.archivedPreCompactionImageCount,
    activeWindowImageCount: activeImages,
    activeWindowPromptImageCount: state.activeWindowPromptImageCount,
    activeWindowImagePaths: [...state.activeWindowImagePaths],
    confirmedImagePaths: [...state.confirmedImagePaths],
    pendingImageCalls: pendingImageCallsList,
    awaitingCacheColdStart: state.awaitingCacheColdStart,
    ...(state.lastCacheActivityTs === undefined
      ? {}
      : { lastCacheActivityTs: state.lastCacheActivityTs }),
    ...(state.lastLlmStepTs === undefined ? {} : { lastLlmStepTs: state.lastLlmStepTs }),
    ...(state.lastStepContextTokens === undefined
      ? {}
      : { lastStepContextTokens: state.lastStepContextTokens }),
    ...(state.prefixRetentionRatio === undefined
      ? {}
      : { prefixRetentionRatio: state.prefixRetentionRatio }),
    trailingPrefixMissStreak: state.trailingPrefixMissStreak,
    hadPrefixThrashBeforeCompaction: state.hadPrefixThrashBeforeCompaction,
    hadPrefixThrashInWindow: state.hadPrefixThrashInWindow,
    recentCacheSamples: [...state.recentCacheSamples],
    totalCacheSamplesCount: state.totalCacheSamplesCount,
    trailingCacheMissStreak: state.trailingCacheMissStreak,
    pendingToolCallIds: [...state.pendingToolCalls],
    ...(state.lastTurnAnchorTs === undefined ? {} : { lastTurnAnchorTs: state.lastTurnAnchorTs }),
    ...(state.pendingStartAnchoredNote === undefined
      ? {}
      : { pendingStartAnchoredNote: state.pendingStartAnchoredNote }),
    ...(state.sessionAgentType === undefined ? {} : { sessionAgentType: state.sessionAgentType }),
    ...(effectiveSkipFactId === undefined ? {} : { skipFactId: effectiveSkipFactId }),
    ...(state.everSawCacheHit ? { everSawCacheHit: true } : {}),
    ...(state.everSawCacheHit && state.everSawCacheHitModel !== undefined
      ? { everSawCacheHitModel: state.everSawCacheHitModel }
      : {}),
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
  if (!IMAGE_READ_TOOLS.has(normalizedTool)) {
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
 * Extract pure session longevity, compaction floor, context fill, prefix retention,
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
    lastPreCompactionTokens,
    compactionRetentionRatio,
    latestModel,
    latestModelContextWindow,
    lastCompactionTs,
    lastCacheActivityTs,
    lastStepContextTokens,
    prefixRetentionRatio,
    trailingPrefixMissStreak,
    hadPrefixThrashBeforeCompaction,
    recentCacheSamples,
    totalCacheSamplesCount,
    trailingCacheMissStreak,
    earlyLatencySamples,
    recentLatencySamples,
    latencySampleCount,
    explicitLatencySampleCount,
    archivedTurnCount,
  } = state;

  const activeWindowImageCount = activeImageCountOf(state);
  const totalTurnCount = archivedTurnCount + input.turns.length;

  let effectiveTurnCountAtLastCompaction: number | undefined;
  if (compactionCount > 0 && state.turnCountAtLastCompaction !== undefined) {
    if (state.promptCount > 0) {
      const promptsSinceCompaction = Math.max(0, state.promptCount - state.turnCountAtLastCompaction);
      effectiveTurnCountAtLastCompaction = Math.max(0, totalTurnCount - promptsSinceCompaction);
    } else {
      effectiveTurnCountAtLastCompaction = totalTurnCount;
    }
  }

  let sessionAgeHours = 0;
  if (firstTs !== undefined && lastTs !== undefined) {
    const effectiveNow =
      input.nowMs !== undefined && Number.isFinite(input.nowMs) ? input.nowMs : lastTs;
    const endTs = Math.max(lastTs, effectiveNow);
    sessionAgeHours = Math.max(0, Number(((endTs - firstTs) / 3_600_000).toFixed(2)));
  }

  const contextWindowTokens = resolveEffectiveContextWindow({
    ...(latestModel === undefined ? {} : { model: latestModel }),
    ...(latestModelContextWindow === undefined ? {} : { explicitWindow: latestModelContextWindow }),
    ...(latestContextTokens === undefined ? {} : { observedContextTokens: latestContextTokens }),
    ...(state.sessionAgentType === undefined ? {} : { agentType: state.sessionAgentType }),
  });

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
  if (
    latencySampleCount >= DEFAULT_SESSION_HYGIENE_THRESHOLDS.minLatencySamples &&
    earlyLatencySamples.length > 0 &&
    recentLatencySamples.length > 0
  ) {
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
    ...(lastPreCompactionTokens === undefined ? {} : { lastPreCompactionTokens }),
    ...(compactionRetentionRatio === undefined ? {} : { compactionRetentionRatio }),
    ...(effectiveTurnCountAtLastCompaction === undefined
      ? {}
      : { turnCountAtLastCompaction: effectiveTurnCountAtLastCompaction }),
    ...(lastStepContextTokens === undefined ? {} : { lastStepContextTokens }),
    ...(prefixRetentionRatio === undefined ? {} : { prefixRetentionRatio }),
    ...(trailingPrefixMissStreak > 0 ? { trailingPrefixMissStreak } : {}),
    ...(hadPrefixThrashBeforeCompaction ? { hadPrefixThrashBeforeCompaction: true } : {}),
    ...(explicitLatencySampleCount > 0 ? { explicitLatencySampleCount } : {}),
    ...(recentCacheHitRatio === undefined ? {} : { recentCacheHitRatio }),
    ...(recentUncachedTokens === undefined ? {} : { recentUncachedTokens }),
    ...(cacheMissStreak === undefined ? {} : { cacheMissStreak }),
    ...(activeWindowImageCount > 0 ? { activeWindowImageCount } : {}),
    sessionAgeHours,
    turnCount: totalTurnCount,
    ...(earlyMedianLatencyMs === undefined ? {} : { earlyMedianLatencyMs }),
    ...(recentMedianLatencyMs === undefined ? {} : { recentMedianLatencyMs }),
    ...(latencyDegradationRatio === undefined ? {} : { latencyDegradationRatio }),
    latencySampleCount,
    hasMemoryDriftAlert,
    ...(latestModel === undefined ? {} : { model: latestModel }),
    ...(state.latestProvider === undefined ? {} : { provider: state.latestProvider }),
    ...(state.everSawCacheHit ? { everSawCacheHit: true } : {}),
    ...(lastCacheActivityTs === undefined ? {} : { lastCacheActivityTs }),
    ...(state.keepalivePingCount > 0 ? { keepalivePingCount: state.keepalivePingCount } : {}),
    ...(state.keepaliveTokensSpent > 0 ? { keepaliveTokensSpent: state.keepaliveTokensSpent } : {}),
    ...(state.keepaliveCircuitBroken ? { keepaliveCircuitBroken: true } : {}),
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

function formatContextFillText(params: {
  readonly latestContextTokens?: number;
  readonly effectiveWindowTokens?: number;
  readonly contextFillRatio?: number;
}): string {
  const { latestContextTokens, effectiveWindowTokens, contextFillRatio } = params;
  if (
    latestContextTokens !== undefined &&
    effectiveWindowTokens !== undefined &&
    contextFillRatio !== undefined
  ) {
    return `${formatCompactTokens(latestContextTokens)}/${formatCompactTokens(effectiveWindowTokens)} (${Math.round(contextFillRatio * 100)}%)`;
  }
  if (contextFillRatio !== undefined) {
    return `${Math.round(contextFillRatio * 100)}%`;
  }
  if (latestContextTokens !== undefined) {
    return formatCompactTokens(latestContextTokens);
  }
  return '未知';
}

function formatFloorText(params: {
  readonly postCompactionFloorTokens?: number;
  readonly postCompactionFloorRatio?: number;
}): string | undefined {
  if (params.postCompactionFloorTokens !== undefined && params.postCompactionFloorRatio !== undefined) {
    return `${formatCompactTokens(params.postCompactionFloorTokens)} (${Math.round(params.postCompactionFloorRatio * 100)}%)`;
  }
  if (params.postCompactionFloorRatio !== undefined) {
    return `${Math.round(params.postCompactionFloorRatio * 100)}%`;
  }
  if (params.postCompactionFloorTokens !== undefined) {
    return formatCompactTokens(params.postCompactionFloorTokens);
  }
  return undefined;
}

type CandidateTier = 'P0' | 'P1_floor' | 'P1_cache' | 'P2' | 'P3_idle' | 'P3_watch' | 'P4';

function buildEvidenceLines(params: {
  readonly candidateTier: CandidateTier;
  readonly fillText: string;
  readonly contextFillRatio?: number;
  readonly compactionCount: number;
  readonly postCompactionFloorTokens?: number;
  readonly postCompactionFloorRatio?: number;
  readonly compactionRetentionRatio?: number;
  readonly reclaimableTokens?: number;
  readonly calcWindow?: number;
  readonly hasReclaimableSpace: boolean;
  readonly imageCount: number;
  readonly prefixRetentionRatio?: number;
  readonly recentCacheHitRatio?: number;
  readonly trailingPrefixMissStreak: number;
  readonly hasMemoryDriftAlert: boolean;
  readonly effectiveCompactFillRatio?: number;
  readonly isBudgetFloorSaturated?: boolean;
  readonly isAutoCompactFloorCircuitBroken?: boolean;
}): readonly SessionHygieneEvidenceLine[] {
  const lines: SessionHygieneEvidenceLine[] = [];
  const compactFillThreshold = params.effectiveCompactFillRatio ?? COMPACT_FILL_RATIO;

  if (params.contextFillRatio !== undefined) {
    const threshold =
      params.candidateTier === 'P0'
        ? '>= 65%'
        : params.candidateTier === 'P1_floor'
          ? '>= 80%'
          : `>= ${Math.round(compactFillThreshold * 100)}%`;
    const triggered =
      params.candidateTier === 'P0'
        ? params.contextFillRatio >= DRIFT_MIN_FILL_RATIO
        : params.candidateTier === 'P1_floor'
          ? params.contextFillRatio >= FLOOR_ROLLOVER_MIN_FILL_RATIO
          : params.contextFillRatio >= compactFillThreshold;
    lines.push({
      label: '当前占用',
      current: params.fillText,
      threshold,
      triggered,
    });
  }

  if (params.compactionCount >= 1 && params.postCompactionFloorRatio !== undefined) {
    const floorCurrent =
      formatFloorText({
        postCompactionFloorTokens: params.postCompactionFloorTokens,
        postCompactionFloorRatio: params.postCompactionFloorRatio,
      }) ?? `${Math.round(params.postCompactionFloorRatio * 100)}%`;
    const isFloorTriggered =
      params.isBudgetFloorSaturated === true ||
      params.postCompactionFloorRatio >= FLOOR_ROLLOVER_RATIO ||
      (params.postCompactionFloorRatio >= FLOOR_RETENTION_MIN_FLOOR_RATIO &&
        (params.compactionRetentionRatio ?? 0) >= FLOOR_RETENTION_MIN_RATIO);
    lines.push({
      label: '上次压缩底噪',
      current: floorCurrent,
      threshold: '>= 50%',
      triggered: isFloorTriggered,
    });
  } else if (params.isAutoCompactFloorCircuitBroken === true) {
    lines.push({
      label: '自动整理状态',
      current: '底噪饱和熔断',
      threshold: '单次释放 >= 25% 或 80K',
      triggered: true,
    });
  }

  if (params.compactionRetentionRatio !== undefined) {
    lines.push({
      label: '末次压缩留存率',
      current: `${Math.round(params.compactionRetentionRatio * 100)}%`,
      threshold: '>= 75% (且底噪 >= 38%)',
      triggered:
        params.compactionRetentionRatio >= FLOOR_RETENTION_MIN_RATIO &&
        ((params.postCompactionFloorRatio ?? 0) >= FLOOR_RETENTION_MIN_FLOOR_RATIO ||
          params.isBudgetFloorSaturated === true),
    });
  }

  if (params.reclaimableTokens !== undefined) {
    lines.push({
      label: '预计可回收空间',
      current: formatCompactTokens(params.reclaimableTokens),
      threshold: params.calcWindow !== undefined ? '>= 25% 或 >= 80K' : '>= 80K',
      triggered: params.hasReclaimableSpace,
    });
  }

  if (params.imageCount > 0) {
    lines.push({
      label: '活跃图片数',
      current: `${params.imageCount} 张`,
      threshold: '>= 12 张 (且占用 >= 70%)',
      triggered:
        params.imageCount >= COMPACT_IMAGE_COUNT &&
        (params.contextFillRatio ?? 0) >= COMPACT_IMAGE_MIN_FILL_RATIO,
    });
  }

  const displayCacheRatio = params.prefixRetentionRatio ?? params.recentCacheHitRatio;
  if (displayCacheRatio !== undefined) {
    lines.push({
      label: '前缀缓存留存',
      current: `${Math.round(displayCacheRatio * 100)}%`,
      threshold: '连续 3 步 < 30%',
      triggered: params.trailingPrefixMissStreak >= PREFIX_ALERT_STREAK,
    });
  }

  if (params.hasMemoryDriftAlert) {
    lines.push({
      label: '当轮报错循环',
      current: '未解决',
      threshold: '高水位/刚压缩仍循环',
      triggered: params.candidateTier === 'P0',
    });
  }

  return lines;
}

function buildCopyForDecision(params: {
  readonly candidateTier: CandidateTier;
  readonly suppressedReason?: HygieneSuppressedReason;
  readonly fillText: string;
  readonly floorText?: string;
  readonly reclaimableTokens?: number;
  readonly imageCount: number;
  readonly idleMinutes?: number;
  readonly turnsSinceCompaction?: number;
  readonly compactionCount: number;
  readonly compactionRetentionRatio?: number;
  readonly postCompactionFloorRatio?: number;
  readonly prefixRetentionRatio?: number;
  readonly trailingPrefixMissStreak: number;
  readonly latestContextTokens?: number;
  readonly effectiveWindowTokens?: number;
  readonly evidenceLines: readonly SessionHygieneEvidenceLine[];
}): SessionHygieneCopy {
  const reclaimText =
    params.reclaimableTokens !== undefined && params.reclaimableTokens > 0
      ? `~${formatCompactTokens(params.reclaimableTokens)}`
      : '充足空间';
  const cleanFloorPhrase =
    params.floorText !== undefined ? `底噪仅 ${params.floorText}` : '无不可压缩底噪';

  if (
    params.suppressedReason === 'false_positive_muted' ||
    params.suppressedReason === 'snoozed_by_user' ||
    params.suppressedReason === 'post_compaction_grace' ||
    params.suppressedReason === 'auto_compact_managed'
  ) {
    const isAutoManaged = params.suppressedReason === 'auto_compact_managed';
    const explanation =
      params.suppressedReason === 'false_positive_muted'
        ? '已标为误报并永久静默本会话水位提醒。'
        : params.suppressedReason === 'snoozed_by_user'
          ? '已按你的偏好静默本会话水位提醒。'
          : isAutoManaged
            ? '已启用自动整理策略，达到阈值或本轮收尾后将自动压缩上下文，暂无需手动 /compact。'
            : '刚完成压缩，处于 3 轮观察保护期内。';
    return {
      badgeTitle: isAutoManaged ? '已托管自动整理' : '状态轻快',
      cardTitle: isAutoManaged ? '已启用自动整理上下文' : '上下文状态轻快',
      compactTitle:
        params.latestContextTokens !== undefined && params.effectiveWindowTokens !== undefined
          ? params.fillText
          : isAutoManaged
            ? '已托管自动整理'
            : '状态轻快',
      explanation,
      primaryActionTitle: '复制 /compact',
      evidenceLines: params.evidenceLines,
    };
  }

  switch (params.candidateTier) {
    case 'P0': {
      const recentCompact =
        params.compactionCount >= 1 &&
        params.turnsSinceCompaction !== undefined &&
        params.turnsSinceCompaction <= DRIFT_POST_COMPACTION_GRACE_TURNS;
      const explanation = recentCompact
        ? `压缩后 ${params.turnsSinceCompaction} 轮内仍陷报错循环（当前 ${params.fillText}），上下文已受污染，建议直接切新窗。`
        : `当前占用 ${params.fillText} 且当轮出现未解决的报错死循环，压缩会把错误轨迹带入摘要，建议直接切新窗。`;
      return {
        badgeTitle: '报错循环 · 建议切新窗',
        cardTitle: '高水位叠加报错循环，建议切新窗止损',
        compactTitle: '报错循环 · 建议切新窗',
        explanation,
        primaryActionTitle: '复制交接包',
        secondaryActionTitle: '仍试 /compact',
        evidenceLines: params.evidenceLines,
      };
    }
    case 'P1_floor': {
      const floorDisplay = params.floorText ?? '较高比例';
      const isRetentionCollapse =
        (params.postCompactionFloorRatio ?? 0) < FLOOR_ROLLOVER_RATIO &&
        (params.compactionRetentionRatio ?? 0) >= FLOOR_RETENTION_MIN_RATIO;
      const explanation = isRetentionCollapse
        ? `上次 /compact 留存率达 ${Math.round((params.compactionRetentionRatio ?? 0) * 100)}%（底噪 ${floorDisplay}），当前 ${params.fillText}，再压缩难以腾出空间，建议开新窗。`
        : `上次 /compact 后仍残留 ${floorDisplay} 不可压缩底噪，当前 ${params.fillText}（再压缩仅能释放 ${reclaimText}），建议开新窗。`;
      const compactTitle =
        params.postCompactionFloorRatio !== undefined
          ? `底噪 ${Math.round(params.postCompactionFloorRatio * 100)}% · 建议开新窗`
          : '底噪饱和 · 建议开新窗';
      return {
        badgeTitle: '底噪饱和 · 建议切新窗',
        cardTitle: '压缩后底噪已饱和，建议开新窗',
        compactTitle,
        explanation,
        primaryActionTitle: '复制交接包',
        secondaryActionTitle: '仍试 /compact',
        evidenceLines: params.evidenceLines,
      };
    }
    case 'P1_cache': {
      const rhoPct = Math.round((params.prefixRetentionRatio ?? 0) * 100);
      const floorDisplay = params.floorText ?? '未满 100K（压缩前已失效）';
      return {
        badgeTitle: '缓存连续失效 · 建议切新窗',
        cardTitle: '同轮前缀缓存连续失效，建议开新窗',
        compactTitle: `前缀留存 ${rhoPct}% · 建议开新窗`,
        explanation: `连续 ${params.trailingPrefixMissStreak} 步前缀缓存留存仅 ${rhoPct}%（当前 ${params.fillText}，底噪 ${floorDisplay}），每步重算整段前缀开销过高，建议开新窗。`,
        primaryActionTitle: '复制交接包',
        secondaryActionTitle: '仍试 /compact',
        evidenceLines: params.evidenceLines,
      };
    }
    case 'P2': {
      const hasImages = params.imageCount > 0;
      const cardTitle =
        params.imageCount >= COMPACT_IMAGE_COUNT
          ? `活跃携带 ${params.imageCount} 张图，建议 /compact 清理`
          : '上下文水位偏高，建议 /compact 减负';
      const compactTitle = hasImages
        ? `占用 ${params.fillText} · 可 /compact 清 ${params.imageCount} 张图`
        : `占用 ${params.fillText} · 建议 /compact`;
      const explanation = hasImages
        ? `当前占用 ${params.fillText}（含 ${params.imageCount} 张图），${cleanFloorPhrase}，执行 /compact 预计可释放 ${reclaimText} 并清零图片负载。`
        : `当前占用 ${params.fillText}，${cleanFloorPhrase}，执行 /compact 预计可释放 ${reclaimText}，无需重新建窗。`;
      return {
        badgeTitle: '可 /compact 减负',
        cardTitle,
        compactTitle,
        explanation,
        primaryActionTitle: '复制 /compact',
        secondaryActionTitle: '复制交接包',
        evidenceLines: params.evidenceLines,
      };
    }
    case 'P3_idle': {
      const idleMins = params.idleMinutes ?? 10;
      return {
        badgeTitle: '对话已闲置 · 开新窗更快',
        cardTitle: '对话已闲置，开新窗可避开冷重算',
        compactTitle: `已闲置 ${idleMins} 分钟 · 开新窗更快`,
        explanation: `当前占用 ${params.fillText}，已闲置 ${idleMins} 分钟，前缀缓存已过期；继续追问需重算整段历史，建议复制交接包开新对话。`,
        primaryActionTitle: '复制交接包',
        evidenceLines: params.evidenceLines,
      };
    }
    case 'P3_watch': {
      const hasImages = params.imageCount > 0;
      const compactTitle =
        params.imageCount >= WATCH_IMAGE_COUNT
          ? `占用 ${params.fillText} · 含 ${params.imageCount} 张图`
          : `占用 ${params.fillText}`;
      let explanation: string;
      if (params.imageCount >= WATCH_IMAGE_COUNT) {
        explanation = `当前占用 ${params.fillText}（含 ${params.imageCount} 张图），${cleanFloorPhrase}，后续可按需 /compact 释放 ${reclaimText}。`;
      } else if (params.compactionCount >= 1 && (params.postCompactionFloorRatio ?? 0) >= FLOOR_WATCH_RATIO) {
        explanation = `上次压缩底噪 ${params.floorText ?? ''}，当前占用 ${params.fillText}，后续可留意交接新窗。`;
      } else {
        explanation = hasImages
          ? `当前占用 ${params.fillText}（含 ${params.imageCount} 张图），${cleanFloorPhrase}，接近压缩阈值，暂无需立即干预。`
          : `当前占用 ${params.fillText}，${cleanFloorPhrase}，接近压缩阈值，暂无需立即干预。`;
      }
      return {
        badgeTitle: '水位留意',
        cardTitle: '上下文负载留意中',
        compactTitle,
        explanation,
        primaryActionTitle:
          (params.postCompactionFloorRatio ?? 0) >= FLOOR_WATCH_RATIO ? '复制交接包' : '复制 /compact',
        evidenceLines: params.evidenceLines,
      };
    }
    case 'P4': {
      const explanation =
        params.suppressedReason === 'global_network_congestion'
          ? '检测到其他轻会话同步变慢，判定为全局网络波动而非上下文膨胀。'
          : params.latestContextTokens !== undefined
            ? `当前占用 ${params.fillText}，上下文与缓存状态正常。`
            : '当前会话负载轻快，暂无需压缩或切换新窗。';
      return {
        badgeTitle: '状态轻快',
        cardTitle: '上下文状态轻快',
        compactTitle:
          params.latestContextTokens !== undefined && params.effectiveWindowTokens !== undefined
            ? params.fillText
            : '状态轻快',
        explanation,
        primaryActionTitle: '复制 /compact',
        evidenceLines: params.evidenceLines,
      };
    }
  }
}

/**
 * Evaluate pure 0-token Orthogonal Causal Session Hygiene SSOT decision from telemetry and optional disk footprint.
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
  readonly isHeadlessSurface?: boolean;
  readonly suppression?: SessionHygieneSuppressionInput;
  readonly coldCacheAlertEnabled?: boolean;
  readonly contextBudget?: ResolvedContextBudget;
  readonly autoCompactStatus?: SessionAutoCompactStatus;
  readonly cacheKeepaliveContext?: SessionHygieneCacheKeepaliveContext;
}): SessionHygieneReport {
  const telemetry = input.telemetry;
  const footprint = input.footprint;

  const compactionCount = telemetry?.compactionCount ?? 0;
  const rawLatestTokens =
    telemetry?.latestContextTokens !== undefined &&
    Number.isFinite(telemetry.latestContextTokens) &&
    telemetry.latestContextTokens > 0
      ? Math.round(telemetry.latestContextTokens)
      : undefined;

  const explicitReportedWindow =
    telemetry?.contextWindowTokens !== undefined &&
    Number.isFinite(telemetry.contextWindowTokens) &&
    telemetry.contextWindowTokens > 0
      ? Math.round(telemetry.contextWindowTokens)
      : undefined;

  const rawBudgetWindow =
    input.contextBudget?.displayWindowTokens ?? input.contextBudget?.configuredCeiling;
  const budgetWindow =
    rawBudgetWindow !== undefined && Number.isFinite(rawBudgetWindow) && rawBudgetWindow > 0
      ? Math.round(rawBudgetWindow)
      : undefined;

  const effectiveWindowTokens =
    budgetWindow !== undefined
      ? rawLatestTokens !== undefined
        ? Math.max(budgetWindow, rawLatestTokens)
        : budgetWindow
      : resolveEffectiveContextWindow({
          ...(telemetry?.model === undefined ? {} : { model: telemetry.model }),
          ...(explicitReportedWindow === undefined
            ? {}
            : { explicitWindow: explicitReportedWindow }),
          ...(rawLatestTokens === undefined ? {} : { observedContextTokens: rawLatestTokens }),
        });

  // Only synthesize calcWindow for ratio-only synthetic inputs where neither tokens nor window are given
  const hasTokenOrWindowData =
    rawLatestTokens !== undefined || effectiveWindowTokens !== undefined;
  const rawRatioFallback =
    telemetry?.contextFillRatio !== undefined && Number.isFinite(telemetry.contextFillRatio)
      ? clampRatio(telemetry.contextFillRatio)
      : undefined;

  const calcWindow =
    effectiveWindowTokens ??
    (rawLatestTokens === undefined && rawRatioFallback !== undefined
      ? DEFAULT_WINDOW_TOKENS
      : undefined);

  const effectiveContextTokens =
    rawLatestTokens ??
    (rawRatioFallback !== undefined && calcWindow !== undefined
      ? Math.round(rawRatioFallback * calcWindow)
      : undefined);

  const contextFillRatio =
    rawLatestTokens !== undefined && effectiveWindowTokens !== undefined
      ? clampRatio(rawLatestTokens / effectiveWindowTokens)
      : rawLatestTokens !== undefined && effectiveWindowTokens === undefined
        ? undefined
        : rawRatioFallback;

  const postCompactionFloorTokens =
    telemetry?.postCompactionFloorTokens !== undefined &&
    Number.isFinite(telemetry.postCompactionFloorTokens) &&
    telemetry.postCompactionFloorTokens > 0
      ? Math.round(telemetry.postCompactionFloorTokens)
      : undefined;

  const postCompactionFloorRatio =
    compactionCount >= 1
      ? postCompactionFloorTokens !== undefined && calcWindow !== undefined
        ? clampRatio(postCompactionFloorTokens / calcWindow)
        : telemetry?.postCompactionFloorRatio !== undefined &&
            Number.isFinite(telemetry.postCompactionFloorRatio)
          ? clampRatio(telemetry.postCompactionFloorRatio)
          : undefined
      : undefined;

  const lastPreCompactionTokens =
    telemetry?.lastPreCompactionTokens !== undefined &&
    Number.isFinite(telemetry.lastPreCompactionTokens) &&
    telemetry.lastPreCompactionTokens > 0
      ? Math.round(telemetry.lastPreCompactionTokens)
      : undefined;

  const compactionRetentionRatio =
    telemetry?.compactionRetentionRatio !== undefined &&
    Number.isFinite(telemetry.compactionRetentionRatio)
      ? clampRatio(telemetry.compactionRetentionRatio)
      : postCompactionFloorTokens !== undefined && lastPreCompactionTokens !== undefined
        ? clampRatio(postCompactionFloorTokens / lastPreCompactionTokens)
        : undefined;

  const recentCacheHitRatio = telemetry?.recentCacheHitRatio;
  const recentUncachedTokens = telemetry?.recentUncachedTokens;
  const prefixRetentionRatio = telemetry?.prefixRetentionRatio;
  const trailingPrefixMissStreak = telemetry?.trailingPrefixMissStreak ?? 0;
  const activeWindowImageCount = telemetry?.activeWindowImageCount;
  const imageCount = activeWindowImageCount ?? 0;
  const sessionAgeHours = telemetry?.sessionAgeHours ?? 0;
  const turnCount = telemetry?.turnCount ?? 0;
  const hasMemoryDriftAlert = telemetry?.hasMemoryDriftAlert ?? false;
  const recentMedianLatencyMs = telemetry?.recentMedianLatencyMs;
  const latencyDegradationRatio = telemetry?.latencyDegradationRatio;

  const turnsSinceCompaction =
    compactionCount >= 1 && telemetry?.turnCountAtLastCompaction !== undefined
      ? Math.max(0, turnCount - telemetry.turnCountAtLastCompaction)
      : undefined;

  // Reclaimable space R_t = max(0, C_t - F_base)
  let reclaimableTokens: number | undefined;
  if (effectiveContextTokens !== undefined) {
    let floorBaselineTokens: number;
    if (compactionCount >= 1 && postCompactionFloorTokens !== undefined) {
      floorBaselineTokens = postCompactionFloorTokens;
    } else if (compactionCount >= 1 && postCompactionFloorRatio !== undefined && calcWindow !== undefined) {
      floorBaselineTokens = Math.round(postCompactionFloorRatio * calcWindow);
    } else {
      floorBaselineTokens =
        calcWindow !== undefined
          ? Math.min(effectiveContextTokens, Math.round(0.15 * calcWindow))
          : Math.round(0.15 * effectiveContextTokens);
    }
    reclaimableTokens = Math.max(0, effectiveContextTokens - floorBaselineTokens);
  }

  const hasReclaimableSpace =
    reclaimableTokens !== undefined &&
    ((calcWindow !== undefined && reclaimableTokens / calcWindow >= COMPACT_MIN_RECLAIM_RATIO) ||
      reclaimableTokens >= COMPACT_MIN_RECLAIM_TOKENS);

  // Idle cold-cache detection (opt-in) — calibrated per model TTL so long-TTL models
  // (e.g. glm-5.4 45m, gemini-4-neon 25m, deepseek-v4 60m) never false-alarm at 10m.
  const modelCacheProfile = resolveModelCacheProfile(telemetry?.model, telemetry?.provider);
  const calibratedCacheTtl =
    input.cacheKeepaliveContext?.facts !== undefined
      ? calibrateEmpiricalTtlMs(input.cacheKeepaliveContext.facts, modelCacheProfile)
      : { ttlMs: modelCacheProfile.ttlMs, ttlSource: modelCacheProfile.ttlSource };
  const effectiveIdleColdMinMs = Math.max(IDLE_COLD_MIN_MS, calibratedCacheTtl.ttlMs + 60_000);
  const effectiveIdleColdMinMinutes = Math.max(10, Math.round(effectiveIdleColdMinMs / 60_000));

  let idleMinutes: number | undefined;
  let hasIdleColdCondition = false;
  if (
    input.isRunning !== true &&
    rawLatestTokens !== undefined &&
    rawLatestTokens >= IDLE_COLD_MIN_CONTEXT_TOKENS &&
    contextFillRatio !== undefined &&
    contextFillRatio >= IDLE_COLD_MIN_FILL_RATIO &&
    telemetry?.lastCacheActivityTs !== undefined &&
    input.nowMs !== undefined &&
    Number.isFinite(input.nowMs)
  ) {
    const idleMs = input.nowMs - telemetry.lastCacheActivityTs;
    if (idleMs >= effectiveIdleColdMinMs && idleMs <= IDLE_COLD_MAX_MS) {
      hasIdleColdCondition = true;
      idleMinutes = Math.max(effectiveIdleColdMinMinutes, Math.round(idleMs / 60_000));
    }
  }
  const isOptInIdleCold = hasIdleColdCondition && input.coldCacheAlertEnabled === true;

  // Cross-agent KV-cache warmth & keepalive projection
  let cacheWarmth: CacheWarmthProjection | undefined;
  if (
    input.cacheKeepaliveContext !== undefined ||
    (telemetry !== undefined &&
      input.nowMs !== undefined &&
      Number.isFinite(input.nowMs) &&
      (telemetry.everSawCacheHit === true || telemetry.lastCacheActivityTs !== undefined))
  ) {
    const ctx = input.cacheKeepaliveContext;
    const evalNowMs =
      input.nowMs !== undefined && Number.isFinite(input.nowMs)
        ? input.nowMs
        : (telemetry?.lastCacheActivityTs ?? 0);
    const effectivePingCount = ctx?.keepalivePingCount ?? telemetry?.keepalivePingCount;
    const effectiveTokensSpent = ctx?.keepaliveTokensSpent ?? telemetry?.keepaliveTokensSpent;
    const effectiveCircuitBroken =
      ctx?.keepaliveCircuitBroken ?? telemetry?.keepaliveCircuitBroken;
    cacheWarmth = evaluateCacheWarmth({
      nowMs: evalNowMs,
      ...(ctx?.agentType === undefined ? {} : { agentType: ctx.agentType }),
      ...(telemetry?.model === undefined ? {} : { model: telemetry.model }),
      ...(telemetry?.provider === undefined ? {} : { provider: telemetry.provider }),
      ...(ctx?.facts === undefined ? {} : { facts: ctx.facts }),
      ...(telemetry?.lastCacheActivityTs === undefined
        ? {}
        : { lastWarmTs: telemetry.lastCacheActivityTs }),
      ...(rawLatestTokens === undefined ? {} : { latestContextTokens: rawLatestTokens }),
      ...(telemetry?.everSawCacheHit === undefined
        ? {}
        : { everSawCacheHit: telemetry.everSawCacheHit }),
      ...(ctx?.isSubagent === undefined ? {} : { isSubagent: ctx.isSubagent }),
      isHeadless: ctx?.isHeadless ?? input.isHeadlessSurface,
      isRunning: input.isRunning,
      ...(ctx?.hasPendingInteraction === undefined
        ? {}
        : { hasPendingInteraction: ctx.hasPendingInteraction }),
      ...(ctx?.isSessionPaused === undefined ? {} : { isSessionPaused: ctx.isSessionPaused }),
      ...(effectivePingCount === undefined ? {} : { keepalivePingCount: effectivePingCount }),
      ...(effectiveTokensSpent === undefined ? {} : { keepaliveTokensSpent: effectiveTokensSpent }),
      ...(effectiveCircuitBroken === undefined
        ? {}
        : { keepaliveCircuitBroken: effectiveCircuitBroken }),
      ...(ctx?.isPinging === undefined ? {} : { isPinging: ctx.isPinging }),
      ...(ctx?.activeKeepaliveCount === undefined
        ? {}
        : { activeKeepaliveCount: ctx.activeKeepaliveCount }),
      ...(ctx?.maxConcurrentKeepalives === undefined
        ? {}
        : { maxConcurrentKeepalives: ctx.maxConcurrentKeepalives }),
      ...(ctx?.withinConcurrencyCap === undefined
        ? {}
        : { withinConcurrencyCap: ctx.withinConcurrencyCap }),
      ...(ctx?.sidecarAvailable === undefined ? {} : { sidecarAvailable: ctx.sidecarAvailable }),
      ...(ctx?.hostPresence === undefined ? {} : { hostPresence: ctx.hostPresence }),
      ...(ctx?.config === undefined ? {} : { config: ctx.config }),
    }).projection;
  }

  // --------------------------------------------------------------------------
  // Step 1: Orthogonal Causal Classification (P0..P4)
  // --------------------------------------------------------------------------
  const budgetCeiling =
    input.contextBudget?.configuredCeiling !== undefined &&
    Number.isFinite(input.contextBudget.configuredCeiling) &&
    input.contextBudget.configuredCeiling > 0
      ? Math.round(input.contextBudget.configuredCeiling)
      : undefined;
  const driftMinContextTokens =
    budgetCeiling !== undefined && budgetCeiling > DRIFT_SCALING_MIN_CEILING
      ? Math.max(DRIFT_MIN_CONTEXT_TOKENS, Math.round(DRIFT_MIN_FILL_RATIO * budgetCeiling))
      : DRIFT_MIN_CONTEXT_TOKENS;

  const isAutoCompactCircuitBroken =
    input.autoCompactStatus?.circuitBroken === true ||
    input.autoCompactStatus?.circuitState === 'circuit_broken';
  const isAutoCompactBackoff = input.autoCompactStatus?.circuitState === 'backoff';
  const managedAutoCompactActive =
    input.contextBudget?.isVigilManagedAutoCompact === true &&
    !isAutoCompactCircuitBroken &&
    !isAutoCompactBackoff;
  const budgetAutoCompactRatio = input.contextBudget?.effectiveAutoCompactRatio;
  const effectiveWatchFillRatio =
    managedAutoCompactActive && budgetAutoCompactRatio !== undefined
      ? Math.max(WATCH_FILL_RATIO, budgetAutoCompactRatio)
      : WATCH_FILL_RATIO;
  const effectiveCompactFillRatio =
    managedAutoCompactActive && budgetAutoCompactRatio !== undefined
      ? Math.max(COMPACT_FILL_RATIO, budgetAutoCompactRatio)
      : COMPACT_FILL_RATIO;

  const wRef =
    budgetCeiling !== undefined
      ? Math.min(budgetCeiling, input.contextBudget?.effectiveAutoCompactTokens ?? budgetCeiling)
      : input.contextBudget?.effectiveAutoCompactTokens;
  const budgetFloorRatio =
    postCompactionFloorTokens !== undefined && wRef !== undefined && wRef > 0
      ? clampRatio(postCompactionFloorTokens / wRef)
      : undefined;
  const isAutoCompactFloorCircuitBroken =
    isAutoCompactCircuitBroken && input.autoCompactStatus?.circuitReason === 'floor_saturated';
  const isBudgetFloorSaturated =
    (compactionCount >= 1 &&
      budgetFloorRatio !== undefined &&
      budgetFloorRatio >= BUDGET_FLOOR_ROLLOVER_RATIO &&
      (compactionRetentionRatio ?? 0) >= FLOOR_RETENTION_MIN_RATIO) ||
    isAutoCompactFloorCircuitBroken;

  const isP0 =
    hasMemoryDriftAlert &&
    ((contextFillRatio ?? 0) >= DRIFT_MIN_FILL_RATIO ||
      (effectiveContextTokens ?? 0) >= driftMinContextTokens ||
      (compactionCount >= 1 &&
        turnsSinceCompaction !== undefined &&
        turnsSinceCompaction <= DRIFT_POST_COMPACTION_GRACE_TURNS));

  const isD2Rollover =
    (compactionCount >= 1 &&
      postCompactionFloorRatio !== undefined &&
      contextFillRatio !== undefined &&
      ((postCompactionFloorRatio >= FLOOR_ROLLOVER_RATIO &&
        contextFillRatio >= FLOOR_ROLLOVER_MIN_FILL_RATIO) ||
        (postCompactionFloorRatio >= FLOOR_RETENTION_MIN_FLOOR_RATIO &&
          (compactionRetentionRatio ?? 0) >= FLOOR_RETENTION_MIN_RATIO &&
          contextFillRatio >= FLOOR_RETENTION_MIN_FILL_RATIO))) ||
    isBudgetFloorSaturated;

  const isD3aRollover =
    trailingPrefixMissStreak >= PREFIX_ALERT_STREAK &&
    compactionCount >= 1 &&
    ((postCompactionFloorTokens ?? 0) >= PREFIX_THRASH_MIN_FLOOR_TOKENS ||
      telemetry?.hadPrefixThrashBeforeCompaction === true);

  const isP1 = !isP0 && (isD2Rollover || isD3aRollover);

  const isP2 =
    !isP0 &&
    !isP1 &&
    hasReclaimableSpace &&
    ((contextFillRatio ?? 0) >= effectiveCompactFillRatio ||
      (imageCount >= COMPACT_IMAGE_COUNT && (contextFillRatio ?? 0) >= COMPACT_IMAGE_MIN_FILL_RATIO));

  const isP3WatchFill = !isP0 && !isP1 && !isP2 && (contextFillRatio ?? 0) >= effectiveWatchFillRatio;
  const isP3WatchImages =
    !isP0 &&
    !isP1 &&
    !isP2 &&
    imageCount >= WATCH_IMAGE_COUNT &&
    (contextFillRatio ?? 0) >= WATCH_IMAGE_MIN_FILL_RATIO;
  const isP3WatchFloor =
    !isP0 &&
    !isP1 &&
    !isP2 &&
    compactionCount >= 1 &&
    (postCompactionFloorRatio ?? 0) >= FLOOR_WATCH_RATIO &&
    (contextFillRatio ?? 0) >= FLOOR_WATCH_MIN_FILL_RATIO;

  const isP3Idle = !isP0 && !isP1 && !isP2 && isOptInIdleCold;
  const isP3Watch = !isP0 && !isP1 && !isP2 && !isP3Idle && (isP3WatchFill || isP3WatchImages || isP3WatchFloor);

  let candidateTier: CandidateTier = 'P4';
  if (isP0) {
    candidateTier = 'P0';
  } else if (isP1) {
    candidateTier = isD2Rollover ? 'P1_floor' : 'P1_cache';
  } else if (isP2) {
    candidateTier = 'P2';
  } else if (isP3Idle) {
    candidateTier = 'P3_idle';
  } else if (isP3Watch) {
    candidateTier = 'P3_watch';
  }

  let recommendedAction: HygieneRecommendedAction = 'none';
  let severity: HygieneDecisionSeverity = 'none';
  let guidanceTier: HygieneGuidanceTier | undefined;
  let primaryReasonCode: SessionHygieneReasonCode | undefined;

  if (candidateTier === 'P0') {
    recommendedAction = 'new_session';
    severity = 'urgent';
    guidanceTier = 'urgent_rollover';
    primaryReasonCode = 'memory_drift_compounded';
  } else if (candidateTier === 'P1_floor') {
    recommendedAction = 'new_session';
    severity = 'advisory';
    guidanceTier = 'rollover_recommended';
    primaryReasonCode = 'compaction_floor_high';
  } else if (candidateTier === 'P1_cache') {
    recommendedAction = 'new_session';
    severity = 'advisory';
    guidanceTier = 'rollover_recommended';
    primaryReasonCode = 'cache_thrashing';
  } else if (candidateTier === 'P2') {
    recommendedAction = 'compact';
    severity = 'gentle';
    guidanceTier = 'compact_recoverable';
    primaryReasonCode =
      (contextFillRatio ?? 0) >= effectiveCompactFillRatio ? 'context_fill_high' : 'multimodal_bloat';
  } else if (candidateTier === 'P3_idle') {
    recommendedAction = 'new_session';
    severity = 'gentle';
    primaryReasonCode = 'idle_cache_cold';
  } else if (candidateTier === 'P3_watch') {
    recommendedAction = 'none';
    severity = 'passive';
    primaryReasonCode = isP3WatchFloor
      ? 'compaction_floor_high'
      : isP3WatchFill
        ? 'context_fill_high'
        : 'multimodal_bloat';
  }

  // --------------------------------------------------------------------------
  // Step 2: Suppression & Restraint Guardrails
  // --------------------------------------------------------------------------
  const suppression = input.suppression;
  let suppressedReason: HygieneSuppressedReason | undefined;
  let mutedOut = false;

  const managedSafetyCeilingRef = budgetCeiling ?? calcWindow;
  const managedSafetyWaterline =
    managedAutoCompactActive &&
    managedSafetyCeilingRef !== undefined &&
    input.contextBudget?.effectiveAutoCompactTokens !== undefined
      ? Math.max(
          Math.round(AUTO_COMPACT_MANAGED_CEILING_RATIO * managedSafetyCeilingRef),
          input.contextBudget.effectiveAutoCompactTokens + AUTO_COMPACT_MANAGED_BUFFER_TOKENS,
        )
      : undefined;

  const isSeverePhysicalCompactionFailure =
    (candidateTier === 'P1_floor' &&
      ((compactionRetentionRatio !== undefined &&
        compactionRetentionRatio >= FLOOR_RETENTION_MIN_RATIO) ||
        (postCompactionFloorRatio ?? 0) >= 0.70)) ||
    (candidateTier === 'P1_cache' &&
      (postCompactionFloorTokens ?? 0) >= PREFIX_THRASH_MIN_FLOOR_TOKENS &&
      compactionRetentionRatio !== undefined &&
      compactionRetentionRatio >= FLOOR_RETENTION_MIN_RATIO);

  if (suppression?.mode === 'false_positive') {
    suppressedReason = 'false_positive_muted';
    mutedOut = true;
  } else if (
    candidateTier !== 'P0' &&
    !isAutoCompactFloorCircuitBroken &&
    !isSeverePhysicalCompactionFailure &&
    compactionCount >= 1 &&
    turnsSinceCompaction !== undefined &&
    turnsSinceCompaction <= POST_COMPACTION_GRACE_TURNS &&
    candidateTier !== 'P4'
  ) {
    suppressedReason = 'post_compaction_grace';
    mutedOut = true;
  } else if (suppression !== undefined && (suppression.mode === 'session' || suppression.mode === 'cooldown')) {
    const compactionInvalidated =
      suppression.compactionCountAtSuppression !== undefined &&
      compactionCount > suppression.compactionCountAtSuppression;

    if (!compactionInvalidated) {
      if (suppression.mode === 'session') {
        const breakoutP0 = candidateTier === 'P0';
        const breakoutSurge =
          contextFillRatio !== undefined &&
          contextFillRatio >= SNOOZE_BREAKOUT_FILL_RATIO &&
          contextFillRatio >= (suppression.suppressedContextRatio ?? 0) + SNOOZE_BREAKOUT_DELTA_RATIO;
        if (!breakoutP0 && !breakoutSurge && candidateTier !== 'P4') {
          suppressedReason = 'snoozed_by_user';
          mutedOut = true;
        }
      } else if (suppression.mode === 'cooldown') {
        const turnActive =
          suppression.untilTurn !== undefined ? turnCount < suppression.untilTurn : true;
        const timeActive =
          suppression.untilTs !== undefined && input.nowMs !== undefined && Number.isFinite(input.nowMs)
            ? input.nowMs < suppression.untilTs
            : true;
        const hasBound =
          suppression.untilTurn !== undefined ||
          (suppression.untilTs !== undefined && input.nowMs !== undefined && Number.isFinite(input.nowMs));
        if (hasBound && turnActive && timeActive && candidateTier !== 'P4') {
          suppressedReason = 'snoozed_by_user';
          mutedOut = true;
        }
      }
    }
  }

  if (
    !mutedOut &&
    (candidateTier === 'P2' || (candidateTier === 'P3_watch' && !isP3WatchFloor)) &&
    managedSafetyWaterline !== undefined &&
    effectiveContextTokens !== undefined &&
    effectiveContextTokens < managedSafetyWaterline
  ) {
    suppressedReason = 'auto_compact_managed';
    mutedOut = true;
  }

  if (mutedOut) {
    recommendedAction = 'none';
    severity = 'none';
    guidanceTier = undefined;
    primaryReasonCode = undefined;
  }

  const hasActionableCandidate =
    !mutedOut &&
    (candidateTier === 'P0' ||
      candidateTier === 'P1_floor' ||
      candidateTier === 'P1_cache' ||
      candidateTier === 'P2' ||
      candidateTier === 'P3_idle');

  if (!mutedOut) {
    if (input.isHeadlessSurface === true && (hasActionableCandidate || candidateTier === 'P3_watch')) {
      suppressedReason = 'headless_surface';
    } else if (input.isRunning === true && hasActionableCandidate) {
      suppressedReason = 'running_silent';
    } else if (candidateTier === 'P4') {
      const hasSubThresholdSignal =
        hasMemoryDriftAlert ||
        ((contextFillRatio ?? 0) >= effectiveCompactFillRatio && !hasReclaimableSpace) ||
        (trailingPrefixMissStreak >= PREFIX_ALERT_STREAK && !isD3aRollover);
      if (
        input.globalNetworkCongestionDetected === true &&
        (recentMedianLatencyMs ?? 0) >= 8_000 &&
        (latencyDegradationRatio ?? 0) >= 2.0
      ) {
        suppressedReason = 'global_network_congestion';
      } else if (hasIdleColdCondition && input.coldCacheAlertEnabled !== true) {
        suppressedReason = 'cold_cache_disabled';
      } else if (hasSubThresholdSignal) {
        suppressedReason = 'below_threshold';
      } else {
        suppressedReason = 'healthy';
      }
    }
  }

  const isSurfaceSuppressed =
    mutedOut || input.isRunning === true || input.isHeadlessSurface === true;

  const peekShownCount = suppression?.completionPeekShownCount ?? 0;
  const surfaces: SessionHygieneSurfaceFlags = {
    collapsedPill: false,
    runningCardStrip: false,
    completionPeek:
      !isSurfaceSuppressed && (candidateTier === 'P0' || candidateTier === 'P1_floor' || candidateTier === 'P1_cache') && peekShownCount < 1,
    settledCardCallout:
      !isSurfaceSuppressed &&
      (candidateTier === 'P0' ||
        candidateTier === 'P1_floor' ||
        candidateTier === 'P1_cache' ||
        candidateTier === 'P2' ||
        candidateTier === 'P3_idle'),
  };

  // --------------------------------------------------------------------------
  // Step 3: Build High-Information-Scent Copy, Evidence & Legacy Compat Fields
  // --------------------------------------------------------------------------
  const fillText = formatContextFillText({
    ...(rawLatestTokens === undefined ? {} : { latestContextTokens: rawLatestTokens }),
    ...(effectiveWindowTokens === undefined ? {} : { effectiveWindowTokens }),
    ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
  });
  const floorText = formatFloorText({
    ...(postCompactionFloorTokens === undefined ? {} : { postCompactionFloorTokens }),
    ...(postCompactionFloorRatio === undefined ? {} : { postCompactionFloorRatio }),
  });

  const evidenceLines = buildEvidenceLines({
    candidateTier,
    fillText,
    ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
    compactionCount,
    ...(postCompactionFloorTokens === undefined ? {} : { postCompactionFloorTokens }),
    ...(postCompactionFloorRatio === undefined ? {} : { postCompactionFloorRatio }),
    ...(compactionRetentionRatio === undefined ? {} : { compactionRetentionRatio }),
    ...(reclaimableTokens === undefined ? {} : { reclaimableTokens }),
    ...(calcWindow === undefined ? {} : { calcWindow }),
    hasReclaimableSpace,
    imageCount,
    ...(prefixRetentionRatio === undefined ? {} : { prefixRetentionRatio }),
    ...(recentCacheHitRatio === undefined ? {} : { recentCacheHitRatio }),
    trailingPrefixMissStreak,
    hasMemoryDriftAlert,
    ...(effectiveCompactFillRatio !== COMPACT_FILL_RATIO ? { effectiveCompactFillRatio } : {}),
    ...(isBudgetFloorSaturated ? { isBudgetFloorSaturated } : {}),
    ...(isAutoCompactFloorCircuitBroken ? { isAutoCompactFloorCircuitBroken } : {}),
  });

  const copy = buildCopyForDecision({
    candidateTier,
    ...(suppressedReason === undefined ? {} : { suppressedReason }),
    fillText,
    ...(floorText === undefined ? {} : { floorText }),
    ...(reclaimableTokens === undefined ? {} : { reclaimableTokens }),
    imageCount,
    ...(idleMinutes === undefined ? {} : { idleMinutes }),
    ...(turnsSinceCompaction === undefined ? {} : { turnsSinceCompaction }),
    compactionCount,
    ...(compactionRetentionRatio === undefined ? {} : { compactionRetentionRatio }),
    ...(postCompactionFloorRatio === undefined ? {} : { postCompactionFloorRatio }),
    ...(prefixRetentionRatio === undefined ? {} : { prefixRetentionRatio }),
    trailingPrefixMissStreak,
    ...(rawLatestTokens === undefined ? {} : { latestContextTokens: rawLatestTokens }),
    ...(effectiveWindowTokens === undefined ? {} : { effectiveWindowTokens }),
    evidenceLines,
  });

  const evidenceMetrics: Record<string, number> = {
    compactionCount,
    turnCount,
    hasMemoryDriftAlert: hasMemoryDriftAlert ? 1 : 0,
  };
  if (rawLatestTokens !== undefined) evidenceMetrics.latestContextTokens = rawLatestTokens;
  if (effectiveWindowTokens !== undefined) {
    evidenceMetrics.effectiveWindowTokens = effectiveWindowTokens;
  }
  if (contextFillRatio !== undefined) evidenceMetrics.contextFillRatio = contextFillRatio;
  if (postCompactionFloorTokens !== undefined) {
    evidenceMetrics.postCompactionFloorTokens = postCompactionFloorTokens;
  }
  if (postCompactionFloorRatio !== undefined) {
    evidenceMetrics.postCompactionFloorRatio = postCompactionFloorRatio;
  }
  if (compactionRetentionRatio !== undefined) {
    evidenceMetrics.compactionRetentionRatio = compactionRetentionRatio;
  }
  if (reclaimableTokens !== undefined) evidenceMetrics.reclaimableTokens = reclaimableTokens;
  if (imageCount > 0) evidenceMetrics.activeWindowImageCount = imageCount;
  if (prefixRetentionRatio !== undefined) {
    evidenceMetrics.prefixRetentionRatio = prefixRetentionRatio;
  }
  if (recentCacheHitRatio !== undefined) {
    evidenceMetrics.recentCacheHitRatio = recentCacheHitRatio;
  }
  if (trailingPrefixMissStreak > 0) {
    evidenceMetrics.trailingPrefixMissStreak = trailingPrefixMissStreak;
  }
  if (recentMedianLatencyMs !== undefined) {
    evidenceMetrics.recentMedianLatencyMs = recentMedianLatencyMs;
  }
  if (latencyDegradationRatio !== undefined) {
    evidenceMetrics.latencyDegradationRatio = latencyDegradationRatio;
  }
  if (turnsSinceCompaction !== undefined) {
    evidenceMetrics.turnsSinceCompaction = turnsSinceCompaction;
  }

  const evidenceThresholds: Record<string, number> = {
    watchFillRatio: effectiveWatchFillRatio,
    compactFillRatio: effectiveCompactFillRatio,
    compactImageCount: COMPACT_IMAGE_COUNT,
    compactImageFillRatio: COMPACT_IMAGE_MIN_FILL_RATIO,
    rolloverFloorRatio: FLOOR_ROLLOVER_RATIO,
    rolloverFillRatio: FLOOR_ROLLOVER_MIN_FILL_RATIO,
    rolloverRetentionFloorRatio: FLOOR_RETENTION_MIN_FLOOR_RATIO,
    rolloverRetentionRatio: FLOOR_RETENTION_MIN_RATIO,
    prefixRetentionThreshold: PREFIX_MISS_RETENTION_THRESHOLD,
    prefixMissStreakThreshold: PREFIX_ALERT_STREAK,
    urgentDriftFillRatio: DRIFT_MIN_FILL_RATIO,
    urgentDriftTokens: driftMinContextTokens,
  };

  const decision: SessionHygieneDecision = {
    decisionVersion: 1,
    recommendedAction,
    severity,
    ...(guidanceTier === undefined ? {} : { guidanceTier }),
    ...(primaryReasonCode === undefined ? {} : { primaryReasonCode }),
    ...(suppressedReason === undefined ? {} : { suppressedReason }),
    ...(reclaimableTokens === undefined ? {} : { reclaimableTokens }),
    ...(effectiveWindowTokens === undefined ? {} : { effectiveWindowTokens }),
    ...(compactionRetentionRatio === undefined ? {} : { compactionRetentionRatio }),
    surfaces,
    copy,
    evidence: {
      metrics: evidenceMetrics,
      thresholds: evidenceThresholds,
    },
  };

  // Legacy-compatible `reasons` and `level` strictly derived from `decision`
  const reasons: SessionHygieneReason[] = [];
  if (!mutedOut) {
    if (candidateTier === 'P0') {
      reasons.push({
        code: 'memory_drift_compounded',
        severity: 'alert',
        label: copy.badgeTitle,
        detail: copy.explanation,
      });
    } else if (candidateTier === 'P1_floor') {
      reasons.push({
        code: 'compaction_floor_high',
        severity: 'alert',
        label: copy.badgeTitle,
        detail: copy.explanation,
      });
    } else if (candidateTier === 'P1_cache') {
      reasons.push({
        code: 'cache_thrashing',
        severity: 'alert',
        label: copy.badgeTitle,
        detail: copy.explanation,
      });
    } else if (candidateTier === 'P2') {
      if ((contextFillRatio ?? 0) >= effectiveCompactFillRatio) {
        reasons.push({
          code: 'context_fill_high',
          severity: 'watch',
          label: copy.badgeTitle,
          detail: copy.explanation,
        });
      }
      if (imageCount >= COMPACT_IMAGE_COUNT && (contextFillRatio ?? 0) >= COMPACT_IMAGE_MIN_FILL_RATIO) {
        reasons.push({
          code: 'multimodal_bloat',
          severity: 'watch',
          label: `活跃携带 ${imageCount} 张图`,
          detail: copy.explanation,
        });
      }
    } else if (candidateTier === 'P3_idle') {
      reasons.push({
        code: 'idle_cache_cold',
        severity: 'watch',
        label: copy.badgeTitle,
        detail: copy.explanation,
      });
      if (isP3WatchFill) {
        reasons.push({
          code: 'context_fill_high',
          severity: 'watch',
          label: '上下文水位偏高',
          detail: copy.explanation,
        });
      }
    } else if (candidateTier === 'P3_watch') {
      if (isP3WatchFloor) {
        reasons.push({
          code: 'compaction_floor_high',
          severity: 'watch',
          label: '压缩后底噪偏高',
          detail: copy.explanation,
        });
      }
      if (isP3WatchFill) {
        reasons.push({
          code: 'context_fill_high',
          severity: 'watch',
          label: '上下文水位偏高',
          detail: copy.explanation,
        });
      }
      if (isP3WatchImages) {
        reasons.push({
          code: 'multimodal_bloat',
          severity: 'watch',
          label: `活跃携带 ${imageCount} 张图`,
          detail: copy.explanation,
        });
      }
    }
  }

  let level: SessionHygieneLevel = 'healthy';
  if (!mutedOut && (candidateTier === 'P0' || candidateTier === 'P1_floor' || candidateTier === 'P1_cache')) {
    level = 'rollover_recommended';
  } else if (!mutedOut && (candidateTier === 'P2' || candidateTier === 'P3_idle' || candidateTier === 'P3_watch')) {
    level = 'watch';
  }

  const headline =
    level === 'rollover_recommended'
      ? '建议切换新会话'
      : level === 'watch'
        ? copy.cardTitle
        : '会话状态轻快';

  const summary =
    level === 'healthy'
      ? (hasTokenOrWindowData && contextFillRatio !== undefined
          ? `上下文 ${fillText}`
          : turnCount > 0
            ? `${turnCount} 轮`
            : '上下文与磁盘体量正常')
      : copy.compactTitle;

  const inspectPath = nonEmptyText(footprint?.inspectPath);
  const trashablePaths =
    footprint !== undefined && footprint.trashablePaths.length > 0
      ? [...footprint.trashablePaths]
      : undefined;

  const outputWindowTokens = effectiveWindowTokens;

  return {
    sessionId: input.sessionId,
    level,
    headline,
    summary,
    reasons,
    compactionCount,
    ...(rawLatestTokens === undefined ? {} : { latestContextTokens: rawLatestTokens }),
    ...(outputWindowTokens === undefined ? {} : { contextWindowTokens: outputWindowTokens }),
    ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
    ...(postCompactionFloorRatio === undefined ? {} : { postCompactionFloorRatio }),
    ...(postCompactionFloorTokens === undefined ? {} : { postCompactionFloorTokens }),
    ...(lastPreCompactionTokens === undefined ? {} : { lastPreCompactionTokens }),
    ...(compactionRetentionRatio === undefined ? {} : { compactionRetentionRatio }),
    ...(prefixRetentionRatio === undefined ? {} : { prefixRetentionRatio }),
    ...(recentCacheHitRatio === undefined ? {} : { recentCacheHitRatio }),
    ...(recentUncachedTokens === undefined ? {} : { recentUncachedTokens }),
    ...(activeWindowImageCount === undefined ? {} : { activeWindowImageCount }),
    sessionAgeHours,
    turnCount,
    ...(telemetry?.latencyDegradationRatio === undefined
      ? {}
      : { latencyDegradationRatio: telemetry.latencyDegradationRatio }),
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
    ...(isOptInIdleCold && !mutedOut && idleMinutes !== undefined ? { idleMinutes } : {}),
    decision,
    ...(cacheWarmth === undefined ? {} : { cacheWarmth }),
  };
}
