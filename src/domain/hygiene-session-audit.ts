import { isSyntheticKeepaliveFact } from './cache-warmth.js';
import type {
  AssistantNoteFact,
  FactEvent,
  HygieneGuidanceTier,
  HygieneSessionOutcome,
  ImmuneCounterfactualResult,
  ImmuneMetricScalar,
  ImmuneTraceRecord,
  SessionHygieneAuditEvent,
  SessionHygieneAuditRow,
  SessionHygieneAuditSnapshot,
} from './types.js';

// ============================================================================
// Pure Layer 2 Session-Level Hygiene Watermark & Rollover Audit Aggregator
//
// Zero Node I/O, zero clocks, zero randomness, 100% deterministic.
// ============================================================================

const ROLLOVER_IDLE_CONFIRM_MS = 10 * 60_000;
const MIN_STEP_LATENCY_MS = 200;
const MAX_STEP_LATENCY_MS = 120_000;
const DEFAULT_BASELINE_LATENCY_MS = 8_000;
const DEGRADATION_MIN_LATENCY_MS = 8_000;
const DEGRADATION_LATENCY_RATIO = 1.25;

function getFiniteMetricNumber(
  metrics: Readonly<Record<string, ImmuneMetricScalar>> | undefined,
  key: string,
): number | undefined {
  const value = metrics?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractReasonCodes(
  metrics: Readonly<Record<string, ImmuneMetricScalar>> | undefined,
): readonly string[] {
  const raw: unknown = metrics?.reasonCodes;
  if (typeof raw === 'string') {
    return raw
      .split(/[,;\s]+/u)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((entry): entry is string => typeof entry === 'string')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return [];
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  const low = sorted[mid - 1];
  const high = sorted[mid];
  return low !== undefined && high !== undefined ? (low + high) / 2 : undefined;
}

/**
 * Classifies a `hygiene` immune trace into one of three guidance tiers:
 * 1. Trusts the authoritative `trace.evidence.guidanceTier` recorded by SSOT when present.
 * 2. For legacy historical traces lacking `guidanceTier`, derives tier purely from
 *    objective structural failure signals (never using `compactionCount < 2`).
 */
export function classifyHygieneTraceTier(trace: ImmuneTraceRecord): HygieneGuidanceTier {
  const explicitTier = trace.evidence.guidanceTier;
  if (
    explicitTier === 'compact_recoverable' ||
    explicitTier === 'rollover_recommended' ||
    explicitTier === 'urgent_rollover'
  ) {
    return explicitTier;
  }

  const metrics = trace.evidence.metrics;
  const reasonCodes = extractReasonCodes(metrics);
  const postCompactionFloorRatio = getFiniteMetricNumber(metrics, 'postCompactionFloorRatio');

  if (
    trace.ruleId === 'memory_drift_compounded' ||
    reasonCodes.includes('memory_drift_compounded')
  ) {
    return 'urgent_rollover';
  }

  const hasIrrecoverableSignal =
    trace.ruleId === 'compaction_floor_high' ||
    trace.ruleId === 'cache_thrashing' ||
    reasonCodes.includes('compaction_floor_high') ||
    reasonCodes.includes('cache_thrashing') ||
    (postCompactionFloorRatio !== undefined && postCompactionFloorRatio >= 0.50);

  if (hasIrrecoverableSignal) {
    return 'rollover_recommended';
  }

  const isRecoverableTrigger =
    trace.ruleId === 'multimodal_bloat' ||
    trace.ruleId === 'context_fill_high' ||
    trace.ruleId === 'latency_degraded' ||
    trace.ruleId === 'multi_watch_compounded';

  if (isRecoverableTrigger) {
    return 'compact_recoverable';
  }

  return 'rollover_recommended';
}

/**
 * Evaluates the counterfactual outcome of a hygiene alert using facts recorded
 * after `trace.timestamp` at evaluation time `nowMs`.
 */
export function evaluateHygieneCounterfactual(
  trace: ImmuneTraceRecord,
  subsequentFacts: readonly FactEvent[],
  nowMs: number,
): ImmuneCounterfactualResult {
  const afterFacts = subsequentFacts
    .filter((fact) => fact.ts > trace.timestamp)
    .sort((a, b) => a.ts - b.ts);

  if (afterFacts.some((fact) => fact.kind === 'compaction')) {
    return {
      status: 'confirmed_waste',
      outcomeCode: 'adopted_compacted',
      evaluatedAt: nowMs,
      note: '用户采纳并执行了压缩（adopted_compacted）',
    };
  }

  const hasUserOrWorkAfter = afterFacts.some(
    (fact) =>
      !isSyntheticKeepaliveFact(fact) &&
      (fact.kind === 'user_prompt' ||
        fact.kind === 'action_started' ||
        fact.kind === 'assistant_note'),
  );

  if (!hasUserOrWorkAfter && nowMs - trace.timestamp >= ROLLOVER_IDLE_CONFIRM_MS) {
    return {
      status: 'inconclusive',
      evaluatedAt: nowMs,
      note: '提醒后会话静默结束，未检测到显式压缩或切窗采纳证据（idle_ended）',
    };
  }

  const postNotes: Array<{ readonly index: number; readonly fact: AssistantNoteFact }> = [];
  for (let i = 0; i < afterFacts.length; i += 1) {
    const fact = afterFacts[i];
    if (fact?.kind === 'assistant_note' && !isSyntheticKeepaliveFact(fact)) {
      postNotes.push({ index: i, fact });
    }
  }

  if (postNotes.length >= 2) {
    const durations: number[] = [];
    for (const entry of postNotes) {
      if (entry.fact.stopReason === 'error') {
        continue;
      }
      const explicit = entry.fact.responseDurationMs;
      if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
        durations.push(explicit);
        continue;
      }

      if (entry.fact.timestampAnchor === 'start') {
        // Start-anchored notes (e.g. Antigravity): NEVER measure backwards to the previous
        // tool's completion timestamp. Only measure forward to this step's own tool handoff.
        if (entry.fact.stopReason !== 'tool_use') {
          continue;
        }
        for (let j = entry.index + 1; j < afterFacts.length; j += 1) {
          const next = afterFacts[j];
          if (next === undefined || isSyntheticKeepaliveFact(next)) {
            continue;
          }
          if (
            next.kind === 'user_prompt' ||
            next.kind === 'compaction' ||
            next.kind === 'assistant_note' ||
            (next.kind === 'lifecycle' &&
              (next.state === 'waiting_user' || next.state === 'compacting'))
          ) {
            break;
          }
          if (
            (next.kind === 'lifecycle' && next.state === 'executing_tool') ||
            next.kind === 'action_finished'
          ) {
            const delta = next.ts - entry.fact.ts;
            if (delta >= MIN_STEP_LATENCY_MS && delta <= MAX_STEP_LATENCY_MS) {
              durations.push(delta);
            }
            break;
          }
        }
        continue;
      }

      for (let j = entry.index - 1; j >= 0; j -= 1) {
        const prev = afterFacts[j];
        if (prev === undefined || isSyntheticKeepaliveFact(prev)) {
          continue;
        }
        if (
          prev.kind === 'compaction' ||
          (prev.kind === 'lifecycle' &&
            (prev.state === 'waiting_user' || prev.state === 'compacting'))
        ) {
          break;
        }
        if (prev.kind === 'user_prompt' || prev.kind === 'action_finished') {
          const delta = entry.fact.ts - prev.ts;
          if (delta >= MIN_STEP_LATENCY_MS && delta <= MAX_STEP_LATENCY_MS) {
            durations.push(delta);
          }
          break;
        }
      }
    }

    const postMedianMs = median(durations);

    let errorCount = 0;
    for (const fact of afterFacts) {
      if (isSyntheticKeepaliveFact(fact)) {
        continue;
      }
      if (fact.kind === 'action_finished' && fact.isError === true) {
        errorCount += 1;
      } else if (
        fact.kind === 'assistant_note' &&
        typeof fact.errorMessage === 'string' &&
        fact.errorMessage.trim().length > 0
      ) {
        errorCount += 1;
      }
    }

    const rawBaseline = getFiniteMetricNumber(trace.evidence.metrics, 'recentMedianLatencyMs');
    const baselineMs =
      rawBaseline !== undefined && rawBaseline > 0 ? rawBaseline : DEFAULT_BASELINE_LATENCY_MS;

    const latencyDegraded =
      postMedianMs !== undefined &&
      postMedianMs >= DEGRADATION_MIN_LATENCY_MS &&
      postMedianMs >= baselineMs * DEGRADATION_LATENCY_RATIO;

    if (latencyDegraded || errorCount >= 2) {
      let extraWastedMs = 0;
      for (const duration of durations) {
        if (duration > baselineMs) {
          extraWastedMs += Math.round(duration - baselineMs);
        }
      }
      if (extraWastedMs === 0 && postMedianMs !== undefined && postMedianMs > baselineMs) {
        extraWastedMs = Math.max(0, Math.round(postMedianMs - baselineMs)) * postNotes.length;
      }

      return {
        status: 'confirmed_waste',
        outcomeCode: 'ignored_degraded',
        evaluatedAt: nowMs,
        ...(extraWastedMs > 0 ? { extraWastedMs } : {}),
        note: '忽略后继续运行，响应进一步变慢或报错（ignored_degraded）',
      };
    }

    return {
      status: 'self_recovered',
      outcomeCode: 'ignored_recovered',
      evaluatedAt: nowMs,
      note: '忽略后继续运行，响应保持平稳（ignored_recovered）',
    };
  }

  return {
    status: 'pending',
    outcomeCode: 'pending',
    evaluatedAt: nowMs,
    note: '观察后续会话走向中',
  };
}

function outcomeSummaryForCode(outcome: HygieneSessionOutcome): string {
  switch (outcome) {
    case 'adopted_compacted':
      return '已采纳压缩';
    case 'adopted_rolled_over':
      return '已切新窗';
    case 'ignored_degraded':
      return '忽略后变慢或报错';
    case 'ignored_recovered':
      return '忽略后保持平稳';
    case 'false_positive':
      return '已标为误报';
    case 'pending':
      return '观察中';
  }
}

function resolveSessionOutcome(events: readonly SessionHygieneAuditEvent[]): {
  readonly outcome: HygieneSessionOutcome;
  readonly outcomeSummary: string;
} {
  const allFp = events.length > 0 && events.every((e) => e.userFeedback === 'false_positive');
  const lastEvent = events[events.length - 1];
  if (allFp || lastEvent?.userFeedback === 'false_positive') {
    return {
      outcome: 'false_positive',
      outcomeSummary: '已标为误报',
    };
  }

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event === undefined) {
      continue;
    }

    // 1. Prefer structured outcomeCode when present
    if (event.outcomeCode !== undefined) {
      if (event.outcomeCode === 'pending') {
        continue;
      }
      return {
        outcome: event.outcomeCode,
        outcomeSummary: outcomeSummaryForCode(event.outcomeCode),
      };
    }

    // 2. Legacy fallback for old traces persisted before outcomeCode existed
    const note = event.note ?? '';
    const hasExplicitNote =
      note.includes('adopted_compacted') ||
      note.includes('adopted_rolled_over') ||
      note.includes('ignored_degraded') ||
      note.includes('ignored_recovered');

    if (
      !hasExplicitNote &&
      (event.counterfactualStatus === 'pending' || event.counterfactualStatus === 'inconclusive')
    ) {
      continue;
    }

    if (note.includes('adopted_compacted')) {
      return {
        outcome: 'adopted_compacted',
        outcomeSummary: '已采纳压缩',
      };
    }
    if (note.includes('adopted_rolled_over')) {
      return {
        outcome: 'adopted_rolled_over',
        outcomeSummary: '已切新窗',
      };
    }
    if (note.includes('ignored_degraded')) {
      return {
        outcome: 'ignored_degraded',
        outcomeSummary: '忽略后变慢或报错',
      };
    }
    if (note.includes('ignored_recovered') || event.counterfactualStatus === 'self_recovered') {
      return {
        outcome: 'ignored_recovered',
        outcomeSummary: '忽略后保持平稳',
      };
    }
    if (event.counterfactualStatus === 'confirmed_waste') {
      return {
        outcome: 'ignored_degraded',
        outcomeSummary: '忽略后变慢或报错',
      };
    }
  }

  return {
    outcome: 'pending',
    outcomeSummary: '观察中',
  };
}

