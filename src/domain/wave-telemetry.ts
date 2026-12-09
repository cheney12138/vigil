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

export interface ModelSpec {
  readonly inputPerM: number;
  readonly outputPerM: number;
  readonly contextWindow: number;
}

const MODEL_SPEC_CLAUDE_OPUS: ModelSpec = { inputPerM: 15, outputPerM: 75, contextWindow: 200_000 };
const MODEL_SPEC_CLAUDE_SONNET: ModelSpec = { inputPerM: 3, outputPerM: 15, contextWindow: 200_000 };
const MODEL_SPEC_CLAUDE_HAIKU: ModelSpec = { inputPerM: 0.8, outputPerM: 4, contextWindow: 200_000 };
const MODEL_SPEC_OPENAI_MINI_REASONING: ModelSpec = {
  inputPerM: 1.1,
  outputPerM: 4.4,
  contextWindow: 200_000,
};
const MODEL_SPEC_OPENAI_4_MINI: ModelSpec = { inputPerM: 0.4, outputPerM: 1.6, contextWindow: 128_000 };
const MODEL_SPEC_GPT5_O3: ModelSpec = { inputPerM: 2.5, outputPerM: 10, contextWindow: 400_000 };
const MODEL_SPEC_GPT4O_41: ModelSpec = { inputPerM: 2.5, outputPerM: 10, contextWindow: 128_000 };
const MODEL_SPEC_GEMINI_PRO: ModelSpec = { inputPerM: 1.25, outputPerM: 10, contextWindow: 1_000_000 };
const MODEL_SPEC_GEMINI_FLASH: ModelSpec = { inputPerM: 0.3, outputPerM: 2.5, contextWindow: 1_000_000 };
const MODEL_SPEC_DEEPSEEK_V4: ModelSpec = { inputPerM: 0.55, outputPerM: 2.19, contextWindow: 1_000_000 };
const MODEL_SPEC_DEEPSEEK: ModelSpec = { inputPerM: 0.55, outputPerM: 2.19, contextWindow: 128_000 };
const MODEL_SPEC_CHINA_OPEN: ModelSpec = { inputPerM: 0.5, outputPerM: 2.0, contextWindow: 128_000 };

const O3_WORD_PATTERN = /(?:^|[^a-z0-9])o3(?:$|[^a-z0-9])/u;
const ONE_M_WINDOW_PATTERN = /\[1m\]|(?:^|[-_\s/])1m(?:$|[-_\s/])/i;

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

function matchBaseModelSpec(normalized: string): ModelSpec | undefined {
  // Anthropic Claude
  if (normalized.includes('opus')) {
    return MODEL_SPEC_CLAUDE_OPUS;
  }
  if (normalized.includes('sonnet')) {
    return MODEL_SPEC_CLAUDE_SONNET;
  }
  if (normalized.includes('haiku')) {
    return MODEL_SPEC_CLAUDE_HAIKU;
  }

  // OpenAI / Codex (specific mini variants first)
  if (
    normalized.includes('codex-mini') ||
    normalized.includes('codex mini') ||
    normalized.includes('o4-mini') ||
    normalized.includes('o4 mini')
  ) {
    return MODEL_SPEC_OPENAI_MINI_REASONING;
  }
  if (
    normalized.includes('gpt-4o-mini') ||
    normalized.includes('gpt 4o mini') ||
    normalized.includes('4o-mini') ||
    normalized.includes('gpt-4.1-mini') ||
    normalized.includes('gpt 4.1 mini') ||
    normalized.includes('4.1-mini')
  ) {
    return MODEL_SPEC_OPENAI_4_MINI;
  }
  if (
    normalized.includes('gpt-5') ||
    normalized.includes('gpt 5') ||
    normalized.includes('codex-5') ||
    normalized.includes('codex 5') ||
    O3_WORD_PATTERN.test(normalized)
  ) {
    return MODEL_SPEC_GPT5_O3;
  }
  if (
    normalized.includes('gpt-4.1') ||
    normalized.includes('gpt 4.1') ||
    normalized.includes('gpt-4o') ||
    normalized.includes('gpt 4o')
  ) {
    return MODEL_SPEC_GPT4O_41;
  }

  // Google Gemini / Antigravity aliases (require 'gemini' with flash/pro so
  // unrelated models like `deepseek-v4.1-flash` do not collide)
  if (
    (normalized.includes('gemini') && normalized.includes('flash')) ||
    normalized.includes('hydrogen')
  ) {
    return MODEL_SPEC_GEMINI_FLASH;
  }
  if (
    (normalized.includes('gemini') && normalized.includes('pro')) ||
    normalized.includes('carbon') ||
    normalized.includes('neon')
  ) {
    return MODEL_SPEC_GEMINI_PRO;
  }

  // DeepSeek (v4 family uses 1M context; legacy v3/chat/reasoner stay 128k)
  if (normalized.includes('deepseek')) {
    if (normalized.includes('deepseek-v4') || normalized.includes('deepseek v4')) {
      return MODEL_SPEC_DEEPSEEK_V4;
    }
    return MODEL_SPEC_DEEPSEEK;
  }

  // Qwen / GLM / Kimi / MiniMax
  if (
    normalized.includes('qwen') ||
    normalized.includes('glm') ||
    normalized.includes('kimi') ||
    normalized.includes('minimax')
  ) {
    return MODEL_SPEC_CHINA_OPEN;
  }

  return undefined;
}

