import { describe, expect, it } from 'vitest';

import {
  CONTEXT_COMPACT_PRESETS,
  DEFAULT_CONTEXT_POLICY_CONFIG,
  HARNESS_EFFECTIVE_WINDOW_DEFAULTS,
  HEADLESS_AUTO_COMPACT_INSTRUCTIONS,
  SessionEngine,
  aggregateTurnTelemetry,
  buildAutoCompactReceipt,
  buildContextPolicyPresetPreviews,
  buildWaveLiveTelemetry,
  buildWorkspaceSummaries,
  computeClaudeAutoCompactWindow,
  computePiReserveTokens,
  evaluateAutoCompactGate,
  evaluateSessionHygiene,
  extractSessionHygieneTelemetry,
  getAgentContextCapabilityTier,
  recordAutoCompactAttempt,
  resolveContextBudget,
  resolveEffectiveContextWindow,
} from '../../src/domain/index.js';
import {
  buildAutoCompactAuditSnapshot,
  clipAutoCompactErrorMessage,
} from '../../src/domain/context-policy.js';
import type {
  AutoCompactAuditRecord,
  CompactionFact,
  ContextPolicyConfig,
  FactEvent,
  SessionAutoCompactStatus,
  TurnProjection,
  WorkspaceGitInput,
} from '../../src/domain/types.js';

const TS = 1_736_200_000_000;
const CWD = '/Users/dev/agent-pulse';

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '实现上下文上限对齐',
    startedAt: TS,
    endedAt: TS + 10_000,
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
    touchedFiles: ['src/domain/context-policy.ts'],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'ctx-hash-1',
    ...overrides,
  };
}

describe('Context Policy Presets & Headless Instructions', () => {
  it('defines adaptive presets with 120K floor and defaults headless_orchestrated to balanced (460K)', () => {
    expect(CONTEXT_COMPACT_PRESETS.native_default).toEqual({
      mode: 'native_default',
      preset: 'native_default',
    });
    expect(CONTEXT_COMPACT_PRESETS.compact).toEqual({
      mode: 'managed',
      preset: 'compact',
      triggerRatio: 0.65,
      triggerCapTokens: 300_000,
      floorTokens: 120_000,
    });
    expect(CONTEXT_COMPACT_PRESETS.balanced).toEqual({
      mode: 'managed',
      preset: 'balanced',
      triggerRatio: 0.75,
      triggerCapTokens: 460_000,
      floorTokens: 120_000,
    });
    expect(CONTEXT_COMPACT_PRESETS.spacious).toEqual({
      mode: 'managed',
      preset: 'spacious',
      triggerRatio: 0.85,
      triggerCapTokens: 640_000,
      floorTokens: 120_000,
    });

    expect(DEFAULT_CONTEXT_POLICY_CONFIG.surfaces.headless_orchestrated).toEqual(
      CONTEXT_COMPACT_PRESETS.balanced,
    );
    expect(DEFAULT_CONTEXT_POLICY_CONFIG.surfaces.interactive).toEqual(
      CONTEXT_COMPACT_PRESETS.native_default,
    );
    expect(DEFAULT_CONTEXT_POLICY_CONFIG.agentOverrides).toEqual({});
  });

  it('exports concise 4-slot HEADLESS_AUTO_COMPACT_INSTRUCTIONS under 160 chars', () => {
    expect(HEADLESS_AUTO_COMPACT_INSTRUCTIONS.length).toBeLessThan(160);
    expect(HEADLESS_AUTO_COMPACT_INSTRUCTIONS).toContain('红线');
    expect(HEADLESS_AUTO_COMPACT_INSTRUCTIONS).toContain('工作目录');
    expect(HEADLESS_AUTO_COMPACT_INSTRUCTIONS).toContain('已改文件路径');
    expect(HEADLESS_AUTO_COMPACT_INSTRUCTIONS).toContain('下一步');
  });
});

