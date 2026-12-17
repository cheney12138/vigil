import {
  isClaude45Or46Model,
  lookupModelSpec,
  resolveContextBudget,
  type ContextPolicyConfig,
  type ModelSpec,
  type ResolvedContextBudget,
} from './context-policy.js';
import type { ExecutionSurface } from './headless-control.js';
import type {
  FactEvent,
  TurnProjection,
  TurnTelemetry,
  WaveBudgetAlert,
  WaveLiveTelemetry,
} from './types.js';

/**
 * Pure 0-token live telemetry aggregation, model pricing/context table, and
 * deterministic cost/context budget guardrails (Layer 2).
 *
 * Strictly pure: no Node I/O, no clocks, no adapters, no LLMs.
 */

export { isClaude45Or46Model, lookupModelSpec, type ModelSpec };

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

/**
 * Resolves the effective context window W_eff for a model, optional harness
 * agentType (e.g. Codex 258,400 alignment), and observed token watermark.
 * - Honors explicit `explicitWindow` when present.
 * - Aligns Codex / GPT-5 sessions without explicit window to 258,400.
 * - Automatically lifts Claude 4.5/4.6 without explicit window from 200K to 1M
 *   when observed context tokens exceed 200_000.
 * - Always guarantees W_eff >= observedContextTokens when both are known.
 */
export function resolveEffectiveContextWindow(params: {
  readonly model?: string;
  readonly explicitWindow?: number;
  readonly observedContextTokens?: number;
  readonly agentType?: string;
  readonly executionSurface?: ExecutionSurface;
  readonly policy?: ContextPolicyConfig;
}): number | undefined {
  const budget = resolveContextBudget({
    ...(params.agentType === undefined ? {} : { agentSource: params.agentType }),
    executionSurface: params.executionSurface ?? 'interactive',
    ...(params.model === undefined ? {} : { model: params.model }),
    ...(params.explicitWindow === undefined
      ? {}
      : { harnessEffectiveWindow: params.explicitWindow }),
    ...(params.observedContextTokens === undefined
      ? {}
      : { observedContextTokens: params.observedContextTokens }),
    ...(params.policy === undefined ? {} : { policy: params.policy }),
  });
  return budget.displayWindowTokens;
}

/**
 * Aggregate per-turn LLM token usage and latest context watermark from Layer 1
 * facts (`assistant_note` + `compaction`). Returns `undefined` when no usage
 * data is present so telemetry-free turns stay clean.
 */
export function aggregateTurnTelemetry(facts: readonly FactEvent[]): TurnTelemetry | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let llmCalls = 0;
  let latestContextTokens: number | undefined;
  let latestModel: string | undefined;
  let latestModelContextWindow: number | undefined;

  for (const fact of facts) {
    if (fact.kind === 'compaction') {
      latestContextTokens =
        fact.tokensAfter !== undefined &&
        Number.isFinite(fact.tokensAfter) &&
        fact.tokensAfter > 0
          ? Math.round(fact.tokensAfter)
          : undefined;
      continue;
    }
    if (fact.kind !== 'assistant_note') {
      continue;
    }

    const prevModel = latestModel;
    const model = nonEmptyText(fact.model);
    if (model !== undefined) {
      if (prevModel !== undefined && model !== prevModel) {
        latestModelContextWindow = undefined;
      }
      latestModel = model;
    }
    if (
      fact.modelContextWindow !== undefined &&
      Number.isFinite(fact.modelContextWindow) &&
      fact.modelContextWindow > 0
    ) {
      latestModelContextWindow = Math.round(fact.modelContextWindow);
    }

    const out = toNonNegativeInt(fact.outputTokens);
    const tot = toNonNegativeInt(fact.totalTokens);
    if (tot > 0 || out > 0) {
      llmCalls += 1;
      const stepInput = tot >= out ? tot - out : 0;
      const stepTotal = Math.max(tot, stepInput + out);
      inputTokens += stepInput;
      outputTokens += out;
      totalTokens += stepTotal;
      if (fact.stopReason !== 'error') {
        if (stepInput > 0) {
          latestContextTokens = stepInput;
        } else if (tot > 0) {
          latestContextTokens = tot;
        }
      }
    }
  }

  if (totalTokens === 0 && llmCalls === 0) {
    return undefined;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    llmCalls,
    ...(latestContextTokens === undefined ? {} : { latestContextTokens }),
    ...(latestModel === undefined ? {} : { latestModel }),
    ...(latestModelContextWindow === undefined
      ? {}
      : { modelContextWindow: latestModelContextWindow }),
  };
}