/**
 * Case-insensitive substring lookup for model pricing (USD per 1M tokens) and
 * default context window size. Specific/mini variants are matched before
 * broader family patterns. Recognizes explicit `[1m]` / `1m` context variants
 * and returns `undefined` for unknown models so we never fabricate cost estimates.
 */
export function lookupModelSpec(model: string | undefined): ModelSpec | undefined {
  const cleaned = nonEmptyText(model);
  if (cleaned === undefined) {
    return undefined;
  }
  const spec = matchBaseModelSpec(cleaned.toLowerCase());
  if (spec === undefined) {
    return undefined;
  }
  if (spec.contextWindow < 1_000_000 && ONE_M_WINDOW_PATTERN.test(cleaned)) {
    return {
      ...spec,
      contextWindow: 1_000_000,
    };
  }
  return spec;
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
      latestContextTokens = undefined;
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
      if (stepInput > 0) {
        latestContextTokens = stepInput;
      } else if (tot > 0) {
        latestContextTokens = tot;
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

function evaluateWaveBudgetAlert(
  contextFillRatio: number | undefined,
): WaveBudgetAlert | undefined {
  if (contextFillRatio !== undefined && contextFillRatio >= 0.85) {
    const pct = Math.round(contextFillRatio * 100);
    return {
      severity: 'red',
      reason: `上下文水位已达 ${pct}%`,
      suggestion: '继续对话易失忆或触发频繁压缩，建议复制止损交接包切新会话',
    };
  }
  if (contextFillRatio !== undefined && contextFillRatio >= 0.72) {
    const pct = Math.round(contextFillRatio * 100);
    return {
      severity: 'amber',
      reason: `上下文水位已达 ${pct}%`,
      suggestion: '接近压缩阈值，任务收尾前可提前备好交接包',
    };
  }
  return undefined;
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
  const watermarkTurns = options?.contextTurns ?? turns;
  let maxRawContextTokens: number | undefined;
  let contextLatestModel: string | undefined;
  let contextLatestModelWindow: number | undefined;
  let contextLatestModelSortKey = Number.NEGATIVE_INFINITY;

  for (const turn of watermarkTurns) {
    const telemetry = turn.telemetry;
    if (telemetry === undefined) {
      continue;
    }
    if (
      telemetry.latestContextTokens !== undefined &&
      (maxRawContextTokens === undefined || telemetry.latestContextTokens > maxRawContextTokens)
    ) {
      maxRawContextTokens = telemetry.latestContextTokens;
    }
    const turnModel = nonEmptyText(telemetry.latestModel);
    const turnWindow =
      telemetry.modelContextWindow !== undefined &&
      Number.isFinite(telemetry.modelContextWindow) &&
      telemetry.modelContextWindow > 0
        ? Math.round(telemetry.modelContextWindow)
        : undefined;
    const sortKey = turn.endedAt ?? turn.startedAt;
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

  const fallbackWatermarkModel = hasExplicitContextScope ? contextLatestModel : latestModel;
  const fallbackWatermarkSpec =
    fallbackWatermarkModel === undefined ? undefined : lookupModelSpec(fallbackWatermarkModel);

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
    const turnSpec =
      (turnModel === undefined ? undefined : lookupModelSpec(turnModel)) ?? fallbackWatermarkSpec;
    const explicitTurnWindow =
      telemetry.modelContextWindow !== undefined &&
      Number.isFinite(telemetry.modelContextWindow) &&
      telemetry.modelContextWindow > 0
        ? Math.round(telemetry.modelContextWindow)
        : undefined;
    const turnWindowTokens = explicitTurnWindow ?? turnSpec?.contextWindow;
    const ctxTokens = telemetry.latestContextTokens;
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
  const latestContextTokens = bottleneck?.contextTokens ?? maxRawContextTokens;
  const contextWindowTokens = hasExplicitContextScope
    ? (bottleneck?.windowTokens ?? contextLatestModelWindow ?? fallbackWatermarkSpec?.contextWindow)
    : (bottleneck?.windowTokens ?? latestModelContextWindow ?? latestSpec?.contextWindow);
  const contextFillRatio =
    bottleneck !== undefined
      ? Math.min(1, Number(bottleneck.rawRatio.toFixed(4)))
      : undefined;
  const model = bottleneck?.model ?? contextLatestModel ?? latestModel;

  const budgetAlert = evaluateWaveBudgetAlert(contextFillRatio);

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
    ...(budgetAlert === undefined ? {} : { budgetAlert }),
  };
}
