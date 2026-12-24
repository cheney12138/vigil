import { describe, expect, it } from 'vitest';

import {
  SessionEngine,
  aggregateTurnTelemetry,
  buildWaveLiveTelemetry,
  buildWorkspaceSummaries,
  evaluateWaveBudgetAlert,
  lookupModelSpec,
  resolveEffectiveContextWindow,
} from '../../src/domain/index.js';
import { estimateTelemetryCostUsd } from '../../src/domain/wave-telemetry.js';
import type { WorkWaveSessionInput } from '../../src/domain/work-wave.js';
import type { FactEvent, TurnProjection } from '../../src/domain/types.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/agent-pulse';

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '实现遥测模块',
    startedAt: TS,
    endedAt: TS + 30_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: ['src/a.ts'],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-1',
    ...overrides,
  };
}

describe('lookupModelSpec', () => {
  it('matches Claude, OpenAI/Codex, Gemini/AGY, DeepSeek, and domestic models with mini-first precedence', () => {
    expect(lookupModelSpec('anthropic/claude-opus-4-6')).toEqual({
      inputPerM: 15,
      outputPerM: 75,
      contextWindow: 200_000,
    });
    expect(lookupModelSpec('Claude Sonnet 4')).toEqual({
      inputPerM: 3,
      outputPerM: 15,
      contextWindow: 200_000,
    });
    expect(lookupModelSpec('claude-haiku-4.5')).toEqual({
      inputPerM: 0.8,
      outputPerM: 4,
      contextWindow: 200_000,
    });

    // mini variants must beat base variants
    expect(lookupModelSpec('openai/codex-mini')).toEqual({
      inputPerM: 1.1,
      outputPerM: 4.4,
      contextWindow: 200_000,
    });
    expect(lookupModelSpec('o4-mini')).toEqual({
      inputPerM: 1.1,
      outputPerM: 4.4,
      contextWindow: 200_000,
    });
    expect(lookupModelSpec('gpt-5-codex')).toEqual({
      inputPerM: 2.5,
      outputPerM: 10,
      contextWindow: 400_000,
    });
    expect(lookupModelSpec('openai/o3')).toEqual({
      inputPerM: 2.5,
      outputPerM: 10,
      contextWindow: 400_000,
    });
    expect(lookupModelSpec('gpt-4o-mini')).toEqual({
      inputPerM: 0.4,
      outputPerM: 1.6,
      contextWindow: 128_000,
    });
    expect(lookupModelSpec('gpt-4.1-mini')).toEqual({
      inputPerM: 0.4,
      outputPerM: 1.6,
      contextWindow: 128_000,
    });
    expect(lookupModelSpec('gpt-4.1')).toEqual({
      inputPerM: 2.5,
      outputPerM: 10,
      contextWindow: 128_000,
    });
    expect(lookupModelSpec('gpt-4o')).toEqual({
      inputPerM: 2.5,
      outputPerM: 10,
      contextWindow: 128_000,
    });

    // Gemini & AGY aliases
    expect(lookupModelSpec('google/gemini-2.5-pro')).toEqual({
      inputPerM: 1.25,
      outputPerM: 10,
      contextWindow: 1_000_000,
    });
    expect(lookupModelSpec('Gemini 3 Pro / Carbon')).toEqual({
      inputPerM: 1.25,
      outputPerM: 10,
      contextWindow: 1_000_000,
    });
    expect(lookupModelSpec('gemini-3-flash')).toEqual({
      inputPerM: 0.3,
      outputPerM: 2.5,
      contextWindow: 1_000_000,
    });
    expect(lookupModelSpec('Gemini 4 Hydrogen')).toEqual({
      inputPerM: 0.3,
      outputPerM: 2.5,
      contextWindow: 1_000_000,
    });

    // DeepSeek (v4 family has 1M context while keeping DeepSeek pricing, never colliding with Gemini Flash)
    expect(lookupModelSpec('deepseek-reasoner')).toEqual({
      inputPerM: 0.55,
      outputPerM: 2.19,
      contextWindow: 128_000,
    });
    expect(lookupModelSpec('catpaw-cli/deepseek-v4.1-flash')).toEqual({
      inputPerM: 0.55,
      outputPerM: 2.19,
      contextWindow: 1_000_000,
    });

    // Qwen / GLM / Kimi / MiniMax
    expect(lookupModelSpec('qwen3-coder')).toEqual({
      inputPerM: 0.5,
      outputPerM: 2.0,
      contextWindow: 128_000,
    });
    expect(lookupModelSpec('glm-4.5')).toEqual({
      inputPerM: 0.5,
      outputPerM: 2.0,
      contextWindow: 128_000,
    });
    expect(lookupModelSpec('kimi-k2')).toEqual({
      inputPerM: 0.5,
      outputPerM: 2.0,
      contextWindow: 128_000,
    });
    expect(lookupModelSpec('MiniMax-M2')).toEqual({
      inputPerM: 0.5,
      outputPerM: 2.0,
      contextWindow: 128_000,
    });
  });

  it('returns undefined for unknown or empty model strings', () => {
    expect(lookupModelSpec(undefined)).toBeUndefined();
    expect(lookupModelSpec('   ')).toBeUndefined();
    expect(lookupModelSpec('llama-3.3-70b-instruct')).toBeUndefined();
    expect(lookupModelSpec('custom-local-proto3')).toBeUndefined();
    expect(lookupModelSpec('llama-3.3-70b[1m]')).toBeUndefined();
  });

  it('detects [1m] and 1m context window variants without changing base model specs', () => {
    expect(lookupModelSpec('claude-opus-4-6[1m]')).toEqual({
      inputPerM: 15,
      outputPerM: 75,
      contextWindow: 1_000_000,
    });
    expect(lookupModelSpec('claude-sonnet-4-6[1m]')).toEqual({
      inputPerM: 3,
      outputPerM: 15,
      contextWindow: 1_000_000,
    });
    expect(lookupModelSpec('opus-4.6-1m')).toEqual({
      inputPerM: 15,
      outputPerM: 75,
      contextWindow: 1_000_000,
    });
    expect(lookupModelSpec('anthropic/claude-sonnet-4-6 1m')).toEqual({
      inputPerM: 3,
      outputPerM: 15,
      contextWindow: 1_000_000,
    });

    // Base models remain at 200_000
    expect(lookupModelSpec('claude-sonnet-4-6')).toEqual({
      inputPerM: 3,
      outputPerM: 15,
      contextWindow: 200_000,
    });
    expect(lookupModelSpec('claude-opus-4-6')).toEqual({
      inputPerM: 15,
      outputPerM: 75,
      contextWindow: 200_000,
    });

    // Already-1M models preserve 1_000_000
    expect(lookupModelSpec('neon')).toEqual({
      inputPerM: 1.25,
      outputPerM: 10,
      contextWindow: 1_000_000,
    });
  });
});

