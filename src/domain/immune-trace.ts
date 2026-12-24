import type {
  FactEvent,
  GraduatableImmuneRuleId,
  ImmuneAuditSummarySnapshot,
  ImmuneRuleAuditStats,
  ImmuneRuleExecutionMode,
  ImmuneRuleModeMap,
  ImmuneTraceCategory,
  ImmuneTraceRecord,
} from './types.js';

// ============================================================================
// Pure Layer 2 Immune Trace Ledger Aggregation, Graduation & Golden Export
//
// Zero Node I/O, zero clocks, zero randomness, 100% deterministic.
// ============================================================================

export interface ImmuneGraduationThresholds {
  readonly minTotalHits: number;
  readonly minDecidedCount: number;
  readonly minPrecisionRate: number;
  readonly maxFalsePositiveRate: number;
}

export const DEFAULT_IMMUNE_GRADUATION_THRESHOLDS: ImmuneGraduationThresholds = {
  minTotalHits: 10,
  minDecidedCount: 10,
  minPrecisionRate: 0.9,
  maxFalsePositiveRate: 0.02,
};

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const FNV64_MASK = 0xffffffffffffffffn;

/**
 * Computes a deterministic 64-bit FNV-1a trace ID (`it_<16hex>`) with zero Node crypto.
 */
export function buildDeterministicTraceId(parts: readonly string[]): string {
  let hash = FNV64_OFFSET;
  for (let p = 0; p < parts.length; p += 1) {
    if (p > 0) {
      hash ^= 0x1fn;
      hash = (hash * FNV64_PRIME) & FNV64_MASK;
    }
    const part = parts[p] ?? '';
    for (let i = 0; i < part.length; i += 1) {
      const code = part.charCodeAt(i);
      hash ^= BigInt(code & 0xff);
      hash = (hash * FNV64_PRIME) & FNV64_MASK;
      if (code > 0xff) {
        hash ^= BigInt((code >> 8) & 0xff);
        hash = (hash * FNV64_PRIME) & FNV64_MASK;
      }
    }
  }
  return `it_${hash.toString(16).padStart(16, '0')}`;
}

interface MutableRuleAggregate {
  readonly ruleId: string;
  readonly category: ImmuneTraceCategory;
  totalHits: number;
  confirmedWaste: number;
  selfRecovered: number;
  inconclusive: number;
  pending: number;
  helpfulFeedback: number;
  falsePositiveFeedback: number;
  pos: number;
  neg: number;
  totalEstimatedSavedMs: number;
}

function resolveThresholds(
  overrides?: Partial<ImmuneGraduationThresholds>,
): ImmuneGraduationThresholds {
  return {
    minTotalHits:
      overrides?.minTotalHits ?? DEFAULT_IMMUNE_GRADUATION_THRESHOLDS.minTotalHits,
    minDecidedCount:
      overrides?.minDecidedCount ?? DEFAULT_IMMUNE_GRADUATION_THRESHOLDS.minDecidedCount,
    minPrecisionRate:
      overrides?.minPrecisionRate ?? DEFAULT_IMMUNE_GRADUATION_THRESHOLDS.minPrecisionRate,
    maxFalsePositiveRate:
      overrides?.maxFalsePositiveRate ??
      DEFAULT_IMMUNE_GRADUATION_THRESHOLDS.maxFalsePositiveRate,
  };
}

const GRADUATABLE_IMMUNE_RULE_IDS: ReadonlySet<string> = new Set<GraduatableImmuneRuleId>([
  'shadow_loop_breaker',
  'shadow_unverified_stop',
  'shadow_evidence_tamper',
  'shadow_checklist_incomplete',
]);

function isGraduatableImmuneRuleId(ruleId: string): ruleId is GraduatableImmuneRuleId {
  return GRADUATABLE_IMMUNE_RULE_IDS.has(ruleId);
}