function mapTraceToAuditEvent(trace: ImmuneTraceRecord): SessionHygieneAuditEvent {
  const metrics = trace.evidence.metrics;
  const contextFillRatio = getFiniteMetricNumber(metrics, 'contextFillRatio');
  const compactionCount = getFiniteMetricNumber(metrics, 'compactionCount');
  const recentMedianLatencyMs = getFiniteMetricNumber(metrics, 'recentMedianLatencyMs');
  const activeWindowImageCount = getFiniteMetricNumber(metrics, 'activeWindowImageCount');
  const extraWastedMs = trace.counterfactual.extraWastedMs;
  const note = trace.counterfactual.note;
  const outcomeCode = trace.counterfactual.outcomeCode;

  return {
    traceId: trace.traceId,
    timestamp: trace.timestamp,
    tier: classifyHygieneTraceTier(trace),
    primaryReason: trace.ruleId,
    summary: trace.evidence.summary,
    ...(contextFillRatio !== undefined ? { contextFillRatio } : {}),
    ...(compactionCount !== undefined ? { compactionCount } : {}),
    ...(recentMedianLatencyMs !== undefined ? { recentMedianLatencyMs } : {}),
    ...(activeWindowImageCount !== undefined ? { activeWindowImageCount } : {}),
    userFeedback: trace.userFeedback,
    counterfactualStatus: trace.counterfactual.status,
    ...(outcomeCode !== undefined ? { outcomeCode } : {}),
    ...(typeof extraWastedMs === 'number' && Number.isFinite(extraWastedMs)
      ? { extraWastedMs }
      : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

/**
 * Aggregates `hygiene` immune traces into session-level rollover & compaction
 * audit rows, outcome verdicts, adoption rates, and false-positive rates.
 */
export function buildSessionHygieneAuditSnapshot(
  traces: readonly ImmuneTraceRecord[],
  options: {
    readonly sinceDays: number;
    readonly generatedAt: number;
  },
): SessionHygieneAuditSnapshot {
  const grouped = new Map<string, ImmuneTraceRecord[]>();

  for (const trace of traces) {
    if (trace.category !== 'hygiene') {
      continue;
    }
    let list = grouped.get(trace.sessionId);
    if (list === undefined) {
      list = [];
      grouped.set(trace.sessionId, list);
    }
    list.push(trace);
  }

  const sessions: SessionHygieneAuditRow[] = [];
  let totalAlerts = 0;
  let adoptedCount = 0;
  let ignoredDegradedCount = 0;
  let ignoredRecoveredCount = 0;
  let falsePositiveCount = 0;
  let totalFpEvents = 0;

  for (const [sessionId, sessionTraces] of grouped.entries()) {
    const sortedTraces = [...sessionTraces].sort((a, b) => a.timestamp - b.timestamp);
    const events = sortedTraces.map(mapTraceToAuditEvent);
    const first = events[0];
    const last = events[events.length - 1];
    if (first === undefined || last === undefined) {
      continue;
    }

    let compactSuggestedCount = 0;
    let rolloverSuggestedCount = 0;
    let urgentRolloverCount = 0;
    let sessionFpCount = 0;
    let peakContextFillRatio: number | undefined;
    let peakLatencyMs: number | undefined;

    for (const event of events) {
      if (event.tier === 'compact_recoverable') {
        compactSuggestedCount += 1;
      } else if (event.tier === 'rollover_recommended') {
        rolloverSuggestedCount += 1;
      } else {
        urgentRolloverCount += 1;
      }

      if (event.userFeedback === 'false_positive') {
        sessionFpCount += 1;
      }
      if (
        event.contextFillRatio !== undefined &&
        (peakContextFillRatio === undefined || event.contextFillRatio > peakContextFillRatio)
      ) {
        peakContextFillRatio = event.contextFillRatio;
      }
      if (
        event.recentMedianLatencyMs !== undefined &&
        (peakLatencyMs === undefined || event.recentMedianLatencyMs > peakLatencyMs)
      ) {
        peakLatencyMs = event.recentMedianLatencyMs;
      }
    }

    let projectKey = '';
    let agent = 'unknown';
    for (const trace of sortedTraces) {
      if (trace.projectKey !== undefined && trace.projectKey.trim().length > 0) {
        projectKey = trace.projectKey;
      }
      if (trace.agent.trim().length > 0) {
        agent = trace.agent;
      }
    }

    const { outcome, outcomeSummary } = resolveSessionOutcome(events);

    totalAlerts += events.length;
    totalFpEvents += sessionFpCount;

    if (outcome === 'adopted_compacted' || outcome === 'adopted_rolled_over') {
      adoptedCount += 1;
    } else if (outcome === 'ignored_degraded') {
      ignoredDegradedCount += 1;
    } else if (outcome === 'ignored_recovered') {
      ignoredRecoveredCount += 1;
    } else if (outcome === 'false_positive') {
      falsePositiveCount += 1;
    }

    sessions.push({
      sessionId,
      projectKey,
      agent,
      firstAlertAt: first.timestamp,
      lastAlertAt: last.timestamp,
      totalAlerts: events.length,
      compactSuggestedCount,
      rolloverSuggestedCount,
      urgentRolloverCount,
      latestTier: last.tier,
      outcome,
      outcomeSummary,
      ...(peakContextFillRatio !== undefined ? { peakContextFillRatio } : {}),
      ...(peakLatencyMs !== undefined ? { peakLatencyMs } : {}),
      falsePositiveCount: sessionFpCount,
      events,
    });
  }

  sessions.sort((left, right) => {
    if (right.lastAlertAt !== left.lastAlertAt) {
      return right.lastAlertAt - left.lastAlertAt;
    }
    return left.sessionId.localeCompare(right.sessionId);
  });

  const decidedSessions =
    adoptedCount + ignoredDegradedCount + ignoredRecoveredCount + falsePositiveCount;
  const adoptionRate = decidedSessions > 0 ? adoptedCount / decidedSessions : null;
  const falsePositiveRate = totalAlerts > 0 ? totalFpEvents / totalAlerts : null;

  return {
    generatedAt: options.generatedAt,
    sinceDays: options.sinceDays,
    totalSessions: sessions.length,
    totalAlerts,
    adoptedCount,
    ignoredDegradedCount,
    ignoredRecoveredCount,
    falsePositiveCount,
    adoptionRate,
    falsePositiveRate,
    sessions,
  };
}