describe('aggregateTurnTelemetry', () => {
  it('accumulates multi-step LLM tokens and resets latestContextTokens on compaction', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: '重构模块' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'tool_use',
        model: 'anthropic/claude-sonnet-4',
        outputTokens: 1_000,
        totalTokens: 51_000,
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 200,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'tool_use',
        model: 'anthropic/claude-sonnet-4',
        outputTokens: 2_000,
        totalTokens: 162_000,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 300,
        kind: 'compaction',
        tokensBefore: 162_000,
        summarySnippet: 'compacted history',
      },
      {
        id: 'f5',
        parentId: 'f4',
        ts: TS + 400,
        kind: 'assistant_note',
        text: '完成重构',
        hasThinking: false,
        stopReason: 'stop',
        model: 'anthropic/claude-opus-4-5',
        outputTokens: 500,
        totalTokens: 24_500,
      },
    ];

    const telemetry = aggregateTurnTelemetry(facts);
    expect(telemetry).toEqual({
      inputTokens: 50_000 + 160_000 + 24_000,
      outputTokens: 1_000 + 2_000 + 500,
      totalTokens: 51_000 + 162_000 + 24_500,
      llmCalls: 3,
      latestContextTokens: 24_000,
      latestModel: 'anthropic/claude-opus-4-5',
    });
  });

  it('clears latestContextTokens when compaction occurs after the last assistant_note', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        model: 'openai/gpt-5',
        outputTokens: 400,
        totalTokens: 100_400,
      },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'compaction',
        tokensBefore: 100_400,
      },
    ];

    const telemetry = aggregateTurnTelemetry(facts);
    expect(telemetry).toEqual({
      inputTokens: 100_000,
      outputTokens: 400,
      totalTokens: 100_400,
      llmCalls: 1,
      latestModel: 'openai/gpt-5',
    });
    expect(telemetry && 'latestContextTokens' in telemetry).toBe(false);
  });

  it('returns undefined when no LLM usage facts exist', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: 'hello' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'assistant_note',
        text: 'hi',
        hasThinking: false,
        model: 'gpt-4o',
      },
    ];
    expect(aggregateTurnTelemetry(facts)).toBeUndefined();
  });

  it('handles outputTokens without totalTokens cleanly', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: 'ok',
        hasThinking: false,
        model: 'gpt-4o',
        outputTokens: 250,
      },
    ];
    expect(aggregateTurnTelemetry(facts)).toEqual({
      inputTokens: 0,
      outputTokens: 250,
      totalTokens: 250,
      llmCalls: 1,
      latestModel: 'gpt-4o',
    });
  });

  it('tracks explicit modelContextWindow and resets it when model changes', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        model: 'custom-local-70b',
        modelContextWindow: 64_000,
        outputTokens: 500,
        totalTokens: 48_500,
      },
    ];
    expect(aggregateTurnTelemetry(facts)).toEqual({
      inputTokens: 48_000,
      outputTokens: 500,
      totalTokens: 48_500,
      llmCalls: 1,
      latestContextTokens: 48_000,
      latestModel: 'custom-local-70b',
      modelContextWindow: 64_000,
    });

    const switchedModelFacts: FactEvent[] = [
      ...facts,
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'assistant_note',
        text: 'done',
        hasThinking: false,
        model: 'claude-sonnet-4',
        outputTokens: 200,
        totalTokens: 20_200,
      },
    ];
    const switched = aggregateTurnTelemetry(switchedModelFacts);
    expect(switched).toEqual({
      inputTokens: 68_000,
      outputTokens: 700,
      totalTokens: 68_700,
      llmCalls: 2,
      latestContextTokens: 20_000,
      latestModel: 'claude-sonnet-4',
    });
    expect(switched && 'modelContextWindow' in switched).toBe(false);
  });
});