function buildGraduationGapReason(input: {
  readonly readyForGraduation: boolean;
  readonly totalHits: number;
  readonly decidedCount: number;
  readonly precisionRate: number | null;
  readonly falsePositiveRate: number | null;
  readonly thresholds: ImmuneGraduationThresholds;
}): string {
  if (input.readyForGraduation) {
    return '已达转正标准';
  }
  if (input.totalHits < input.thresholds.minTotalHits) {
    return `样本观察中（当前 ${input.totalHits}/${input.thresholds.minTotalHits} 次）`;
  }
  if (
    input.falsePositiveRate !== null &&
    input.falsePositiveRate > input.thresholds.maxFalsePositiveRate
  ) {
    return `误报率偏高（${(input.falsePositiveRate * 100).toFixed(1)}%）`;
  }
  if (input.decidedCount < input.thresholds.minDecidedCount) {
    return `待反事实收敛（已判定 ${input.decidedCount}/${input.thresholds.minDecidedCount} 次）`;
  }
  if (
    input.precisionRate !== null &&
    input.precisionRate < input.thresholds.minPrecisionRate
  ) {
    return `精准度未达标（${Math.round(input.precisionRate * 100)}%）`;
  }
  return '样本观察中';
}

/**
 * Aggregates immune trace records by `(ruleId, category)`, computes precision/FP rates
 * and graduation readiness, and sorts by `totalHits DESC, ruleId ASC`.
 */
export function summarizeImmuneTracesByRule(
  traces: readonly ImmuneTraceRecord[],
  options?: {
    readonly sinceMs?: number;
    readonly thresholds?: Partial<ImmuneGraduationThresholds>;
    readonly activeModes?: ImmuneRuleModeMap;
  },
): readonly ImmuneRuleAuditStats[] {
  const sinceMs = options?.sinceMs;
  const thresholds = resolveThresholds(options?.thresholds);
  const groups = new Map<string, MutableRuleAggregate>();

  for (const trace of traces) {
    if (sinceMs !== undefined && trace.timestamp < sinceMs) {
      continue;
    }
    const key = `${trace.ruleId}\0${trace.category}`;
    let agg = groups.get(key);
    if (agg === undefined) {
      agg = {
        ruleId: trace.ruleId,
        category: trace.category,
        totalHits: 0,
        confirmedWaste: 0,
        selfRecovered: 0,
        inconclusive: 0,
        pending: 0,
        helpfulFeedback: 0,
        falsePositiveFeedback: 0,
        pos: 0,
        neg: 0,
        totalEstimatedSavedMs: 0,
      };
      groups.set(key, agg);
    }

    agg.totalHits += 1;

    switch (trace.counterfactual.status) {
      case 'confirmed_waste':
        agg.confirmedWaste += 1;
        break;
      case 'self_recovered':
        agg.selfRecovered += 1;
        break;
      case 'inconclusive':
        agg.inconclusive += 1;
        break;
      case 'pending':
        agg.pending += 1;
        break;
    }

    if (trace.userFeedback === 'helpful') {
      agg.helpfulFeedback += 1;
    } else if (trace.userFeedback === 'false_positive') {
      agg.falsePositiveFeedback += 1;
    }

    if (trace.userFeedback === 'false_positive') {
      agg.neg += 1;
    } else if (
      trace.userFeedback === 'helpful' ||
      trace.counterfactual.status === 'confirmed_waste'
    ) {
      agg.pos += 1;
    } else if (trace.counterfactual.status === 'self_recovered') {
      agg.neg += 1;
    }

    const isIgnoredHygieneWaste =
      trace.category === 'hygiene' ||
      trace.counterfactual.outcomeCode === 'ignored_degraded' ||
      (trace.counterfactual.note?.includes('ignored_degraded') ?? false);
    if (
      trace.userFeedback !== 'false_positive' &&
      trace.counterfactual.status === 'confirmed_waste' &&
      !isIgnoredHygieneWaste
    ) {
      const wasted = trace.counterfactual.extraWastedMs ?? 0;
      if (Number.isFinite(wasted) && wasted > 0) {
        agg.totalEstimatedSavedMs += wasted;
      }
    }
  }

  const stats: ImmuneRuleAuditStats[] = [];
  for (const agg of groups.values()) {
    const decidedCount = agg.pos + agg.neg;
    const precisionRate =
      decidedCount > 0 ? Number((agg.pos / decidedCount).toFixed(4)) : null;
    const falsePositiveRate =
      agg.totalHits > 0
        ? Number((agg.falsePositiveFeedback / agg.totalHits).toFixed(4))
        : null;
    const readyForGraduation =
      agg.totalHits >= thresholds.minTotalHits &&
      decidedCount >= thresholds.minDecidedCount &&
      precisionRate !== null &&
      precisionRate >= thresholds.minPrecisionRate &&
      falsePositiveRate !== null &&
      falsePositiveRate <= thresholds.maxFalsePositiveRate;

    const executionMode: ImmuneRuleExecutionMode | undefined = isGraduatableImmuneRuleId(
      agg.ruleId,
    )
      ? (options?.activeModes?.[agg.ruleId] ?? 'shadow')
      : undefined;

    const graduationGapReason = buildGraduationGapReason({
      readyForGraduation,
      totalHits: agg.totalHits,
      decidedCount,
      precisionRate,
      falsePositiveRate,
      thresholds,
    });

    stats.push({
      ruleId: agg.ruleId,
      category: agg.category,
      totalHits: agg.totalHits,
      confirmedWaste: agg.confirmedWaste,
      selfRecovered: agg.selfRecovered,
      inconclusive: agg.inconclusive,
      pending: agg.pending,
      helpfulFeedback: agg.helpfulFeedback,
      falsePositiveFeedback: agg.falsePositiveFeedback,
      precisionRate,
      falsePositiveRate,
      readyForGraduation,
      totalEstimatedSavedMs: agg.totalEstimatedSavedMs,
      ...(executionMode !== undefined ? { executionMode } : {}),
      graduationGapReason,
    });
  }

  stats.sort((left, right) => {
    if (left.totalHits !== right.totalHits) {
      return right.totalHits - left.totalHits;
    }
    const ruleCmp = left.ruleId.localeCompare(right.ruleId);
    if (ruleCmp !== 0) {
      return ruleCmp;
    }
    return left.category.localeCompare(right.category);
  });

  return stats;
}