describe('Three-Tier Context Budget & Tool Native Mappings', () => {
  it('assigns exact capability tiers across all 7 managed agent sources', () => {
    expect(getAgentContextCapabilityTier('pi')).toBe('runtime_controllable');
    expect(getAgentContextCapabilityTier('codex')).toBe('native_config_managed');
    expect(getAgentContextCapabilityTier('claude-code')).toBe('native_config_managed');
    expect(getAgentContextCapabilityTier('claude')).toBe('native_config_managed');
    expect(getAgentContextCapabilityTier('antigravity')).toBe('observe_only');
    expect(getAgentContextCapabilityTier('workbuddy')).toBe('observe_only');
    expect(getAgentContextCapabilityTier('copilot')).toBe('observe_only');
    expect(getAgentContextCapabilityTier('dsh')).toBe('observe_only');
  });

  it('aligns Codex to 258,400 by default and prioritizes explicit probe windows', () => {
    expect(HARNESS_EFFECTIVE_WINDOW_DEFAULTS.codex).toMatchObject({
      capabilityTier: 'native_config_managed',
      defaultEffectiveWindowTokens: 258_400,
      safetyMarginTokens: 16_384,
      nativeAutoCompactTokens: 258_400,
    });

    const codexDefault = resolveContextBudget({
      agentSource: 'codex',
      executionSurface: 'interactive',
      model: 'gpt-5-codex',
    });
    expect(codexDefault.configuredCeiling).toBe(258_400);
    expect(codexDefault.displayWindowTokens).toBe(258_400);
    expect(codexDefault.nativeAutoCompactTokens).toBe(258_400);
    expect(codexDefault.effectiveAutoCompactTokens).toBe(258_400);
    expect(codexDefault.isVigilManagedAutoCompact).toBe(false);

    // Explicit models_cache / probed window (higher or lower) overrides default 258_400
    const codexHigher = resolveContextBudget({
      agentSource: 'codex',
      executionSurface: 'interactive',
      model: 'gpt-5-codex',
      harnessEffectiveWindow: 872_000,
    });
    expect(codexHigher.configuredCeiling).toBe(872_000);

    const codexLower = resolveContextBudget({
      agentSource: 'codex',
      executionSurface: 'interactive',
      model: 'gpt-5-codex',
      harnessEffectiveWindow: 128_000,
    });
    expect(codexLower.configuredCeiling).toBe(128_000);

    // Managed Codex balanced preset (0.75 * 258_400 = 193_800, within [120_000, 242_016])
    const managedPolicy: ContextPolicyConfig = {
      ...DEFAULT_CONTEXT_POLICY_CONFIG,
      agentOverrides: {
        codex: { syncExternalConfig: true, preset: 'balanced' },
      },
    };
    const codexManaged = resolveContextBudget({
      agentSource: 'codex',
      executionSurface: 'interactive',
      model: 'gpt-5-codex',
      policy: managedPolicy,
    });
    expect(codexManaged.effectiveAutoCompactTokens).toBe(193_800);
    expect(codexManaged.effectiveAutoCompactRatio).toBe(0.75);
    expect(codexManaged.isVigilManagedAutoCompact).toBe(true);
  });

  it('resolves Claude 200K / 1M ceilings and computeClaudeAutoCompactWindow cleanly', () => {
    expect(computeClaudeAutoCompactWindow(460_000, 1_000_000)).toBe(493_000);
    expect(computeClaudeAutoCompactWindow(460_000, 200_000)).toBe(200_000);
    expect(computeClaudeAutoCompactWindow(150_000, 200_000)).toBe(183_000);
    expect(computeClaudeAutoCompactWindow(90_000, 1_000_000)).toBe(160_000);

    const claude200k = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      model: 'claude-sonnet-4-6',
    });
    expect(claude200k.configuredCeiling).toBe(200_000);
    expect(claude200k.safetyMarginTokens).toBe(33_000);
    expect(claude200k.nativeAutoCompactTokens).toBe(167_000);
    expect(claude200k.effectiveAutoCompactTokens).toBe(167_000);

    const claude1m = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      model: 'claude-opus-4-6[1m]',
      policy: {
        ...DEFAULT_CONTEXT_POLICY_CONFIG,
        agentOverrides: {
          'claude-code': { syncExternalConfig: true, preset: 'balanced' },
        },
      },
    });
    expect(claude1m.configuredCeiling).toBe(1_000_000);
    expect(claude1m.nativeAutoCompactTokens).toBe(967_000);
    expect(claude1m.effectiveAutoCompactTokens).toBe(460_000);
    expect(computeClaudeAutoCompactWindow(claude1m.effectiveAutoCompactTokens!, claude1m.configuredCeiling)).toBe(
      493_000,
    );

    // Observed > 200K automatically lifts Claude 4.5/4.6 to 1M
    const claudeObserved1m = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      model: 'claude-sonnet-4-6',
      observedContextTokens: 245_000,
    });
    expect(claudeObserved1m.configuredCeiling).toBe(1_000_000);
  });

  it('resolves Pi 1M/460K headless defaults and prevents small-window bound inversion & negative reserve', () => {
    const piInteractive = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'interactive',
      modelPhysicalWindow: 1_000_000,
    });
    expect(piInteractive.capabilityTier).toBe('runtime_controllable');
    expect(piInteractive.nativeAutoCompactTokens).toBe(983_616);
    expect(piInteractive.effectiveAutoCompactTokens).toBe(983_616);
    expect(piInteractive.isVigilManagedAutoCompact).toBe(false);

    const piHeadless = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'headless_orchestrated',
      modelPhysicalWindow: 1_000_000,
    });
    expect(piHeadless.preset).toBe('balanced');
    expect(piHeadless.effectiveAutoCompactTokens).toBe(460_000);
    expect(piHeadless.effectiveAutoCompactRatio).toBe(0.46);
    expect(piHeadless.isVigilManagedAutoCompact).toBe(true);
    expect(computePiReserveTokens(1_000_000, piHeadless.effectiveAutoCompactTokens!)).toBe(540_000);

    // 128K small window: upperBound = 111_616 < 120_000 floor -> must clamp without inversion or negative reserve
    const pi128kHeadless = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'headless_orchestrated',
      modelPhysicalWindow: 128_000,
    });
    expect(pi128kHeadless.configuredCeiling).toBe(128_000);
    expect(pi128kHeadless.effectiveAutoCompactTokens).toBe(111_616);
    expect(pi128kHeadless.effectiveAutoCompactTokens!).toBeLessThanOrEqual(128_000 - 16_384);
    expect(computePiReserveTokens(128_000, pi128kHeadless.effectiveAutoCompactTokens!)).toBe(16_384);
    expect(computePiReserveTokens(128_000, 460_000)).toBe(16_384);
  });

  it('keeps observe_only agents un-managed and honors observedContextTokens >= displayWindowTokens', () => {
    const agy = resolveContextBudget({
      agentSource: 'antigravity',
      executionSurface: 'headless_orchestrated',
      modelPhysicalWindow: 1_000_000,
    });
    expect(agy.capabilityTier).toBe('observe_only');
    expect(agy.isVigilManagedAutoCompact).toBe(false);
    expect(agy.effectiveAutoCompactTokens).toBeUndefined();

    const overflowed = resolveContextBudget({
      agentSource: 'codex',
      executionSurface: 'interactive',
      model: 'gpt-5-codex',
      observedContextTokens: 270_000,
    });
    expect(overflowed.configuredCeiling).toBe(258_400);
    expect(overflowed.displayWindowTokens).toBe(270_000);
  });

  it('aligns wave-telemetry and SessionEngine Codex sessions to 258,400 unless explicit modelContextWindow is set', () => {
    expect(
      resolveEffectiveContextWindow({
        agentType: 'codex',
        model: 'gpt-5-codex',
        observedContextTokens: 129_200,
      }),
    ).toBe(258_400);

    expect(
      resolveEffectiveContextWindow({
        agentType: 'codex',
        model: 'gpt-5-codex',
        explicitWindow: 872_000,
        observedContextTokens: 129_200,
      }),
    ).toBe(872_000);

    const turn = makeTurn({
      telemetry: {
        inputTokens: 129_200,
        outputTokens: 1_000,
        totalTokens: 130_200,
        llmCalls: 1,
        latestContextTokens: 129_200,
        latestModel: 'gpt-5-codex',
      },
    });
    const waveTelemetry = buildWaveLiveTelemetry([turn], { agentType: 'codex' });
    expect(waveTelemetry?.contextWindowTokens).toBe(258_400);
    expect(waveTelemetry?.contextFillRatio).toBe(0.5);

    const engine = new SessionEngine();
    engine.appendAll([
      {
        id: 'm-codex',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-codex-258k',
        cwd: CWD,
        agentType: 'codex',
      },
      {
        id: 'p-codex',
        parentId: 'm-codex',
        ts: TS + 100,
        kind: 'user_prompt',
        text: 'Check Codex context window',
      },
      {
        id: 'a-codex-start',
        parentId: 'p-codex',
        ts: TS + 120,
        kind: 'action_started',
        callId: 'c-codex-1',
        tool: 'read_file',
        category: 'inspect',
        targetPath: 'src/index.ts',
      },
      {
        id: 'a-codex-end',
        parentId: 'a-codex-start',
        ts: TS + 150,
        kind: 'action_finished',
        callId: 'c-codex-1',
        tool: 'read_file',
        isError: false,
      },
      {
        id: 'n-codex',
        parentId: 'a-codex-end',
        ts: TS + 200,
        kind: 'assistant_note',
        text: 'Done',
        hasThinking: false,
        stopReason: 'stop',
        model: 'gpt-5-codex',
        outputTokens: 1_000,
        totalTokens: 130_200,
      },
    ]);
    const proj = engine.getProjection();
    expect(proj.hygieneTelemetry?.contextWindowTokens).toBe(258_400);
    expect(proj.hygieneTelemetry?.contextFillRatio).toBe(0.5);

    const workspaces = buildWorkspaceSummaries([
      {
        sessionId: 'sess-codex-258k',
        agentType: 'codex',
        cwd: CWD,
        projectName: 'agent-pulse',
        liveState: 'idle',
        lastActivityAt: TS + 200,
        headline: 'Done',
        projection: proj,
      },
    ]);
    expect(workspaces[0]?.waves[0]?.liveTelemetry?.contextWindowTokens).toBe(258_400);
    expect(workspaces[0]?.waves[0]?.liveTelemetry?.contextFillRatio).toBe(0.5);
  });

  it('builds consistent zero-jargon preset previews', () => {
    const previews = buildContextPolicyPresetPreviews({
      agentSource: 'codex',
      model: 'gpt-5-codex',
    });
    expect(previews.map((p) => p.preset)).toEqual([
      'native_default',
      'compact',
      'balanced',
      'spacious',
    ]);
    expect(previews.find((p) => p.preset === 'balanced')?.targetTokens).toBe(193_800);
    expect(previews.find((p) => p.preset === 'balanced')?.targetRatio).toBe(0.75);
  });
});