describe('buildWaveLiveTelemetry', () => {
  it('computes accurate USD cost and context fill ratio for known models', () => {
    // Claude Sonnet 4: $3 / 1M input, $15 / 1M output, 200_000 ctx
    // 100_000 * 3 / 1e6 + 20_000 * 15 / 1e6 = 0.3 + 0.3 = 0.6
    // 100_000 / 200_000 = 0.5
    const turn = makeTurn({
      telemetry: {
        inputTokens: 100_000,
        outputTokens: 20_000,
        totalTokens: 120_000,
        llmCalls: 2,
        latestContextTokens: 100_000,
        latestModel: 'claude-sonnet-4',
      },
    });

    const live = buildWaveLiveTelemetry([turn]);
    expect(live).toEqual({
      inputTokens: 100_000,
      outputTokens: 20_000,
      totalTokens: 120_000,
      llmCalls: 2,
      estimatedCostUsd: 0.6,
      latestContextTokens: 100_000,
      contextWindowTokens: 200_000,
      contextFillRatio: 0.5,
      model: 'claude-sonnet-4',
    });
    expect(live && 'budgetAlert' in live).toBe(false);
  });

  it('does not fabricate cost or context ratio for unknown models', () => {
    const turn = makeTurn({
      telemetry: {
        inputTokens: 50_000,
        outputTokens: 4_000,
        totalTokens: 54_000,
        llmCalls: 3,
        latestContextTokens: 48_000,
        latestModel: 'my-private-llama-v2',
      },
    });

    const live = buildWaveLiveTelemetry([turn]);
    expect(live).toEqual({
      inputTokens: 50_000,
      outputTokens: 4_000,
      totalTokens: 54_000,
      llmCalls: 3,
      latestContextTokens: 48_000,
      model: 'my-private-llama-v2',
    });
    expect(live && 'estimatedCostUsd' in live).toBe(false);
    expect(live && 'contextWindowTokens' in live).toBe(false);
    expect(live && 'contextFillRatio' in live).toBe(false);
    expect(live && 'budgetAlert' in live).toBe(false);
  });

  it('honors explicit modelContextWindow for both known and custom models', () => {
    // 1. Overrides default 200k window on a known model while retaining cost pricing
    const knownOverride = buildWaveLiveTelemetry([
      makeTurn({
        telemetry: {
          inputTokens: 150_000,
          outputTokens: 2_000,
          totalTokens: 152_000,
          llmCalls: 1,
          latestContextTokens: 150_000,
          latestModel: 'claude-sonnet-4',
          modelContextWindow: 1_000_000,
        },
      }),
    ]);
    expect(knownOverride).toEqual({
      inputTokens: 150_000,
      outputTokens: 2_000,
      totalTokens: 152_000,
      llmCalls: 1,
      estimatedCostUsd: 0.48,
      latestContextTokens: 150_000,
      contextWindowTokens: 1_000_000,
      contextFillRatio: 0.15,
      model: 'claude-sonnet-4',
    });
    expect(knownOverride && 'budgetAlert' in knownOverride).toBe(false);

    // 2. Custom unknown model with explicit modelContextWindow computes context ratio without fabricating cost or budgetAlert
    const customModel = buildWaveLiveTelemetry([
      makeTurn({
        telemetry: {
          inputTokens: 48_000,
          outputTokens: 1_000,
          totalTokens: 49_000,
          llmCalls: 2,
          latestContextTokens: 48_000,
          latestModel: 'my-private-llama-v2',
          modelContextWindow: 64_000,
        },
      }),
    ]);
    expect(customModel).toEqual({
      inputTokens: 48_000,
      outputTokens: 1_000,
      totalTokens: 49_000,
      llmCalls: 2,
      latestContextTokens: 48_000,
      contextWindowTokens: 64_000,
      contextFillRatio: 0.75,
      model: 'my-private-llama-v2',
    });
    expect(customModel && 'estimatedCostUsd' in customModel).toBe(false);
    expect(customModel && 'budgetAlert' in customModel).toBe(false);
  });

  it('omits budgetAlert from buildWaveLiveTelemetry (pure objective telemetry) while preserving evaluateWaveBudgetAlert export', () => {
    const ctxAmber = buildWaveLiveTelemetry([
      makeTurn({
        telemetry: {
          inputTokens: 144_000,
          outputTokens: 1_000,
          totalTokens: 145_000,
          llmCalls: 1,
          latestContextTokens: 144_000,
          latestModel: 'claude-sonnet-4',
        },
      }),
    ]);
    expect(ctxAmber?.contextFillRatio).toBe(0.72);
    expect(ctxAmber && 'budgetAlert' in ctxAmber).toBe(false);

    const ctxRed = buildWaveLiveTelemetry([
      makeTurn({
        telemetry: {
          inputTokens: 170_000,
          outputTokens: 1_000,
          totalTokens: 171_000,
          llmCalls: 1,
          latestContextTokens: 170_000,
          latestModel: 'claude-sonnet-4',
        },
      }),
    ]);
    expect(ctxRed?.contextFillRatio).toBe(0.85);
    expect(ctxRed && 'budgetAlert' in ctxRed).toBe(false);

    // Compatibility export evaluateWaveBudgetAlert remains pure and deterministic
    expect(evaluateWaveBudgetAlert(0.72)).toEqual({
      severity: 'amber',
      reason: '上下文水位已达 72%',
      suggestion: '接近压缩阈值，本轮收口后可按需 /compact',
    });
    expect(evaluateWaveBudgetAlert(0.85)).toEqual({
      severity: 'red',
      reason: '上下文水位已达 85%',
      suggestion: '接近上限，本轮收口后可先 /compact 释放空间',
    });
    expect(evaluateWaveBudgetAlert(0.5)).toBeUndefined();

    // High estimated cost alone remains objective
    const costOnly = buildWaveLiveTelemetry([
      makeTurn({
        telemetry: {
          inputTokens: 400_000,
          outputTokens: 50_000,
          totalTokens: 450_000,
          llmCalls: 2,
          latestContextTokens: 200_000,
          latestModel: 'gemini-2.5-pro',
        },
      }),
    ]);
    expect(costOnly?.estimatedCostUsd).toBe(1);
    expect(costOnly?.budgetAlert).toBeUndefined();

    // Caps contextFillRatio at 1 and ensures effective window >= latestContextTokens
    const capped = buildWaveLiveTelemetry([
      makeTurn({
        telemetry: {
          inputTokens: 250_000,
          outputTokens: 1_000,
          totalTokens: 251_000,
          llmCalls: 1,
          latestContextTokens: 250_000,
          latestModel: 'claude-sonnet-4',
        },
      }),
    ]);
    expect(capped?.contextFillRatio).toBe(1);
    expect(capped?.contextWindowTokens).toBe(250_000);
    expect(capped?.budgetAlert).toBeUndefined();
  });

  it('auto-lifts Claude 4.5/4.6 without explicit window above 200K to 1M and tracks latest non-error active turn', () => {
    expect(
      resolveEffectiveContextWindow({
        model: 'claude-sonnet-4-6',
        observedContextTokens: 240_000,
      }),
    ).toBe(1_000_000);
    expect(
      resolveEffectiveContextWindow({
        model: 'anthropic/claude-opus-4-5',
        observedContextTokens: 205_000,
      }),
    ).toBe(1_000_000);

    // 1) Claude 4.6 exceeding 200K without [1m] resolves to 1M window (24% instead of 100%)
    const lifted = buildWaveLiveTelemetry([
      makeTurn({
        telemetry: {
          inputTokens: 240_000,
          outputTokens: 2_000,
          totalTokens: 242_000,
          llmCalls: 1,
          latestContextTokens: 240_000,
          latestModel: 'claude-sonnet-4-6',
        },
      }),
    ]);
    expect(lifted?.contextWindowTokens).toBe(1_000_000);
    expect(lifted?.contextFillRatio).toBe(0.24);

    // 2) Sequential turns after compaction drop from 180K -> 48K, and trailing error turn is skipped
    const preCompactTurn = makeTurn({
      id: 'turn-pre',
      turnIndex: 0,
      startedAt: TS,
      endedAt: TS + 10_000,
      telemetry: {
        inputTokens: 180_000,
        outputTokens: 1_000,
        totalTokens: 181_000,
        llmCalls: 1,
        latestContextTokens: 180_000,
        latestModel: 'claude-sonnet-4',
      },
    });
    const postCompactTurn = makeTurn({
      id: 'turn-post',
      turnIndex: 1,
      startedAt: TS + 15_000,
      endedAt: TS + 25_000,
      telemetry: {
        inputTokens: 48_000,
        outputTokens: 500,
        totalTokens: 48_500,
        llmCalls: 1,
        latestContextTokens: 48_000,
        latestModel: 'claude-sonnet-4',
      },
    });
    const erroredTurn = makeTurn({
      id: 'turn-err',
      turnIndex: 2,
      startedAt: TS + 30_000,
      endedAt: TS + 31_000,
      stopAttribution: {
        kind: 'llm_api_error',
        blame: 'llm',
        severity: 'red',
        label: 'API Error',
        reason: 'Overloaded',
        stopReason: 'error',
      },
      telemetry: {
        inputTokens: 300,
        outputTokens: 0,
        totalTokens: 300,
        llmCalls: 1,
        latestContextTokens: 300,
        latestModel: 'claude-sonnet-4',
      },
    });

    const liveAfterCompactAndErr = buildWaveLiveTelemetry([
      preCompactTurn,
      postCompactTurn,
      erroredTurn,
    ]);
    expect(liveAfterCompactAndErr?.latestContextTokens).toBe(48_000);
    expect(liveAfterCompactAndErr?.contextFillRatio).toBe(0.24);

    // 3) aggregateTurnTelemetry skips stopReason='error' when tracking latestContextTokens
    const turnWithTrailingError = aggregateTurnTelemetry([
      {
        id: 'f-ok',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: 'working',
        hasThinking: false,
        stopReason: 'tool_use',
        model: 'claude-sonnet-4',
        outputTokens: 1_000,
        totalTokens: 121_000,
      },
      {
        id: 'f-err',
        parentId: 'f-ok',
        ts: TS + 1_000,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        model: 'claude-sonnet-4',
        outputTokens: 10,
        totalTokens: 310,
      },
    ]);
    expect(turnWithTrailingError?.latestContextTokens).toBe(120_000);
  });
});

