import type {
  CacheKeepaliveAuditRecord,
  CacheKeepaliveAuditSnapshot,
  CacheKeepaliveCapability,
  CacheKeepaliveConfig,
  CacheKeepaliveGuardReason,
  CacheKeepaliveStatus,
  CacheWarmthProjection,
  CacheWarmthState,
  FactEvent,
  HostPresenceState,
} from './types.js';

/**
 * Pure Layer 2 Cross-Agent KV-Cache Warmth & Keepalive engine.
 *
 * Strictly pure: ZERO Node I/O, ZERO clocks (`Date.now()`), ZERO adapters, ZERO LLMs.
 */

export const DEFAULT_CACHE_KEEPALIVE_CONFIG: CacheKeepaliveConfig = {
  enabled: true,
  minContextTokens: 100_000,
  maxPingsPerIdleWindow: 3,
  preExpiryLeadSec: 30,
  maxProfitableReadRatio: 0.12,
  pauseOnBattery: true,
  allowLatencyPriorityModels: false,
};

export const CACHE_KEEPALIVE_AUDIT_DEFAULT_WINDOW_DAYS = 14;
export const CACHE_KEEPALIVE_AUDIT_DEFAULT_LIMIT = 100;
export const CACHE_KEEPALIVE_AUDIT_MAX_ERROR_CHARS = 240;

export const CACHE_KEEPALIVE_MIN_TTL_MS = 180_000;
export const CACHE_KEEPALIVE_MAX_TTL_MS = 30 * 60_000;
export const CACHE_KEEPALIVE_MIN_REMAINING_MS = 10_000;
export const CACHE_KEEPALIVE_EMPIRICAL_CAP_MS = 60 * 60_000;
export const CACHE_KEEPALIVE_EMPIRICAL_MIN_CTX = 20_000;
export const CACHE_KEEPALIVE_EMPIRICAL_WARM_RATIO = 0.70;
export const CACHE_KEEPALIVE_EMPIRICAL_UPGRADE_FACTOR = 1.15;
export const CACHE_KEEPALIVE_AGY_MAX_PINGS = 2;
export const CACHE_KEEPALIVE_LATENCY_PRIORITY_MIN_CTX = 200_000;
export const CACHE_KEEPALIVE_MIN_COOLING_WINDOW_MS = 75_000;

export interface ModelCacheProfile {
  readonly ttlMs: number;
  readonly ttlSource: 'model_profile' | 'default';
  readonly readRatio: number;
  readonly writeMult: number;
  readonly latencyPriorityEligible?: boolean;
  readonly profileKey: string;
}

export interface CalibratedCacheTtl {
  readonly ttlMs: number;
  readonly ttlSource: 'empirical' | 'model_profile' | 'default';
}