export function evaluateWaveBudgetAlert(
  contextFillRatio: number | undefined,
): WaveBudgetAlert | undefined {
  if (contextFillRatio !== undefined && contextFillRatio >= 0.85) {
    const pct = Math.round(contextFillRatio * 100);
    return {
      severity: 'red',
      reason: `上下文水位已达 ${pct}%`,
      suggestion: '接近上限，本轮收口后可先 /compact 释放空间',
    };
  }
  if (contextFillRatio !== undefined && contextFillRatio >= 0.72) {
    const pct = Math.round(contextFillRatio * 100);
    return {
      severity: 'amber',
      reason: `上下文水位已达 ${pct}%`,
      suggestion: '接近压缩阈值，本轮收口后可按需 /compact',
    };
  }
  return undefined;
}

function isErrorTurn(turn: TurnProjection): boolean {
  return (
    turn.stopAttribution?.stopReason === 'error' ||
    turn.stopAttribution?.kind === 'llm_api_error'
  );
}

function selectActiveNonErrorTurns(turns: readonly TurnProjection[]): readonly TurnProjection[] {
  const valid = turns.filter(
    (turn) => !isErrorTurn(turn) && turn.telemetry !== undefined,
  );
  if (valid.length <= 1) {
    return valid;
  }
  const running = valid.filter((turn) => turn.isRunning);
  const pool = running.length > 0 ? running : valid;
  if (pool.length <= 1) {
    return pool;
  }

  let latestTurn = pool[0]!;
  let latestSortKey = latestTurn.endedAt ?? latestTurn.startedAt;
  for (let i = 1; i < pool.length; i += 1) {
    const candidate = pool[i]!;
    const candidateSortKey = candidate.endedAt ?? candidate.startedAt;
    if (
      candidateSortKey > latestSortKey ||
      (candidateSortKey === latestSortKey && candidate.turnIndex > latestTurn.turnIndex)
    ) {
      latestTurn = candidate;
      latestSortKey = candidateSortKey;
    }
  }

  const latestEnd = latestTurn.endedAt ?? Number.POSITIVE_INFINITY;
  return pool.filter((turn) => {
    if (turn === latestTurn) {
      return true;
    }
    const turnEnd = turn.endedAt ?? Number.POSITIVE_INFINITY;
    return turn.startedAt < latestEnd && turnEnd > latestTurn.startedAt;
  });
}

export interface BuildWaveLiveTelemetryOptions {
  /**
   * Optional subset of turns used to evaluate `latestContextTokens`,
   * `contextWindowTokens`, `contextFillRatio`, and `budgetAlert` (e.g. only the
   * orchestrator's master turn in an orchestrated wave so ephemeral isolated
   * child subagent context windows cannot trigger false main-session rollover
   * alerts). Total token counts, LLM calls, and estimated cost always roll up
   * across all `turns`.
   */
  readonly contextTurns?: readonly TurnProjection[];
  /** Optional host agent type (e.g. `'codex'` aligns GPT-5 to 258,400 effective ceiling). */
  readonly agentType?: string;
  /** Optional per-turn host agent type lookup for mixed parallel waves. */
  readonly agentTypeByTurnId?: ReadonlyMap<string, string>;
  /** Optional pre-resolved context budget override. */
  readonly contextBudget?: ResolvedContextBudget;
  readonly policy?: ContextPolicyConfig;
  readonly executionSurface?: ExecutionSurface;
}

/**
 * Roll up turn-level telemetry across all turns participating in a WorkWave,
 * compute estimated cost & context fill ratio when the model is known, and
 * attach a deterministic soft budget alert when thresholds are crossed.
 */