describe('End-to-end SessionEngine -> buildWorkspaceSummaries', () => {
  it('populates TurnProjection.telemetry and WorkWave.liveTelemetry for single and parallel waves', () => {
    const engine1 = new SessionEngine();
    engine1.appendAll([
      {
        id: 's1-meta',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-1',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        id: 's1-p1',
        parentId: 's1-meta',
        ts: TS + 1_000,
        kind: 'user_prompt',
        text: '实现遥测监控',
      },
      {
        id: 's1-a1',
        parentId: 's1-p1',
        ts: TS + 2_000,
        kind: 'action_started',
        callId: 'c1',
        tool: 'edit',
        category: 'mutate',
        targetPath: 'src/domain/wave-telemetry.ts',
      },
      {
        id: 's1-a1-end',
        parentId: 's1-a1',
        ts: TS + 3_000,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'edit',
        isError: false,
      },
      {
        id: 's1-note1',
        parentId: 's1-a1-end',
        ts: TS + 4_000,
        kind: 'assistant_note',
        text: '已实现遥测模块',
        hasThinking: false,
        stopReason: 'stop',
        model: 'anthropic/claude-sonnet-4',
        outputTokens: 2_000,
        totalTokens: 152_000,
      },
    ]);

    const proj1 = engine1.getProjection();
    expect(proj1.turns).toHaveLength(1);
    expect(proj1.turns[0]?.telemetry).toEqual({
      inputTokens: 150_000,
      outputTokens: 2_000,
      totalTokens: 152_000,
      llmCalls: 1,
      latestContextTokens: 150_000,
      latestModel: 'anthropic/claude-sonnet-4',
    });

    // Single-session workspace summary
    const singleInput: WorkWaveSessionInput = {
      sessionId: 'sess-1',
      agentType: 'pi',
      cwd: CWD,
      projectName: 'agent-pulse',
      liveState: proj1.lifecycleState,
      lastActivityAt: TS + 4_000,
      headline: '已完成',
      projection: proj1,
    };
    const singleWorkspaces = buildWorkspaceSummaries([singleInput]);
    const singleWave = singleWorkspaces[0]?.waves[0];
    expect(singleWave?.mode).toBe('single_turn');
    expect(singleWave?.liveTelemetry).toEqual({
      inputTokens: 150_000,
      outputTokens: 2_000,
      totalTokens: 152_000,
      llmCalls: 1,
      estimatedCostUsd: 0.48,
      latestContextTokens: 150_000,
      contextWindowTokens: 200_000,
      contextFillRatio: 0.75,
      model: 'anthropic/claude-sonnet-4',
    });
    expect(singleWave?.liveTelemetry?.budgetAlert).toBeUndefined();

    // Second parallel worker in the same wave window
    const engine2 = new SessionEngine();
    engine2.appendAll([
      {
        id: 's2-meta',
        parentId: null,
        ts: TS + 500,
        kind: 'session_meta',
        sessionId: 'sess-2',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        id: 's2-p1',
        parentId: 's2-meta',
        ts: TS + 1_500,
        kind: 'user_prompt',
        text: '补充单元测试',
      },
      {
        id: 's2-a1',
        parentId: 's2-p1',
        ts: TS + 2_500,
        kind: 'action_started',
        callId: 'c2',
        tool: 'write',
        category: 'mutate',
        targetPath: 'tests/domain/wave-telemetry.test.ts',
      },
      {
        id: 's2-a1-end',
        parentId: 's2-a1',
        ts: TS + 3_500,
        kind: 'action_finished',
        callId: 'c2',
        tool: 'write',
        isError: false,
      },
      {
        id: 's2-note1',
        parentId: 's2-a1-end',
        ts: TS + 5_000,
        kind: 'assistant_note',
        text: '测试已完成',
        hasThinking: false,
        stopReason: 'stop',
        model: 'anthropic/claude-sonnet-4',
        outputTokens: 4_000,
        totalTokens: 184_000,
      },
    ]);

    const proj2 = engine2.getProjection();
    const parallelWorkspaces = buildWorkspaceSummaries([
      singleInput,
      {
        sessionId: 'sess-2',
        agentType: 'pi',
        cwd: CWD,
        projectName: 'agent-pulse',
        liveState: proj2.lifecycleState,
        lastActivityAt: TS + 5_000,
        headline: '已完成',
        projection: proj2,
      },
    ]);
    const parallelWave = parallelWorkspaces[0]?.waves[0];
    expect(parallelWave?.mode).toBe('parallel_wave');
    expect(parallelWave?.liveTelemetry).toEqual({
      inputTokens: 330_000,
      outputTokens: 6_000,
      totalTokens: 336_000,
      llmCalls: 2,
      estimatedCostUsd: 1.08,
      latestContextTokens: 180_000,
      contextWindowTokens: 200_000,
      contextFillRatio: 0.9,
      model: 'anthropic/claude-sonnet-4',
    });
    expect(parallelWave?.liveTelemetry?.budgetAlert).toBeUndefined();
  });

  it('omits telemetry and liveTelemetry keys when turns have no token data', () => {
    const engine = new SessionEngine();
    engine.appendAll([
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-plain',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        id: 'p1',
        parentId: 'm1',
        ts: TS + 100,
        kind: 'user_prompt',
        text: '查看目录',
      },
      {
        id: 'a1',
        parentId: 'p1',
        ts: TS + 200,
        kind: 'action_started',
        callId: 'c1',
        tool: 'read',
        category: 'inspect',
        targetPath: 'package.json',
      },
      {
        id: 'a2',
        parentId: 'a1',
        ts: TS + 300,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'read',
        isError: false,
      },
    ]);

    const proj = engine.getProjection();
    expect(proj.turns).toHaveLength(1);
    expect(proj.turns[0] && 'telemetry' in proj.turns[0]).toBe(false);

    const workspaces = buildWorkspaceSummaries([
      {
        sessionId: 'sess-plain',
        agentType: 'pi',
        cwd: CWD,
        projectName: 'agent-pulse',
        liveState: proj.lifecycleState,
        lastActivityAt: TS + 300,
        headline: '查看完成',
        projection: proj,
      },
    ]);
    const wave = workspaces[0]?.waves[0];
    expect(wave).toBeDefined();
    expect(wave && 'liveTelemetry' in wave).toBe(false);
  });

  it('anchors orchestrated wave context watermark and budgetAlert strictly to master turn while summing total spend', () => {
    const parentEngine = new SessionEngine();
    parentEngine.appendAll([
      {
        id: 'p-meta',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'parent-conv',
        cwd: CWD,
        agentType: 'antigravity',
      },
      {
        id: 'p-prompt',
        parentId: 'p-meta',
        ts: TS + 100,
        kind: 'user_prompt',
        text: '并行审计并优化设置页',
      },
      {
        id: 'p-note',
        parentId: 'p-prompt',
        ts: TS + 500,
        kind: 'assistant_note',
        text: '派发子任务',
        hasThinking: false,
        stopReason: 'tool_use',
        model: 'gemini-4-neon-xhigh',
        modelContextWindow: 512_000,
        outputTokens: 1_000,
        totalTokens: 233_667,
      },
    ]);

    const childEngine = new SessionEngine();
    childEngine.appendAll([
      {
        id: 'c-meta',
        parentId: null,
        ts: TS + 200,
        kind: 'session_meta',
        sessionId: 'child-subagent',
        parentSession: 'parent-conv',
        subagentType: 'research',
        cwd: CWD,
        agentType: 'antigravity',
      },
      {
        id: 'c-prompt',
        parentId: 'c-meta',
        ts: TS + 250,
        kind: 'user_prompt',
        text: '审计文案',
      },
      {
        id: 'c-act',
        parentId: 'c-prompt',
        ts: TS + 300,
        kind: 'action_started',
        callId: 'c-read-1',
        tool: 'read',
        category: 'inspect',
        targetPath: 'src/app/cli.ts',
      },
      {
        id: 'c-act-end',
        parentId: 'c-act',
        ts: TS + 400,
        kind: 'action_finished',
        callId: 'c-read-1',
        tool: 'read',
        isError: false,
      },
      {
        id: 'c-note',
        parentId: 'c-act-end',
        ts: TS + 600,
        kind: 'assistant_note',
        text: '审计完成',
        hasThinking: false,
        stopReason: 'stop',
        model: 'gemini-4-hydrogen-tiered-high',
        modelContextWindow: 512_000,
        outputTokens: 2_000,
        totalTokens: 379_048,
      },
    ]);

    const parentProj = parentEngine.getProjection();
    const childProj = childEngine.getProjection();
    const workspaces = buildWorkspaceSummaries([
      {
        sessionId: 'parent-conv',
        agentType: 'antigravity',
        cwd: CWD,
        projectName: 'agentBuild',
        liveState: parentProj.lifecycleState,
        lastActivityAt: TS + 500,
        headline: '运行中',
        projection: parentProj,
      },
      {
        sessionId: 'child-subagent',
        parentSessionId: 'parent-conv',
        subagentType: 'research',
        agentType: 'antigravity',
        cwd: CWD,
        projectName: 'agentBuild',
        liveState: childProj.lifecycleState,
        lastActivityAt: TS + 600,
        headline: '已完成',
        projection: childProj,
      },
    ]);

    const wave = workspaces[0]?.waves[0];
    expect(wave?.id).toContain('wave:orchestrated:');
    expect(wave?.orchestratorAgentType).toBe('antigravity');
    // Total spend still aggregates master + child
    expect(wave?.liveTelemetry?.inputTokens).toBe(232_667 + 377_048);
    expect(wave?.liveTelemetry?.outputTokens).toBe(3_000);
    expect(wave?.liveTelemetry?.llmCalls).toBe(2);
    // Context watermark stays anchored to master's persistent 45.4% window (never hijacked by 73.6% child)
    expect(wave?.liveTelemetry?.latestContextTokens).toBe(232_667);
    expect(wave?.liveTelemetry?.contextWindowTokens).toBe(512_000);
    expect(wave?.liveTelemetry?.contextFillRatio).toBeCloseTo(232_667 / 512_000, 4);
    expect(wave?.liveTelemetry?.model).toBe('gemini-4-neon-xhigh');
    expect(wave?.liveTelemetry?.budgetAlert).toBeUndefined();

    // Even if master has no context tokens yet, child's ephemeral 74% must NOT fire a wave alert
    const noMasterCtx = buildWaveLiveTelemetry(
      [
        makeTurn({
          telemetry: {
            inputTokens: 377_048,
            outputTokens: 2_000,
            totalTokens: 379_048,
            llmCalls: 1,
            latestContextTokens: 377_048,
            latestModel: 'gemini-4-hydrogen-tiered-high',
            modelContextWindow: 512_000,
          },
        }),
      ],
      { contextTurns: [makeTurn()] },
    );
    expect(noMasterCtx?.totalTokens).toBe(379_048);
    expect(noMasterCtx?.latestContextTokens).toBeUndefined();
    expect(noMasterCtx?.contextFillRatio).toBeUndefined();
    expect(noMasterCtx?.budgetAlert).toBeUndefined();
  });

  it('aggregates cache token breakdown and applies tiered cache-aware USD pricing without double-charging cacheWriteTokens', () => {
    const facts: FactEvent[] = [
      {
        id: 'c-step-1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: 'step 1',
        hasThinking: false,
        model: 'anthropic/claude-sonnet-4',
        // Adapter invariant: uncachedInputTokens = rawInput (10k) + cacheWriteTokens (40k) = 50k
        uncachedInputTokens: 50_000,
        cacheReadTokens: 450_000,
        cacheWriteTokens: 40_000,
        outputTokens: 5_000,
        totalTokens: 505_000,
      },
      {
        id: 'c-step-2',
        parentId: 'c-step-1',
        ts: TS + 100,
        kind: 'assistant_note',
        text: 'step 2',
        hasThinking: false,
        model: 'anthropic/claude-sonnet-4',
        uncachedInputTokens: 10_000,
        cacheReadTokens: 490_000,
        outputTokens: 5_000,
        totalTokens: 505_000,
      },
    ];

    const telemetry = aggregateTurnTelemetry(facts);
    expect(telemetry).toEqual({
      inputTokens: 1_000_000,
      outputTokens: 10_000,
      totalTokens: 1_010_000,
      uncachedInputTokens: 60_000,
      cacheReadTokens: 940_000,
      cacheWriteTokens: 40_000,
      llmCalls: 2,
      latestContextTokens: 500_000,
      latestModel: 'anthropic/claude-sonnet-4',
    });

    // Claude Sonnet 4: $3/M in, $15/M out
    // baseUncached = 60k - 40k = 20k -> 20k * 1.0 = 20k
    // cacheWrite   = 40k            -> 40k * 1.25 = 50k
    // cacheRead    = 940k           -> 940k * 0.1 = 94k
    // effectiveIn  = 164k -> 164k * $3 / 1e6 = $0.492
    // output       = 10k  -> 10k * $15 / 1e6 = $0.15
    // total        = $0.642 (vs naive flat $3.15 — ~4.9x lower!)
    const sonnetSpec = lookupModelSpec('claude-sonnet-4')!;
    expect(estimateTelemetryCostUsd(telemetry!, sonnetSpec)).toBeCloseTo(0.642, 6);

    const live = buildWaveLiveTelemetry([makeTurn({ telemetry })]);
    expect(live?.estimatedCostUsd).toBe(0.642);
    expect(live?.uncachedInputTokens).toBe(60_000);
    expect(live?.cacheReadTokens).toBe(940_000);
    expect(live?.cacheWriteTokens).toBe(40_000);

    // Pure 95% cache hit with zero cache writes: ~6.9x cheaper on input than naive flat pricing
    const highHitCost = estimateTelemetryCostUsd(
      {
        inputTokens: 1_000_000,
        outputTokens: 0,
        totalTokens: 1_000_000,
        llmCalls: 1,
        uncachedInputTokens: 50_000,
        cacheReadTokens: 950_000,
      },
      sonnetSpec,
    );
    expect(highHitCost).toBeCloseTo(0.435, 6); // (50k + 95k) * $3 / 1e6

    // Fallback when cache fields are absent matches legacy flat formula exactly
    const flatCost = estimateTelemetryCostUsd(
      {
        inputTokens: 1_000_000,
        outputTokens: 0,
        totalTokens: 1_000_000,
        llmCalls: 1,
      },
      sonnetSpec,
    );
    expect(flatCost).toBe(3);

    // Mixed turn: step without cache breakdown is treated as uncached input
    const mixed = aggregateTurnTelemetry([
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: 'legacy step',
        hasThinking: false,
        model: 'claude-sonnet-4',
        outputTokens: 1_000,
        totalTokens: 21_000,
      },
      {
        id: 'm2',
        parentId: 'm1',
        ts: TS + 100,
        kind: 'assistant_note',
        text: 'cached step',
        hasThinking: false,
        model: 'claude-sonnet-4',
        uncachedInputTokens: 5_000,
        cacheReadTokens: 45_000,
        outputTokens: 1_000,
        totalTokens: 51_000,
      },
    ]);
    expect(mixed?.uncachedInputTokens).toBe(25_000);
    expect(mixed?.cacheReadTokens).toBe(45_000);
    expect(mixed?.inputTokens).toBe(70_000);
  });
});