export interface CacheWarmthEvaluationInput {
  readonly nowMs: number;
  readonly agentType?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly facts?: readonly FactEvent[];
  readonly lastWarmTs?: number;
  readonly latestContextTokens?: number;
  readonly everSawCacheHit?: boolean;
  readonly isSubagent?: boolean;
  readonly isHeadless?: boolean;
  readonly isRunning?: boolean;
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

export interface CacheWarmthEvaluationResult {
  readonly projection: CacheWarmthProjection;
  readonly shouldFireKeepaliveNow: boolean;
}

/**
 * True when a fact was synthesized by Vigil's own KV-cache keepalive scheduler.
 * Domain projectors MUST ignore synthetic keepalive facts so turns, episodes,
 * checklists, anomaly loops, latency, and stop attribution stay unpolluted.
 */
export function isSyntheticKeepaliveFact(fact: FactEvent): boolean {
  return (
    (fact.kind === 'user_prompt' || fact.kind === 'assistant_note') &&
    fact.synthetic === 'cache_keepalive'
  );
}

/**
 * Map a host agent identifier to its supported keepalive mechanism.
 */
export function resolveAgentKeepaliveCapability(agentType?: string): CacheKeepaliveCapability {
  const normalized = agentType?.trim().toLowerCase();
  if (normalized === 'pi' || normalized === 'pi-agent' || normalized === 'pi_agent') {
    return 'native_silent';
  }
  if (normalized === 'antigravity' || normalized === 'agy') {
    return 'native_turn';
  }
  return 'alert_only';
}

/**
 * Empirically grounded prompt/KV-cache TTL & pricing profile by model family.
 * Ordering checks more specific variants before broader family prefixes.
 */
export function resolveModelCacheProfile(model?: string, provider?: string): ModelCacheProfile {
  const m = model?.trim().toLowerCase() ?? '';
  const p = provider?.trim().toLowerCase() ?? '';

  if (m.includes('deepseek-v4') || (m.length === 0 && p.includes('deepseek'))) {
    return {
      profileKey: 'deepseek-v4',
      ttlMs: 60 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.02,
      writeMult: 1.0,
    };
  }
  if (m.includes('glm-5.4')) {
    return {
      profileKey: 'glm-5.4',
      ttlMs: 45 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.25,
      writeMult: 1.0,
    };
  }
  if (m.includes('glm-5.3-flash')) {
    return {
      profileKey: 'glm-5.3-flash',
      ttlMs: 9 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.287,
      writeMult: 1.0,
      latencyPriorityEligible: true,
    };
  }
  if (m.includes('glm-5.3')) {
    return {
      profileKey: 'glm-5.3',
      ttlMs: 18 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.25,
      writeMult: 1.0,
    };
  }
  if (m.includes('glm-5.2')) {
    return {
      profileKey: 'glm-5.2',
      ttlMs: 9 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.25,
      writeMult: 1.0,
    };
  }
  if (m.includes('gemini-4-neon') || m.includes('gemini-4')) {
    return {
      profileKey: 'gemini-4',
      ttlMs: 25 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.10,
      writeMult: 1.0,
    };
  }
  if (m.includes('kimi-k3.1')) {
    return {
      profileKey: 'kimi-k3.1',
      ttlMs: 6 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.10,
      writeMult: 1.0,
    };
  }
  if (m.includes('kimi-k3')) {
    return {
      profileKey: 'kimi-k3',
      ttlMs: 5 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.10,
      writeMult: 1.0,
    };
  }
  if (
    m.includes('claude') ||
    m.includes('sonnet') ||
    m.includes('opus') ||
    m.includes('haiku')
  ) {
    return {
      profileKey: 'claude',
      ttlMs: 5 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.10,
      writeMult: 1.25,
    };
  }
  if (m.includes('gpt-5.6-terra')) {
    return {
      profileKey: 'gpt-5.6-terra',
      ttlMs: 90_000,
      ttlSource: 'model_profile',
      readRatio: 0.50,
      writeMult: 1.0,
    };
  }
  if (
    m.includes('gpt-5') ||
    m.startsWith('o3') ||
    m.includes('/o3') ||
    m.startsWith('o4') ||
    m.includes('/o4') ||
    m.includes('codex') ||
    (m.length === 0 && p.includes('codex'))
  ) {
    return {
      profileKey: 'gpt-5',
      ttlMs: 9 * 60_000,
      ttlSource: 'model_profile',
      readRatio: 0.50,
      writeMult: 1.0,
    };
  }

  return {
    profileKey: 'default',
    ttlMs: 5 * 60_000,
    ttlSource: 'default',
    readRatio: 0.10,
    writeMult: 1.0,
  };
}

function estimateContextTokens(fact: Extract<FactEvent, { kind: 'assistant_note' }>): number {
  const out =
    fact.outputTokens !== undefined && Number.isFinite(fact.outputTokens) && fact.outputTokens > 0
      ? fact.outputTokens
      : 0;
  const tot =
    fact.totalTokens !== undefined && Number.isFinite(fact.totalTokens) && fact.totalTokens > 0
      ? fact.totalTokens
      : 0;
  const uncached =
    fact.uncachedInputTokens !== undefined &&
    Number.isFinite(fact.uncachedInputTokens) &&
    fact.uncachedInputTokens > 0
      ? fact.uncachedInputTokens
      : 0;
  const cacheRead =
    fact.cacheReadTokens !== undefined &&
    Number.isFinite(fact.cacheReadTokens) &&
    fact.cacheReadTokens > 0
      ? fact.cacheReadTokens
      : 0;
  if (tot >= out && tot - out > 0) {
    return Math.round(tot - out);
  }
  if (uncached + cacheRead > 0) {
    return Math.round(uncached + cacheRead);
  }
  return tot > 0 ? Math.round(tot) : 0;
}

/**
 * Scan real adjacent LLM step gaps (`prevCtx >= 20K`, warm = `cacheRead / prevCtx >= 0.70`)
 * to empirically upgrade TTL when observed warm gaps exceed `profile.ttlMs * 1.15` (capped at 60m).
 */
export function calibrateEmpiricalTtlMs(
  facts: readonly FactEvent[],
  profile: ModelCacheProfile,
): CalibratedCacheTtl {
  let prevTs: number | undefined;
  let prevCtx: number | undefined;
  let prevModel: string | undefined;
  let maxWarmGapMs = 0;

  for (const fact of facts) {
    if (isSyntheticKeepaliveFact(fact)) {
      continue;
    }
    if (fact.kind === 'session_meta' || fact.kind === 'compaction') {
      prevTs = undefined;
      prevCtx = undefined;
      continue;
    }
    if (fact.kind !== 'assistant_note') {
      continue;
    }
    if (fact.stopReason === 'error' || (fact.errorMessage !== undefined && fact.errorMessage.trim().length > 0)) {
      prevTs = undefined;
      prevCtx = undefined;
      continue;
    }

    const model = fact.model?.trim().toLowerCase();
    if (model !== undefined && model.length > 0 && prevModel !== undefined && model !== prevModel) {
      prevTs = undefined;
      prevCtx = undefined;
    }
    if (model !== undefined && model.length > 0) {
      prevModel = model;
    }

    if (
      prevTs !== undefined &&
      prevCtx !== undefined &&
      prevCtx >= CACHE_KEEPALIVE_EMPIRICAL_MIN_CTX &&
      Number.isFinite(fact.ts) &&
      fact.cacheReadTokens !== undefined &&
      Number.isFinite(fact.cacheReadTokens)
    ) {
      const gapMs = fact.ts - prevTs;
      const warmRatio = fact.cacheReadTokens / prevCtx;
      if (gapMs > 0 && warmRatio >= CACHE_KEEPALIVE_EMPIRICAL_WARM_RATIO) {
        const clampedGap = Math.min(CACHE_KEEPALIVE_EMPIRICAL_CAP_MS, gapMs);
        if (clampedGap > maxWarmGapMs) {
          maxWarmGapMs = clampedGap;
        }
      }
    }

    const ctx = estimateContextTokens(fact);
    if (ctx > 0 && Number.isFinite(fact.ts)) {
      prevCtx = ctx;
      prevTs = fact.ts;
    } else if (Number.isFinite(fact.ts)) {
      prevTs = undefined;
      prevCtx = undefined;
    }
  }

  if (maxWarmGapMs > profile.ttlMs * CACHE_KEEPALIVE_EMPIRICAL_UPGRADE_FACTOR) {
    return {
      ttlMs: Math.min(CACHE_KEEPALIVE_EMPIRICAL_CAP_MS, Math.round(maxWarmGapMs)),
      ttlSource: 'empirical',
    };
  }
  return {
    ttlMs: profile.ttlMs,
    ttlSource: profile.ttlSource,
  };
}

function mergeConfig(overrides?: Partial<CacheKeepaliveConfig>): CacheKeepaliveConfig {
  return {
    enabled: overrides?.enabled ?? DEFAULT_CACHE_KEEPALIVE_CONFIG.enabled,
    minContextTokens: overrides?.minContextTokens ?? DEFAULT_CACHE_KEEPALIVE_CONFIG.minContextTokens,
    maxPingsPerIdleWindow:
      overrides?.maxPingsPerIdleWindow ?? DEFAULT_CACHE_KEEPALIVE_CONFIG.maxPingsPerIdleWindow,
    preExpiryLeadSec: overrides?.preExpiryLeadSec ?? DEFAULT_CACHE_KEEPALIVE_CONFIG.preExpiryLeadSec,
    maxProfitableReadRatio:
      overrides?.maxProfitableReadRatio ?? DEFAULT_CACHE_KEEPALIVE_CONFIG.maxProfitableReadRatio,
    pauseOnBattery: overrides?.pauseOnBattery ?? DEFAULT_CACHE_KEEPALIVE_CONFIG.pauseOnBattery,
    allowLatencyPriorityModels:
      overrides?.allowLatencyPriorityModels ??
      DEFAULT_CACHE_KEEPALIVE_CONFIG.allowLatencyPriorityModels,
  };
}

/**
 * Evaluate KV-cache warmth state and keepalive eligibility for a single session.
 * Pure & deterministic: requires explicit `nowMs`.
 */
export function evaluateCacheWarmth(
  input: CacheWarmthEvaluationInput,
): CacheWarmthEvaluationResult {
  const config = mergeConfig(input.config);
  const profile = resolveModelCacheProfile(input.model, input.provider);
  const calibrated =
    input.facts !== undefined
      ? calibrateEmpiricalTtlMs(input.facts, profile)
      : { ttlMs: profile.ttlMs, ttlSource: profile.ttlSource };
  const { ttlMs, ttlSource } = calibrated;

  const rawCapability = resolveAgentKeepaliveCapability(input.agentType);
  const capability: CacheKeepaliveCapability =
    rawCapability === 'native_turn' && input.sidecarAvailable === false
      ? 'alert_only'
      : rawCapability;

  const rawMaxPings = Math.max(0, Math.floor(config.maxPingsPerIdleWindow));
  const keepaliveMaxPings =
    rawCapability === 'native_turn'
      ? Math.min(rawMaxPings, CACHE_KEEPALIVE_AGY_MAX_PINGS)
      : rawMaxPings;
  const keepalivePingCount = Math.max(0, Math.floor(input.keepalivePingCount ?? 0));
  const keepaliveTokensSpent =
    input.keepaliveTokensSpent !== undefined &&
    Number.isFinite(input.keepaliveTokensSpent) &&
    input.keepaliveTokensSpent > 0
      ? Math.round(input.keepaliveTokensSpent)
      : undefined;

  const cacheSupported = input.everSawCacheHit === true;
  const latestContextTokens =
    input.latestContextTokens !== undefined &&
    Number.isFinite(input.latestContextTokens) &&
    input.latestContextTokens > 0
      ? Math.round(input.latestContextTokens)
      : 0;

  const lastWarmTs =
    input.lastWarmTs !== undefined && Number.isFinite(input.lastWarmTs) && input.lastWarmTs > 0
      ? input.lastWarmTs
      : undefined;
  const expiresAt = lastWarmTs !== undefined ? lastWarmTs + ttlMs : undefined;
  const remainingMs =
    expiresAt !== undefined && Number.isFinite(input.nowMs)
      ? Math.max(0, Math.round(expiresAt - input.nowMs))
      : undefined;

  const leadMs = Math.max(0, config.preExpiryLeadSec * 1000);
  const coolingWindowMs = Math.max(CACHE_KEEPALIVE_MIN_COOLING_WINDOW_MS, leadMs + 30_000);

  const isShortTtl = ttlMs < CACHE_KEEPALIVE_MIN_TTL_MS;
  const isLongTtl = ttlMs > CACHE_KEEPALIVE_MAX_TTL_MS;
  const isSubagent = input.isSubagent === true;
  const isHeadless = input.isHeadless === true;
  const isLargeEnough = latestContextTokens >= config.minContextTokens;

  let state: CacheWarmthState;
  if (!cacheSupported || isShortTtl || isLongTtl || isSubagent || isHeadless || !isLargeEnough) {
    state = 'exempt';
  } else if (remainingMs === undefined || remainingMs <= 0) {
    state = 'cold';
  } else if (remainingMs <= coolingWindowMs) {
    state = 'cooling';
  } else {
    state = 'hot';
  }

  const latencyPriorityAllowed =
    config.allowLatencyPriorityModels === true &&
    profile.latencyPriorityEligible === true &&
    latestContextTokens >= CACHE_KEEPALIVE_LATENCY_PRIORITY_MIN_CTX;
  const isCostProfitable =
    profile.readRatio <= config.maxProfitableReadRatio || latencyPriorityAllowed;

  const withinConcurrencyCap =
    input.withinConcurrencyCap !== undefined
      ? input.withinConcurrencyCap
      : input.activeKeepaliveCount !== undefined && input.maxConcurrentKeepalives !== undefined
        ? input.activeKeepaliveCount < input.maxConcurrentKeepalives
        : true;

  let guardReason: CacheKeepaliveGuardReason | undefined;
  let keepaliveStatus: CacheKeepaliveStatus;

  if (!config.enabled) {
    guardReason = 'disabled';
    keepaliveStatus = 'off';
  } else if (capability === 'alert_only') {
    guardReason =
      rawCapability === 'native_turn' && input.sidecarAvailable === false
        ? 'sidecar_unavailable'
        : 'unsupported_agent';
    keepaliveStatus = 'alert_only';
  } else if (input.isSessionPaused === true) {
    guardReason = 'session_paused';
    keepaliveStatus = 'paused_guard';
  } else if (isSubagent) {
    guardReason = 'subagent_exempt';
    keepaliveStatus = 'paused_guard';
  } else if (isHeadless) {
    guardReason = 'headless_exempt';
    keepaliveStatus = 'paused_guard';
  } else if (!cacheSupported) {
    guardReason = 'no_cache_support';
    keepaliveStatus = 'paused_guard';
  } else if (isShortTtl) {
    guardReason = 'short_ttl_exempt';
    keepaliveStatus = 'paused_guard';
  } else if (isLongTtl) {
    guardReason = 'long_ttl_exempt';
    keepaliveStatus = 'paused_guard';
  } else if (!isLargeEnough) {
    guardReason = 'small_context';
    keepaliveStatus = 'paused_guard';
  } else if (!isCostProfitable) {
    guardReason = 'cost_unprofitable';
    keepaliveStatus = 'paused_guard';
  } else if (input.keepaliveCircuitBroken === true || keepalivePingCount >= keepaliveMaxPings) {
    guardReason = 'max_pings_reached';
    keepaliveStatus = 'exhausted';
  } else if (input.hostPresence?.isSleeping === true) {
    guardReason = 'host_sleeping';
    keepaliveStatus = 'paused_guard';
  } else if (input.hostPresence?.isScreenLocked === true) {
    guardReason = 'host_screen_locked';
    keepaliveStatus = 'paused_guard';
  } else if (input.hostPresence?.isLowPowerMode === true) {
    guardReason = 'host_low_power';
    keepaliveStatus = 'paused_guard';
  } else if (config.pauseOnBattery && input.hostPresence?.isOnBattery === true) {
    guardReason = 'host_on_battery';
    keepaliveStatus = 'paused_guard';
  } else if (input.isRunning === true) {
    guardReason = 'session_running';
    keepaliveStatus = 'paused_guard';
  } else if (input.hasPendingInteraction === true) {
    guardReason = 'pending_interaction';
    keepaliveStatus = 'paused_guard';
  } else if (remainingMs === undefined || remainingMs <= CACHE_KEEPALIVE_MIN_REMAINING_MS) {
    guardReason = 'already_cold';
    keepaliveStatus = 'paused_guard';
  } else if (!withinConcurrencyCap) {
    guardReason = 'concurrency_cap';
    keepaliveStatus = 'paused_guard';
  } else {
    guardReason = undefined;
    keepaliveStatus = input.isPinging === true ? 'pinging' : 'armed';
  }

  const nextPingAt =
    guardReason === undefined && expiresAt !== undefined
      ? expiresAt - leadMs
      : undefined;

  const shouldFireKeepaliveNow =
    keepaliveStatus === 'armed' &&
    remainingMs !== undefined &&
    remainingMs > CACHE_KEEPALIVE_MIN_REMAINING_MS &&
    remainingMs <= leadMs;

  const projection: CacheWarmthProjection = {
    state,
    cacheSupported,
    ttlMs,
    ttlSource,
    ...(lastWarmTs === undefined ? {} : { lastWarmTs }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(remainingMs === undefined ? {} : { remainingMs }),
    estimatedReadRatio: profile.readRatio,
    capability,
    keepaliveStatus,
    keepalivePingCount,
    keepaliveMaxPings,
    ...(keepaliveTokensSpent === undefined ? {} : { keepaliveTokensSpent }),
    ...(nextPingAt === undefined ? {} : { nextPingAt }),
    ...(guardReason === undefined ? {} : { guardReason }),
  };

  return { projection, shouldFireKeepaliveNow };
}

export function clipCacheKeepaliveErrorMessage(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  return cleaned.length > CACHE_KEEPALIVE_AUDIT_MAX_ERROR_CHARS
    ? cleaned.slice(0, CACHE_KEEPALIVE_AUDIT_MAX_ERROR_CHARS)
    : cleaned;
}

/**
 * Pure aggregation for the persistent KV-cache keepalive audit ledger.
 * Filters records to `[nowMs - windowDays * 86_400_000, +Inf]`, sorts descending by `ts`,
 * summarizes outcome & savings counts, and slices returned `records` to `limit` (default 100).
 */
export function buildCacheKeepaliveAuditSnapshot(
  records: readonly CacheKeepaliveAuditRecord[],
  options: {
    readonly windowDays?: number;
    readonly limit?: number;
    readonly nowMs: number;
  },
): CacheKeepaliveAuditSnapshot {
  const windowDays =
    options.windowDays !== undefined &&
    Number.isFinite(options.windowDays) &&
    options.windowDays > 0
      ? Math.max(1, Math.floor(options.windowDays))
      : CACHE_KEEPALIVE_AUDIT_DEFAULT_WINDOW_DAYS;
  const limit =
    options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.max(1, Math.floor(options.limit))
      : CACHE_KEEPALIVE_AUDIT_DEFAULT_LIMIT;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : 0;
  const cutoffMs = nowMs - windowDays * 86_400_000;

  const filtered = records
    .filter((entry) => Number.isFinite(entry.ts) && entry.ts >= cutoffMs)
    .map((entry): CacheKeepaliveAuditRecord => {
      const clippedError = clipCacheKeepaliveErrorMessage(entry.errorMessage);
      if (clippedError === entry.errorMessage) {
        return entry;
      }
      if (clippedError === undefined) {
        const { errorMessage: _unused, ...rest } = entry;
        return rest;
      }
      return { ...entry, errorMessage: clippedError };
    })
    .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.id.localeCompare(b.id)));

