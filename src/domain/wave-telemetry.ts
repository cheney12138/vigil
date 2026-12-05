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
const MODEL_SPEC_DEEPSEEK: ModelSpec = { inputPerM: 0.55, outputPerM: 2.19, contextWindow: 128_000 };
const MODEL_SPEC_CHINA_OPEN: ModelSpec = { inputPerM: 0.5, outputPerM: 2.0, contextWindow: 128_000 };

const O3_WORD_PATTERN = /(?:^|[^a-z0-9])o3(?:$|[^a-z0-9])/u;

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
 * Case-insensitive substring lookup for model pricing (USD per 1M tokens) and
 * default context window size. Specific/mini variants are matched before
 * broader family patterns. Returns `undefined` for unknown models so we never
 * fabricate cost estimates.
 */
export function lookupModelSpec(model: string | undefined): ModelSpec | undefined {
  const cleaned = nonEmptyText(model);
  if (cleaned === undefined) {
    return undefined;
  }
  const normalized = cleaned.toLowerCase();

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
    normalized.includes('carbon')
  ) {
    return MODEL_SPEC_GEMINI_PRO;
  }

  // DeepSeek
  if (normalized.includes('deepseek')) {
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

  for (const fact of facts) {
    if (fact.kind === 'compaction') {
      latestContextTokens = undefined;
      continue;
    }
    if (fact.kind !== 'assistant_note') {
      continue;
    }

    const model = nonEmptyText(fact.model);
    if (model !== undefined) {
      latestModel = model;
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
  };
}

function evaluateWaveBudgetAlert(
  contextFillRatio: number | undefined,
  estimatedCostUsd: number | undefined,
): WaveBudgetAlert | undefined {
  if (contextFillRatio !== undefined && contextFillRatio >= 0.85) {
    const pct = Math.round(contextFillRatio * 100);
    return {
      severity: 'red',
      reason: `上下文水位已达 ${pct}%`,
      suggestion: '继续对话易失忆或触发频繁压缩，建议复制止损交接包切新会话',
    };
  }
  if (estimatedCostUsd !== undefined && estimatedCostUsd >= 2.5) {
    return {
      severity: 'red',
      reason: `本波估算消耗已达 $${estimatedCostUsd.toFixed(2)}`,
      suggestion: '开销较高，建议检查方向或复制交接包收敛范围',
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
  if (estimatedCostUsd !== undefined && estimatedCostUsd >= 1.0) {
    return {
      severity: 'amber',
      reason: `本波估算消耗约 $${estimatedCostUsd.toFixed(2)}`,
      suggestion: '可留意迭代步数，避免隐性空转',
    };
  }
  return undefined;
}

/**
 * Roll up turn-level telemetry across all turns participating in a WorkWave,
 * compute estimated cost & context fill ratio when the model is known, and
 * attach a deterministic soft budget alert when thresholds are crossed.
 */
export function buildWaveLiveTelemetry(
  turns: readonly TurnProjection[],
): WaveLiveTelemetry | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let llmCalls = 0;
  let latestContextTokens: number | undefined;
  let model: string | undefined;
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

    if (
      telemetry.latestContextTokens !== undefined &&
      (latestContextTokens === undefined || telemetry.latestContextTokens > latestContextTokens)
    ) {
      latestContextTokens = telemetry.latestContextTokens;
    }

    const turnModel = nonEmptyText(telemetry.latestModel);
    if (turnModel !== undefined) {
      const sortKey = turn.endedAt ?? turn.startedAt;
      if (sortKey >= latestModelSortKey) {
        latestModelSortKey = sortKey;
        model = turnModel;
      }
    }
  }

  if (totalTokens === 0 && llmCalls === 0) {
    return undefined;
  }

  const spec = model === undefined ? undefined : lookupModelSpec(model);
  const estimatedCostUsd =
    spec === undefined
      ? undefined
      : Number(
          ((inputTokens * spec.inputPerM + outputTokens * spec.outputPerM) / 1_000_000).toFixed(4),
        );
  const contextWindowTokens = spec?.contextWindow;
  const contextFillRatio =
    latestContextTokens !== undefined &&
    latestContextTokens > 0 &&
    contextWindowTokens !== undefined &&
    contextWindowTokens > 0
      ? Math.min(1, Number((latestContextTokens / contextWindowTokens).toFixed(4)))
      : undefined;

  const budgetAlert = evaluateWaveBudgetAlert(contextFillRatio, estimatedCostUsd);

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