/**
 * Builds a complete immune audit summary snapshot at `options.nowMs`.
 */
export function buildImmuneAuditSummarySnapshot(
  traces: readonly ImmuneTraceRecord[],
  options: {
    readonly nowMs: number;
    readonly sinceMs?: number;
    readonly activeModes?: ImmuneRuleModeMap;
  },
): ImmuneAuditSummarySnapshot {
  const sinceMs = options.sinceMs;
  const filteredTraces =
    sinceMs === undefined
      ? traces
      : traces.filter((trace) => trace.timestamp >= sinceMs);

  return {
    generatedAt: options.nowMs,
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    totalTraces: filteredTraces.length,
    rules: summarizeImmuneTracesByRule(filteredTraces, {
      sinceMs,
      ...(options.activeModes !== undefined ? { activeModes: options.activeModes } : {}),
    }),
    ...(options.activeModes !== undefined ? { activeModes: options.activeModes } : {}),
  };
}

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const WINDOWS_USER_PATH_RE =
  /[A-Za-z]:\\Users\\[^\\\s"'`<>)\]]+((?:\\[^\s"'`<>)\]]*)*)/giu;
const UNIX_USER_PATH_RE =
  /\/(?:Users|home)\/[^/\s"'`<>)\]]+((?:\/[^\s"'`<>)\]]*)*)/gu;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu;
const OPENAI_OR_ANT_KEY_RE = /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\b/gu;
const GITHUB_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/gu;
const SLACK_TOKEN_RE = /\bxox[bpar]-[A-Za-z0-9-]{10,}\b/gu;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/gu;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;
const LONG_HEX_SECRET_RE = /\b[0-9a-fA-F]{32,}\b/gu;

/**
 * Redacts absolute user home paths, emails, Bearer tokens, API keys, and long hex secrets.
 */
export function redactSensitiveText(text: string): string {
  if (text.length === 0) {
    return text;
  }

  return text
    .replace(PRIVATE_KEY_BLOCK_RE, '<REDACTED_PRIVATE_KEY>')
    .replace(WINDOWS_USER_PATH_RE, (_full: string, subPath = ''): string => {
      const normalizedSub = subPath.replace(/\\/gu, '/');
      return `/workspace${normalizedSub}`;
    })
    .replace(UNIX_USER_PATH_RE, (_full: string, subPath = ''): string => {
      return `/workspace${subPath}`;
    })
    .replace(BEARER_TOKEN_RE, 'Bearer <REDACTED_TOKEN>')
    .replace(OPENAI_OR_ANT_KEY_RE, '<REDACTED_KEY>')
    .replace(GITHUB_TOKEN_RE, '<REDACTED_TOKEN>')
    .replace(SLACK_TOKEN_RE, '<REDACTED_TOKEN>')
    .replace(AWS_KEY_RE, '<REDACTED_KEY>')
    .replace(EMAIL_RE, '<REDACTED_EMAIL>')
    .replace(LONG_HEX_SECRET_RE, '<REDACTED_HEX>');
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) {
        continue;
      }
      out[key] = sanitizeJsonValue(entry);
    }
    return out;
  }
  return value;
}