  let verifiedHitCount = 0;
  let dispatchedCount = 0;
  let missColdCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let totalCacheReadTokens = 0;
  let estimatedSavedTokens = 0;
  let lastWarmedAt: number | undefined;
  const skipReasonCounts: Record<string, number> = {};

  for (const entry of filtered) {
    switch (entry.outcome) {
      case 'hit':
        verifiedHitCount += 1;
        if (lastWarmedAt === undefined || entry.ts > lastWarmedAt) {
          lastWarmedAt = entry.ts;
        }
        break;
      case 'dispatched':
        dispatchedCount += 1;
        if (lastWarmedAt === undefined || entry.ts > lastWarmedAt) {
          lastWarmedAt = entry.ts;
        }
        break;
      case 'miss_cold':
        missColdCount += 1;
        break;
      case 'skipped':
        skippedCount += 1;
        if (entry.guardReason !== undefined) {
          skipReasonCounts[entry.guardReason] = (skipReasonCounts[entry.guardReason] ?? 0) + 1;
        }
        break;
      case 'failed':
        failedCount += 1;
        break;
    }

    if (
      entry.cacheReadTokens !== undefined &&
      Number.isFinite(entry.cacheReadTokens) &&
      entry.cacheReadTokens > 0
    ) {
      totalCacheReadTokens += Math.round(entry.cacheReadTokens);
    }
    if (
      entry.estimatedSavedTokens !== undefined &&
      Number.isFinite(entry.estimatedSavedTokens) &&
      entry.estimatedSavedTokens > 0
    ) {
      estimatedSavedTokens += Math.round(entry.estimatedSavedTokens);
    }
  }

  return {
    windowDays,
    generatedAt: nowMs,
    summary: {
      windowDays,
      totalRecords: filtered.length,
      warmedCount: verifiedHitCount + dispatchedCount,
      verifiedHitCount,
      missColdCount,
      skippedCount,
      failedCount,
      totalCacheReadTokens,
      estimatedSavedTokens,
      ...(lastWarmedAt === undefined ? {} : { lastWarmedAt }),
      skipReasonCounts,
    },
    records: filtered.slice(0, limit),
  };
}