describe('Cross-Process 5-Gate Auto-Compact State Machine', () => {
  it('enforces Gate 1 lifecycle safety (allows only non-aborted agent_settled without error/inFlight)', () => {
    for (const phase of ['before_agent_start', 'agent_end', 'agent_before_settle', 'session_start']) {
      const decision = evaluateAutoCompactGate({
        sessionId: 's1',
        lifecyclePhase: phase,
        currentTokens: 500_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 5,
        nowMs: TS,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.skipReason).toBe('unsafe_lifecycle_phase');
    }

    expect(
      evaluateAutoCompactGate({
        sessionId: 's1',
        lifecyclePhase: 'agent_settled',
        aborted: true,
        currentTokens: 500_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 5,
        nowMs: TS,
      }).skipReason,
    ).toBe('unsafe_lifecycle_phase');

    expect(
      evaluateAutoCompactGate({
        sessionId: 's1',
        lifecyclePhase: 'agent_settled',
        stopReason: 'error',
        currentTokens: 500_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 5,
        nowMs: TS,
      }).skipReason,
    ).toBe('unsafe_lifecycle_phase');

    expect(
      evaluateAutoCompactGate({
        sessionId: 's1',
        lifecyclePhase: 'agent_settled',
        inFlight: true,
        currentTokens: 500_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 5,
        nowMs: TS,
      }).skipReason,
    ).toBe('unsafe_lifecycle_phase');

    expect(
      evaluateAutoCompactGate({
        sessionId: 's1',
        lifecyclePhase: 'agent_settled',
        aborted: false,
        stopReason: 'stop',
        inFlight: false,
        currentTokens: 460_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 5,
        nowMs: TS,
      }).allowed,
    ).toBe(true);
  });

  it('enforces Gate 2 net growth above lastTokensAfter and Gate 3 turn/time cooldown', () => {
    // Healthy high-yield compaction at turn 5 under 460K threshold: 500K -> 220K (56% reclaimed, < 0.8 * 460K)
    const s1 = recordAutoCompactAttempt({
      sessionId: 's-growth',
      outcome: 'succeeded',
      currentTurnIndex: 5,
      nowMs: TS,
      tokensBefore: 500_000,
      tokensAfter: 220_000,
      thresholdTokens: 460_000,
    });
    expect(s1.circuitState).toBe('cooldown');
    expect(s1.circuitBroken).toBe(false);

    // Even if user switches threshold down to 200K, Gate 2 enforces:
    // minGrowth = max(40_000, 0.15 * 200_000) = 40_000 -> required = 220K + 40K = 260K
    // At turn 9 (+4 turns) and +120s, currentTokens=240K >= threshold 200K, but < 260K -> blocked!
    const blockedGrowth = evaluateAutoCompactGate({
      sessionId: 's-growth',
      lifecyclePhase: 'agent_settled',
      currentTokens: 240_000,
      effectiveThresholdTokens: 200_000,
      currentTurnIndex: 9,
      nowMs: TS + 120_000,
      state: s1,
    });
    expect(blockedGrowth.allowed).toBe(false);
    expect(blockedGrowth.skipReason).toBe('insufficient_growth_since_last_compact');
    expect(blockedGrowth.requiredTokens).toBe(260_000);

    // At turn 7 (< 3 turns) even with 270K -> blocked by turn_or_time_cooldown
    const blockedTurnCooldown = evaluateAutoCompactGate({
      sessionId: 's-growth',
      lifecyclePhase: 'agent_settled',
      currentTokens: 270_000,
      effectiveThresholdTokens: 200_000,
      currentTurnIndex: 7,
      nowMs: TS + 120_000,
      state: s1,
    });
    expect(blockedTurnCooldown.allowed).toBe(false);
    expect(blockedTurnCooldown.skipReason).toBe('turn_or_time_cooldown');

    // At turn 8 (+3 turns) but only +30s -> blocked by time cooldown
    const blockedTimeCooldown = evaluateAutoCompactGate({
      sessionId: 's-growth',
      lifecyclePhase: 'agent_settled',
      currentTokens: 270_000,
      effectiveThresholdTokens: 200_000,
      currentTurnIndex: 8,
      nowMs: TS + 30_000,
      state: s1,
    });
    expect(blockedTimeCooldown.allowed).toBe(false);
    expect(blockedTimeCooldown.skipReason).toBe('turn_or_time_cooldown');

    // At turn 8 (+3 turns) and +60s with 260K -> allowed!
    const allowedAgain = evaluateAutoCompactGate({
      sessionId: 's-growth',
      lifecyclePhase: 'agent_settled',
      currentTokens: 260_000,
      effectiveThresholdTokens: 200_000,
      currentTurnIndex: 8,
      nowMs: TS + 60_000,
      state: s1,
    });
    expect(allowedAgain.allowed).toBe(true);
  });

  it('enforces Gate 4 low-yield 6-turn backoff and floor_saturated circuit breaker', () => {
    // Low yield #1: 300K -> 240K on 460K threshold (reclaimed 60K < 80K AND 20% < 25%, and 240K < 0.8 * 460K = 368K)
    const afterLowYield1 = recordAutoCompactAttempt({
      sessionId: 's-yield',
      outcome: 'succeeded',
      currentTurnIndex: 4,
      nowMs: TS,
      tokensBefore: 300_000,
      tokensAfter: 240_000,
      thresholdTokens: 460_000,
    });
    expect(afterLowYield1.circuitState).toBe('backoff');
    expect(afterLowYield1.circuitBroken).toBe(false);
    expect(afterLowYield1.backoffUntilTurn).toBe(10);

    const duringBackoff = evaluateAutoCompactGate({
      sessionId: 's-yield',
      lifecyclePhase: 'agent_settled',
      currentTokens: 500_000,
      effectiveThresholdTokens: 460_000,
      currentTurnIndex: 9,
      nowMs: TS + 120_000,
      state: afterLowYield1,
    });
    expect(duringBackoff.allowed).toBe(false);
    expect(duringBackoff.skipReason).toBe('backoff_active');

    // Low yield #2 at turn 10: 500K -> 430K (reclaimed 70K < 80K, 14% < 25%) -> circuit_broken!
    const afterLowYield2 = recordAutoCompactAttempt({
      sessionId: 's-yield',
      previousState: afterLowYield1,
      outcome: 'succeeded',
      currentTurnIndex: 10,
      nowMs: TS + 180_000,
      tokensBefore: 500_000,
      tokensAfter: 430_000,
      thresholdTokens: 460_000,
    });
    expect(afterLowYield2.circuitState).toBe('circuit_broken');
    expect(afterLowYield2.circuitReason).toBe('floor_saturated');
    expect(afterLowYield2.circuitBroken).toBe(true);

    const gatedAfterBreak = evaluateAutoCompactGate({
      sessionId: 's-yield',
      lifecyclePhase: 'agent_settled',
      currentTokens: 700_000,
      effectiveThresholdTokens: 460_000,
      currentTurnIndex: 20,
      nowMs: TS + 600_000,
      state: afterLowYield2,
    });
    expect(gatedAfterBreak.allowed).toBe(false);
    expect(gatedAfterBreak.skipReason).toBe('circuit_broken_floor_saturated');

    // Healthy high-yield compaction (33% reclaimed) stays in cooldown even if tokensAfter == 0.80 * threshold
    const healthyHighFloor = recordAutoCompactAttempt({
      sessionId: 's-healthy-high-floor',
      outcome: 'succeeded',
      currentTurnIndex: 6,
      nowMs: TS,
      tokensBefore: 550_000,
      tokensAfter: 368_000, // exactly 0.80 * 460_000, reclaimed 182K (33.1%)
      thresholdTokens: 460_000,
    });
    expect(healthyHighFloor.circuitState).toBe('cooldown');
    expect(healthyHighFloor.circuitBroken).toBe(false);

    // Single low-reclaim compaction (<30% reclaimed) where tokensAfter >= 0.80 * threshold immediately breaks circuit
    const immediateSaturation = recordAutoCompactAttempt({
      sessionId: 's-immediate-sat',
      outcome: 'succeeded',
      currentTurnIndex: 6,
      nowMs: TS,
      tokensBefore: 500_000,
      tokensAfter: 368_000, // exactly 0.80 * 460_000, reclaimed 132K (26.4% < 30%)
      thresholdTokens: 460_000,
    });
    expect(immediateSaturation.circuitState).toBe('circuit_broken');
    expect(immediateSaturation.circuitReason).toBe('floor_saturated');
  });

  it('enforces Gate 5 exponential failure backoff (2 -> 4 -> 8) and 3-failure circuit breaker', () => {
    const fail1 = recordAutoCompactAttempt({
      sessionId: 's-fail',
      outcome: 'failed',
      currentTurnIndex: 5,
      nowMs: TS,
      thresholdTokens: 460_000,
    });
    expect(fail1.circuitState).toBe('backoff');
    expect(fail1.backoffUntilTurn).toBe(7); // +2 turns

    expect(
      evaluateAutoCompactGate({
        sessionId: 's-fail',
        lifecyclePhase: 'agent_settled',
        currentTokens: 480_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 6,
        nowMs: TS + 90_000,
        state: fail1,
      }).skipReason,
    ).toBe('backoff_active');

    expect(
      evaluateAutoCompactGate({
        sessionId: 's-fail',
        lifecyclePhase: 'agent_settled',
        currentTokens: 480_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 7,
        nowMs: TS + 90_000,
        state: fail1,
      }).allowed,
    ).toBe(true);

    const fail2 = recordAutoCompactAttempt({
      sessionId: 's-fail',
      previousState: fail1,
      outcome: 'failed',
      currentTurnIndex: 7,
      nowMs: TS + 90_000,
      thresholdTokens: 460_000,
    });
    expect(fail2.circuitState).toBe('backoff');
    expect(fail2.backoffUntilTurn).toBe(11); // +4 turns

    expect(
      evaluateAutoCompactGate({
        sessionId: 's-fail',
        lifecyclePhase: 'agent_settled',
        currentTokens: 480_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 10,
        nowMs: TS + 200_000,
        state: fail2,
      }).skipReason,
    ).toBe('backoff_active');

    const fail3 = recordAutoCompactAttempt({
      sessionId: 's-fail',
      previousState: fail2,
      outcome: 'failed',
      currentTurnIndex: 11,
      nowMs: TS + 240_000,
      thresholdTokens: 460_000,
    });
    expect(fail3.circuitState).toBe('circuit_broken');
    expect(fail3.circuitReason).toBe('repeated_failure');
    expect(fail3.circuitBroken).toBe(true);

    expect(
      evaluateAutoCompactGate({
        sessionId: 's-fail',
        lifecyclePhase: 'agent_settled',
        currentTokens: 600_000,
        effectiveThresholdTokens: 460_000,
        currentTurnIndex: 30,
        nowMs: TS + 900_000,
        state: fail3,
      }).skipReason,
    ).toBe('circuit_broken_repeated_failure');
  });
});

describe('SSOT Synergy: CompactionFact.tokensAfter, session-hygiene & WorkWave', () => {
  it('immediately refreshes telemetry watermarks when CompactionFact.tokensAfter is present', () => {
    const compactFact: CompactionFact = {
      id: 'c1',
      parentId: 'n1',
      ts: TS + 300,
      kind: 'compaction',
      tokensBefore: 480_000,
      tokensAfter: 52_000,
      triggerSource: 'vigil_auto',
      thresholdTokens: 460_000,
      durationMs: 4_200,
      summarySnippet: 'preserved 4 slots',
    };
    const facts: FactEvent[] = [
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-compact-after',
        cwd: CWD,
        agentType: 'pi',
      },
      { id: 'u1', parentId: 'm1', ts: TS + 100, kind: 'user_prompt', text: 'Run task' },
      {
        id: 'n1',
        parentId: 'u1',
        ts: TS + 200,
        kind: 'assistant_note',
        text: 'Completed',
        hasThinking: false,
        stopReason: 'stop',
        model: 'catboss/catpaw-cli/glm-5.4',
        modelContextWindow: 1_000_000,
        outputTokens: 1_000,
        totalTokens: 481_000,
      },
      compactFact,
    ];

    const turnTel = aggregateTurnTelemetry(facts);
    expect(turnTel?.latestContextTokens).toBe(52_000);

    const hygieneTel = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn()],
      alerts: [],
    });
    expect(hygieneTel.compactionCount).toBe(1);
    expect(hygieneTel.latestContextTokens).toBe(52_000);
    expect(hygieneTel.postCompactionFloorTokens).toBe(52_000);
    expect(hygieneTel.lastPreCompactionTokens).toBe(480_000);
    expect(hygieneTel.compactionRetentionRatio).toBeCloseTo(52_000 / 480_000, 4);
  });

  it('scales DRIFT_MIN_CONTEXT_TOKENS with 1M contextBudget and avoids false P0 at 180K', () => {
    const budget1m = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'interactive',
      modelPhysicalWindow: 1_000_000,
    });
    const report180k = evaluateSessionHygiene({
      sessionId: 's-1m-180k-drift',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 180_000,
        contextWindowTokens: 1_000_000,
        sessionAgeHours: 0.5,
        turnCount: 4,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
      contextBudget: budget1m,
    });
    expect(report180k.level).toBe('healthy');
    expect(report180k.decision?.recommendedAction).toBe('none');
    expect(report180k.decision?.evidence.thresholds.urgentDriftTokens).toBe(650_000);

    // At 650K+ with error_loop, P0 triggers cleanly
    const report660k = evaluateSessionHygiene({
      sessionId: 's-1m-660k-drift',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 660_000,
        contextWindowTokens: 1_000_000,
        sessionAgeHours: 1.5,
        turnCount: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
      contextBudget: budget1m,
    });
    expect(report660k.level).toBe('rollover_recommended');
    expect(report660k.decision?.recommendedAction).toBe('new_session');
    expect(report660k.decision?.guidanceTier).toBe('urgent_rollover');
  });

  it('silences reversible P2 /compact with auto_compact_managed until safety ceiling', () => {
    const managed200kBudget = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      model: 'claude-sonnet-4-6',
      policy: {
        ...DEFAULT_CONTEXT_POLICY_CONFIG,
        agentOverrides: {
          'claude-code': { syncExternalConfig: true, preset: 'balanced' }, // 150_000
        },
      },
    });
    expect(managed200kBudget.isVigilManagedAutoCompact).toBe(true);
    expect(managed200kBudget.effectiveAutoCompactTokens).toBe(150_000);

    // Watermark 176K >= 85% (170K) -> normally P2, but < max(0.85*200K=170K, 150K+32K=182K) -> silenced!
    const silenced = evaluateSessionHygiene({
      sessionId: 's-managed-silent',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 176_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      contextBudget: managed200kBudget,
    });
    expect(silenced.level).toBe('healthy');
    expect(silenced.decision?.recommendedAction).toBe('none');
    expect(silenced.decision?.suppressedReason).toBe('auto_compact_managed');
    expect(silenced.decision?.surfaces.settledCardCallout).toBe(false);

    // Above max(170K, 182K) -> 185K escalates to P2 compact
    const escalated = evaluateSessionHygiene({
      sessionId: 's-managed-above',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 185_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      contextBudget: managed200kBudget,
    });
    expect(escalated.decision?.recommendedAction).toBe('compact');
    expect(escalated.decision?.surfaces.settledCardCallout).toBe(true);

    // When autoCompactStatus is circuitBroken, auto_compact_managed must NOT suppress P2
    const brokenStatus: SessionAutoCompactStatus = {
      sessionId: 's-managed-broken',
      circuitState: 'circuit_broken',
      circuitReason: 'repeated_failure',
      circuitBroken: true,
      attemptCount: 3,
      consecutiveLowYieldCount: 0,
      consecutiveFailureCount: 3,
      currentTurnIndex: 10,
      updatedAt: TS,
    };
    const fallbackManual = evaluateSessionHygiene({
      sessionId: 's-managed-broken',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 176_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      contextBudget: managed200kBudget,
      autoCompactStatus: brokenStatus,
    });
    expect(fallbackManual.decision?.recommendedAction).toBe('compact');
  });

  it('triggers budget-relative D2 rollover on 1M window while preserving Invariant 1 for clean floors', () => {
    const budget1mManaged = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'headless_orchestrated',
      modelPhysicalWindow: 1_000_000,
    });
    // W_ref = min(1_000_000, 460_000) = 460_000.
    // Floor = 310_000 (67.4% of W_ref >= 65%), retention = 310K / 400K = 77.5% >= 75%.
    const saturatedReport = evaluateSessionHygiene({
      sessionId: 's-1m-d2-budget',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 320_000,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 310_000,
        lastPreCompactionTokens: 400_000,
        sessionAgeHours: 3,
        turnCount: 20,
        turnCountAtLastCompaction: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      contextBudget: budget1mManaged,
    });
    expect(saturatedReport.level).toBe('rollover_recommended');
    expect(saturatedReport.decision?.recommendedAction).toBe('new_session');
    expect(saturatedReport.decision?.primaryReasonCode).toBe('compaction_floor_high');

    // Circuit broken floor_saturated upgrades to new_session immediately
    const circuitBrokenReport = evaluateSessionHygiene({
      sessionId: 's-1m-d2-broken',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 390_000,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 380_000,
        lastPreCompactionTokens: 470_000,
        sessionAgeHours: 3,
        turnCount: 20,
        turnCountAtLastCompaction: 20,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      contextBudget: budget1mManaged,
      autoCompactStatus: {
        sessionId: 's-1m-d2-broken',
        circuitState: 'circuit_broken',
        circuitReason: 'floor_saturated',
        circuitBroken: true,
        attemptCount: 2,
        consecutiveLowYieldCount: 2,
        consecutiveFailureCount: 0,
        currentTurnIndex: 20,
        updatedAt: TS,
      },
    });
    expect(circuitBrokenReport.decision?.recommendedAction).toBe('new_session');
    expect(circuitBrokenReport.decision?.primaryReasonCode).toBe('compaction_floor_high');

    // Invariant 1: 15 compactions with clean 50K floor NEVER triggers new_session
    const cleanMultiCompact = evaluateSessionHygiene({
      sessionId: 's-1m-clean-15',
      telemetry: {
        compactionCount: 15,
        latestContextTokens: 320_000,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 50_000,
        lastPreCompactionTokens: 460_000,
        sessionAgeHours: 6,
        turnCount: 60,
        turnCountAtLastCompaction: 52,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      contextBudget: budget1mManaged,
    });
    expect(cleanMultiCompact.decision?.recommendedAction).not.toBe('new_session');
  });

  it('attaches autoCompactReceipt to the matching WorkWave turn without leaking to newer turns', () => {
    const receipt = buildAutoCompactReceipt({
      triggerSource: 'vigil_auto',
      tokensBefore: 490_000,
      tokensAfter: 52_000,
      completedAt: TS + 15_000,
    });
    expect(receipt).toEqual({
      triggerSource: 'vigil_auto',
      tokensBefore: 490_000,
      tokensAfter: 52_000,
      reclaimedTokens: 438_000,
      reclaimedRatio: 0.8939,
      completedAt: TS + 15_000,
    });

    const turn1 = makeTurn({
      id: 'turn-1',
      turnIndex: 0,
      startedAt: TS,
      endedAt: TS + 10_000,
    });
    const turn2 = makeTurn({
      id: 'turn-2',
      turnIndex: 1,
      startedAt: TS + 600_000,
      endedAt: TS + 610_000,
    });

    const summaries = buildWorkspaceSummaries(
      [
        {
          sessionId: 'sess-wave-receipt',
          agentType: 'pi',
          cwd: CWD,
          projectName: 'agent-pulse',
          liveState: 'idle',
          lastActivityAt: TS + 610_000,
          headline: 'done',
          projection: {
            sessionId: 'sess-wave-receipt',
            agentType: 'pi',
            cwd: CWD,
            lifecycleState: 'idle',
            health: 'healthy',
            currentTurnPrompt: 't2',
            episodes: [],
            turns: [turn1, turn2],
            alerts: [],
            annotations: [],
            summary: {
              totalTurns: 2,
              totalFacts: 4,
              totalActions: 4,
              totalMutations: 2,
              totalVerifies: 2,
              verifyPassCount: 2,
              verifyFailCount: 0,
              probeCount: 0,
              errorCount: 0,
              compactionCount: 1,
              uniqueTouchedFiles: ['src/domain/context-policy.ts'],
              durationMs: 20_000,
              unverifiedMutationsRemaining: 0,
            },
            pendingL2Triggers: [],
          },
        },
      ],
      {
        autoCompactReceiptBySessionId: new Map([['sess-wave-receipt', receipt]]),
      },
    );

    const waves = summaries[0]?.waves ?? [];
    expect(waves).toHaveLength(2);
    // Newest turn (turn-2, startedAt TS + 600_000) must NOT receive turn-1's older receipt
    expect(waves[0]?.primaryTurnId).toBe('turn-2');
    expect(waves[0]?.autoCompactReceipt).toBeUndefined();
    expect(waves[1]?.primaryTurnId).toBe('turn-1');
    expect(waves[1]?.autoCompactReceipt).toEqual(receipt);
  });

  it('aggregates AutoCompactAuditSnapshot within windowDays with stable sort, limit, and error clipping', () => {
    const nowMs = TS + 20 * 86_400_000;
    const longError = 'E'.repeat(320);
    const records: AutoCompactAuditRecord[] = [
      {
        id: 'old-rec',
        ts: nowMs - 15 * 86_400_000,
        sessionId: 's-old',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'succeeded',
        tokensBefore: 480_000,
        tokensAfter: 120_000,
        durationMs: 9_000,
      },
      {
        id: 'ok-1',
        ts: nowMs - 2_000,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'succeeded',
        tokensBefore: 500_000,
        tokensAfter: 100_000,
        durationMs: 4_000,
      },
      {
        id: 'to-1',
        ts: nowMs - 1_000,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'timed_out',
        tokensBefore: 490_000,
        durationMs: 30_000,
        timedOut: true,
        errorMessage: longError,
      },
      {
        id: 'fail-a',
        ts: nowMs - 500,
        sessionId: 's-2',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'failed',
        durationMs: 2_000,
        errorMessage: 'boom',
      },
      {
        id: 'skip-a',
        ts: nowMs - 500,
        sessionId: 's-2',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'skipped',
        skipReason: 'turn_or_time_cooldown',
      },
      {
        id: 'cb-1',
        ts: nowMs - 100,
        sessionId: 's-3',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'circuit_broken',
        circuitState: 'circuit_broken',
        circuitReason: 'repeated_failure',
      },
    ];

    const fullSnap = buildAutoCompactAuditSnapshot(records, { nowMs, windowDays: 14, limit: 80 });
    expect(fullSnap.schemaVersion).toBe(1);
    expect(fullSnap.generatedAt).toBe(nowMs);
    expect(fullSnap.windowDays).toBe(14);
    expect(fullSnap.summary).toEqual({
      windowDays: 14,
      totalTriggered: 3,
      succeededCount: 1,
      failedCount: 1,
      timedOutCount: 1,
      skippedCount: 1,
      circuitBrokenCount: 1,
      totalReclaimedTokens: 400_000,
      averageReclaimedRatio: 0.8,
      averageDurationMs: 12_000,
      lastAttemptAt: nowMs - 500,
    });
    expect(fullSnap.records.map((r) => r.id)).toEqual([
      'cb-1',
      'fail-a',
      'skip-a',
      'to-1',
      'ok-1',
    ]);
    const okRec = fullSnap.records.find((r) => r.id === 'ok-1')!;
    expect(okRec.reclaimedTokens).toBe(400_000);
    expect(okRec.reclaimedRatio).toBe(0.8);
    const timedOutRec = fullSnap.records.find((r) => r.id === 'to-1')!;
    expect(timedOutRec.errorMessage).toBe(clipAutoCompactErrorMessage(longError));
    expect(timedOutRec.errorMessage?.length).toBe(240);

    const limitedSnap = buildAutoCompactAuditSnapshot(records, { nowMs, windowDays: 14, limit: 2 });
    expect(limitedSnap.records.map((r) => r.id)).toEqual(['cb-1', 'fail-a']);
    expect(limitedSnap.summary.totalTriggered).toBe(3);
  });

  it('populates WorkWave.referencedRepoRoots deduped and order-preserved without gitTruthByCwd', () => {
    const turn = makeTurn({
      id: 'turn-ext',
      turnIndex: 0,
      startedAt: TS,
      endedAt: TS + 5_000,
      referencedRepos: [
        { repoDir: '/Users/dev/repo-b', hasWriteCommand: false },
        { repoDir: '/Users/dev/repo-a', hasWriteCommand: true },
        { repoDir: '/Users/dev/repo-b', hasWriteCommand: true },
        { repoDir: CWD, hasWriteCommand: true },
      ],
    });
    const summaries = buildWorkspaceSummaries([
      {
        sessionId: 'sess-ext-repos',
        agentType: 'pi',
        cwd: CWD,
        projectName: 'agent-pulse',
        liveState: 'idle',
        lastActivityAt: TS + 5_000,
        headline: 'multi-repo',
        projection: {
          sessionId: 'sess-ext-repos',
          agentType: 'pi',
          cwd: CWD,
          lifecycleState: 'idle',
          health: 'healthy',
          currentTurnPrompt: 'multi-repo',
          episodes: [],
          turns: [turn],
          alerts: [],
          annotations: [],
          summary: {
            totalTurns: 1,
            totalFacts: 2,
            totalActions: 2,
            totalMutations: 1,
            totalVerifies: 0,
            verifyPassCount: 0,
            verifyFailCount: 0,
            probeCount: 0,
            errorCount: 0,
            compactionCount: 0,
            uniqueTouchedFiles: [],
            durationMs: 5_000,
            unverifiedMutationsRemaining: 1,
          },
          pendingL2Triggers: [],
        },
      },
    ]);
    expect(summaries[0]?.waves[0]?.referencedRepoRoots).toEqual([
      '/Users/dev/repo-b',
      '/Users/dev/repo-a',
    ]);
  });

  it('excludes read-only external repos with no discovered changes from WorkWave.referencedRepoRoots', () => {
    const readonlyRepo = '/Users/dev/readonly-repo';
    const turn = makeTurn({
      id: 'turn-readonly',
      turnIndex: 0,
      startedAt: TS,
      endedAt: TS + 5_000,
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      referencedRepos: [{ repoDir: readonlyRepo, hasWriteCommand: false }],
    });
    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [
        readonlyRepo,
        {
          latest: {
            cwd: readonlyRepo,
            isGitRepo: true,
            headCommit: 'abc123',
            modifiedFiles: [],
            untrackedFiles: [],
            fileDeltas: [],
            capturedAt: TS + 5_000,
          },
        },
      ],
    ]);
    const summaries = buildWorkspaceSummaries(
      [
        {
          sessionId: 'sess-readonly-ext',
          agentType: 'pi',
          cwd: CWD,
          projectName: 'agent-pulse',
          liveState: 'idle',
          lastActivityAt: TS + 5_000,
          headline: 'TRA-2149 readonly lookup',
          projection: {
            sessionId: 'sess-readonly-ext',
            agentType: 'pi',
            cwd: CWD,
            lifecycleState: 'idle',
            health: 'healthy',
            currentTurnPrompt: 'TRA-2149 readonly lookup',
            episodes: [],
            turns: [turn],
            alerts: [],
            annotations: [],
            summary: {
              totalTurns: 1,
              totalFacts: 2,
              totalActions: 2,
              totalMutations: 0,
              totalVerifies: 0,
              verifyPassCount: 0,
              verifyFailCount: 0,
              probeCount: 0,
              errorCount: 0,
              compactionCount: 0,
              uniqueTouchedFiles: [],
              durationMs: 5_000,
              unverifiedMutationsRemaining: 0,
            },
            pendingL2Triggers: [],
          },
        },
      ],
      { gitTruthByCwd },
    );
    expect(summaries[0]?.waves[0]?.referencedRepoRoots).toBeUndefined();
  });

  it('excludes write-command external repos proven clean against the wave baseline', () => {
    const cleanRepo = '/Users/dev/clean-write-repo';
    const turn = makeTurn({
      id: 'turn-clean-write',
      turnIndex: 0,
      startedAt: TS,
      endedAt: TS + 5_000,
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      referencedRepos: [{ repoDir: cleanRepo, hasWriteCommand: true }],
    });
    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [
        cleanRepo,
        {
          baselineWaveKey: 'turn-clean-write',
          baseline: {
            cwd: cleanRepo,
            isGitRepo: true,
            headCommit: 'deadbeef',
            modifiedFiles: [],
            untrackedFiles: [],
            fileDeltas: [],
            capturedAt: TS,
          },
          latest: {
            cwd: cleanRepo,
            isGitRepo: true,
            headCommit: 'deadbeef',
            modifiedFiles: [],
            untrackedFiles: [],
            fileDeltas: [],
            capturedAt: TS + 5_000,
          },
        },
      ],
    ]);
    const summaries = buildWorkspaceSummaries(
      [
        {
          sessionId: 'sess-clean-write',
          agentType: 'pi',
          cwd: CWD,
          projectName: 'agent-pulse',
          liveState: 'idle',
          lastActivityAt: TS + 5_000,
          headline: 'clean write repo',
          projection: {
            sessionId: 'sess-clean-write',
            agentType: 'pi',
            cwd: CWD,
            lifecycleState: 'idle',
            health: 'healthy',
            currentTurnPrompt: 'clean write repo',
            episodes: [],
            turns: [turn],
            alerts: [],
            annotations: [],
            summary: {
              totalTurns: 1,
              totalFacts: 2,
              totalActions: 2,
              totalMutations: 0,
              totalVerifies: 0,
              verifyPassCount: 0,
              verifyFailCount: 0,
              probeCount: 0,
              errorCount: 0,
              compactionCount: 0,
              uniqueTouchedFiles: [],
              durationMs: 5_000,
              unverifiedMutationsRemaining: 0,
            },
            pendingL2Triggers: [],
          },
        },
      ],
      { gitTruthByCwd },
    );
    expect(summaries[0]?.waves[0]?.referencedRepoRoots).toBeUndefined();
  });

  it('includes read-only external repos when gitTruthByCwd discovers a real dirty change', () => {
    const dirtyRepo = '/Users/dev/dirty-readonly-repo';
    const turn = makeTurn({
      id: 'turn-dirty-readonly',
      turnIndex: 0,
      startedAt: TS,
      endedAt: TS + 5_000,
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      referencedRepos: [{ repoDir: dirtyRepo, hasWriteCommand: false }],
    });
    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [
        dirtyRepo,
        {
          baselineWaveKey: 'turn-dirty-readonly',
          baseline: {
            cwd: dirtyRepo,
            isGitRepo: true,
            headCommit: 'aaa111',
            modifiedFiles: [],
            untrackedFiles: [],
            fileDeltas: [],
            capturedAt: TS,
          },
          latest: {
            cwd: dirtyRepo,
            isGitRepo: true,
            headCommit: 'aaa111',
            modifiedFiles: ['src/feature.ts'],
            untrackedFiles: [],
            fileDeltas: [
              {
                path: 'src/feature.ts',
                status: 'modified',
                addedLines: 4,
                removedLines: 1,
              },
            ],
            capturedAt: TS + 5_000,
          },
        },
      ],
    ]);
    const summaries = buildWorkspaceSummaries(
      [
        {
          sessionId: 'sess-dirty-readonly',
          agentType: 'pi',
          cwd: CWD,
          projectName: 'agent-pulse',
          liveState: 'idle',
          lastActivityAt: TS + 5_000,
          headline: 'dirty readonly repo',
          projection: {
            sessionId: 'sess-dirty-readonly',
            agentType: 'pi',
            cwd: CWD,
            lifecycleState: 'idle',
            health: 'healthy',
            currentTurnPrompt: 'dirty readonly repo',
            episodes: [],
            turns: [turn],
            alerts: [],
            annotations: [],
            summary: {
              totalTurns: 1,
              totalFacts: 2,
              totalActions: 2,
              totalMutations: 0,
              totalVerifies: 0,
              verifyPassCount: 0,
              verifyFailCount: 0,
              probeCount: 0,
              errorCount: 0,
              compactionCount: 0,
              uniqueTouchedFiles: [],
              durationMs: 5_000,
              unverifiedMutationsRemaining: 0,
            },
            pendingL2Triggers: [],
          },
        },
      ],
      { gitTruthByCwd },
    );
    expect(summaries[0]?.waves[0]?.referencedRepoRoots).toEqual([dirtyRepo]);
    expect(summaries[0]?.waves[0]?.codeChanges?.map((c) => c.path)).toContain(
      `${dirtyRepo}/src/feature.ts`,
    );
  });
});