function selectFactsWindowAroundTrace(
  trace: ImmuneTraceRecord,
  facts: readonly FactEvent[],
  maxFacts: number,
): readonly FactEvent[] {
  if (facts.length === 0 || maxFacts <= 0) {
    return [];
  }

  const sorted = facts
    .map((fact, idx) => ({ fact, idx }))
    .sort((left, right) => {
      if (left.fact.ts !== right.fact.ts) {
        return left.fact.ts - right.fact.ts;
      }
      return left.idx - right.idx;
    })
    .map((entry) => entry.fact);

  if (sorted.length <= maxFacts) {
    return sorted;
  }

  const citedSet = new Set(trace.evidence.citedFactIds);
  let centerIndex = -1;
  if (citedSet.size > 0) {
    centerIndex = sorted.findIndex((fact) => citedSet.has(fact.id));
  }
  if (centerIndex < 0) {
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < sorted.length; i += 1) {
      const dist = Math.abs(sorted[i]!.ts - trace.timestamp);
      if (dist < bestDistance) {
        bestDistance = dist;
        centerIndex = i;
      }
    }
  }

  const safeCenter = Math.max(0, centerIndex);
  const half = Math.floor(maxFacts / 2);
  let start = Math.max(0, safeCenter - half);
  if (start + maxFacts > sorted.length) {
    start = Math.max(0, sorted.length - maxFacts);
  }
  return sorted.slice(start, start + maxFacts);
}

function suggestGoldenCategory(ruleId: string): string {
  if (ruleId === 'shadow_loop_breaker') {
    return 'error_loop';
  }
  return 'stop_attribution';
}

function escapeSingleQuotedTsString(value: string): string {
  return value
    .replace(/\\/gu, '\\\\')
    .replace(/'/gu, "\\'")
    .replace(/\r/gu, '\\r')
    .replace(/\n/gu, '\\n');
}

/**
 * Exports a sanitized TypeScript snippet ready to paste into `tests/golden/cases.ts`.
 */
export function buildSanitizedGoldenSnippet(
  trace: ImmuneTraceRecord,
  facts: readonly FactEvent[],
  options?: {
    readonly caseId?: string;
    readonly maxFacts?: number;
  },
): string {
  const maxFacts = Math.max(1, options?.maxFacts ?? 24);
  const rawCaseId = options?.caseId ?? `immune-${trace.ruleId}-${trace.traceId}`;
  const caseId = redactSensitiveText(rawCaseId)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '') || `immune-${trace.traceId}`;

  const windowFacts = selectFactsWindowAroundTrace(trace, facts, maxFacts);
  const sanitizedFacts = windowFacts.map((fact) => sanitizeJsonValue(fact));
  const sanitizedSummary = redactSensitiveText(trace.evidence.summary);
  const factsJson = JSON.stringify(sanitizedFacts, null, 2)
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');

  const lines: string[] = [
    `  // traceId: ${trace.traceId}`,
    `  // ruleId: ${trace.ruleId}`,
    `  // category: ${trace.category}`,
    `  // mode: ${trace.mode}`,
    `  // counterfactual: ${trace.counterfactual.status} | feedback: ${trace.userFeedback}`,
    '  {',
    `    id: '${escapeSingleQuotedTsString(caseId)}',`,
    `    title: '${escapeSingleQuotedTsString(sanitizedSummary)}',`,
    `    category: '${suggestGoldenCategory(trace.ruleId)}',`,
    '    run: () => {',
    `      const facts: readonly FactEvent[] =`,
    `${factsJson};`,
    '      const projection = runEngine(facts);',
    '      return {',
    '        health: projection.health,',
    '        hasErrorLoop: projection.episodes.some((ep) =>',
    "          ep.ruleAlerts.some((alert) => alert.code === 'error_loop'),",
    '        ),',
    '      };',
    '    },',
    '    expect: {',
    ...(trace.ruleId === 'shadow_loop_breaker'
      ? ['      hasErrorLoop: true,']
      : ['      // Fill expected GoldenExpectation fields']),
    '    },',
    '  },',
  ];

  return lines.join('\n');
}