export function buildWaveLiveTelemetry(
  turns: readonly TurnProjection[],
  options?: BuildWaveLiveTelemetryOptions,
): WaveLiveTelemetry | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let llmCalls = 0;
  let latestModel: string | undefined;
  let latestModelContextWindow: number | undefined;
  let latestModelSortKey = Number.NEGATIVE_INFINITY;

  for (const turn of turns) {
    const telemetry = turn.telemetry;
    if (telemetry === undefined) {
      continue;
    }
    inputTokens += telemetry.inputTokens;
    outputTokens += telemetry.outputTokens;
    totalTokens += telemetry.totalTokens;
    llmCalls += telemetry.llmCalls;

    const turnModel = nonEmptyText(telemetry.latestModel);
    const turnWindow =
      telemetry.modelContextWindow !== undefined &&
      Number.isFinite(telemetry.modelContextWindow) &&
      telemetry.modelContextWindow > 0
        ? Math.round(telemetry.modelContextWindow)
        : undefined;
    const sortKey = turn.endedAt ?? turn.startedAt;
    if (turnModel !== undefined) {
      if (sortKey >= latestModelSortKey) {
        latestModelSortKey = sortKey;
        latestModelContextWindow =
          turnModel === latestModel ? (turnWindow ?? latestModelContextWindow) : turnWindow;
        latestModel = turnModel;
      }
    } else if (turnWindow !== undefined && sortKey >= latestModelSortKey) {
      latestModelContextWindow = turnWindow;
    }
  }

  if (totalTokens === 0 && llmCalls === 0) {
    return undefined;
  }

  const latestSpec = latestModel === undefined ? undefined : lookupModelSpec(latestModel);
  let costSum = 0;
  let hasKnownCost = false;

  for (const turn of turns) {
    const telemetry = turn.telemetry;
    if (telemetry === undefined) {
      continue;
    }
    const turnModel = nonEmptyText(telemetry.latestModel) ?? latestModel;
    const turnSpec = (turnModel === undefined ? undefined : lookupModelSpec(turnModel)) ?? latestSpec;
    if (turnSpec !== undefined) {
      costSum +=
        (telemetry.inputTokens * turnSpec.inputPerM + telemetry.outputTokens * turnSpec.outputPerM) /
        1_000_000;
      hasKnownCost = true;
    }
  }

  const hasExplicitContextScope = options?.contextTurns !== undefined;
  const watermarkTurns = selectActiveNonErrorTurns(options?.contextTurns ?? turns);
  let latestRawContextTokens: number | undefined;
  let latestRawContextSortKey = Number.NEGATIVE_INFINITY;
  let contextLatestModel: string | undefined;
  let contextLatestModelWindow: number | undefined;
  let contextLatestModelSortKey = Number.NEGATIVE_INFINITY;

  for (const turn of watermarkTurns) {
    const telemetry = turn.telemetry;
    if (telemetry === undefined) {
      continue;
    }
    const sortKey = turn.endedAt ?? turn.startedAt;
    if (
      telemetry.latestContextTokens !== undefined &&
      telemetry.latestContextTokens > 0 &&
      sortKey >= latestRawContextSortKey
    ) {
      latestRawContextTokens = telemetry.latestContextTokens;
      latestRawContextSortKey = sortKey;
    }
    const turnModel = nonEmptyText(telemetry.latestModel);
    const turnWindow =
      telemetry.modelContextWindow !== undefined &&
      Number.isFinite(telemetry.modelContextWindow) &&
      telemetry.modelContextWindow > 0
        ? Math.round(telemetry.modelContextWindow)
        : undefined;
    if (turnModel !== undefined) {
      if (sortKey >= contextLatestModelSortKey) {
        contextLatestModelSortKey = sortKey;
        contextLatestModelWindow =
          turnModel === contextLatestModel
            ? (turnWindow ?? contextLatestModelWindow)
            : turnWindow;
        contextLatestModel = turnModel;
      }
    } else if (turnWindow !== undefined && sortKey >= contextLatestModelSortKey) {
      contextLatestModelWindow = turnWindow;
    }
  }

  const explicitBudgetWindow =
    options?.contextBudget?.displayWindowTokens ?? options?.contextBudget?.configuredCeiling;
  const fallbackWatermarkModel = hasExplicitContextScope ? contextLatestModel : latestModel;
  const fallbackAgentType = options?.agentType;
  const fallbackWatermarkWindow =
    explicitBudgetWindow !== undefined
      ? latestRawContextTokens !== undefined
        ? Math.max(explicitBudgetWindow, latestRawContextTokens)
        : explicitBudgetWindow
      : resolveEffectiveContextWindow({
          ...(fallbackWatermarkModel === undefined ? {} : { model: fallbackWatermarkModel }),
          ...(hasExplicitContextScope
            ? contextLatestModelWindow === undefined
              ? {}
              : { explicitWindow: contextLatestModelWindow }
            : latestModelContextWindow === undefined
              ? {}
              : { explicitWindow: latestModelContextWindow }),
          ...(latestRawContextTokens === undefined
            ? {}
            : { observedContextTokens: latestRawContextTokens }),
          ...(fallbackAgentType === undefined ? {} : { agentType: fallbackAgentType }),
          ...(options?.executionSurface === undefined
            ? {}
            : { executionSurface: options.executionSurface }),
          ...(options?.policy === undefined ? {} : { policy: options.policy }),
        });

  let bottleneck:
    | {
        readonly contextTokens: number;
        readonly windowTokens: number;
        readonly model?: string;
        readonly rawRatio: number;
        readonly sortKey: number;
      }
    | undefined;

  for (const turn of watermarkTurns) {
    const telemetry = turn.telemetry;
    if (telemetry === undefined) {
      continue;
    }
    const turnModel = nonEmptyText(telemetry.latestModel) ?? fallbackWatermarkModel;
    const explicitTurnWindow =
      telemetry.modelContextWindow !== undefined &&
      Number.isFinite(telemetry.modelContextWindow) &&
      telemetry.modelContextWindow > 0
        ? Math.round(telemetry.modelContextWindow)
        : undefined;
    const ctxTokens = telemetry.latestContextTokens;
    const turnAgentType = options?.agentTypeByTurnId?.get(turn.id) ?? fallbackAgentType;
    const turnWindowTokens =
      explicitBudgetWindow !== undefined
        ? ctxTokens !== undefined
          ? Math.max(explicitBudgetWindow, ctxTokens)
          : explicitBudgetWindow
        : resolveEffectiveContextWindow({
            ...(turnModel === undefined ? {} : { model: turnModel }),
            ...(explicitTurnWindow === undefined ? {} : { explicitWindow: explicitTurnWindow }),
            ...(ctxTokens === undefined ? {} : { observedContextTokens: ctxTokens }),
            ...(turnAgentType === undefined ? {} : { agentType: turnAgentType }),
            ...(options?.executionSurface === undefined
              ? {}
              : { executionSurface: options.executionSurface }),
            ...(options?.policy === undefined ? {} : { policy: options.policy }),
          });
    if (
      ctxTokens !== undefined &&
      ctxTokens > 0 &&
      turnWindowTokens !== undefined &&
      turnWindowTokens > 0
    ) {
      const rawRatio = ctxTokens / turnWindowTokens;
      const sortKey = turn.endedAt ?? turn.startedAt;
      const isHigherRatio =
        bottleneck === undefined ||
        rawRatio > bottleneck.rawRatio ||
        (rawRatio === bottleneck.rawRatio &&
          (ctxTokens > bottleneck.contextTokens ||
            (ctxTokens === bottleneck.contextTokens && sortKey >= bottleneck.sortKey)));
      if (isHigherRatio) {
        bottleneck = {
          contextTokens: ctxTokens,
          windowTokens: turnWindowTokens,
          ...(turnModel === undefined ? {} : { model: turnModel }),
          rawRatio,
          sortKey,
        };
      }
    }
  }

  const estimatedCostUsd = hasKnownCost ? Number(costSum.toFixed(4)) : undefined;
  const latestContextTokens = bottleneck?.contextTokens ?? latestRawContextTokens;
  const contextWindowTokens = bottleneck?.windowTokens ?? fallbackWatermarkWindow;
  const contextFillRatio =
    bottleneck !== undefined
      ? Math.min(1, Number(bottleneck.rawRatio.toFixed(4)))
      : undefined;
  const model = bottleneck?.model ?? contextLatestModel ?? latestModel;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    llmCalls,
    ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    ...(latestContextTokens === undefined ? {} : { latestContextTokens }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
    ...(model === undefined ? {} : { model }),
  };
}
