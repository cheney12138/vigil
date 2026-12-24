import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SESSION_HYGIENE_THRESHOLDS,
  SessionEngine,
  buildWorkspaceSummaries,
  evaluateSessionHygiene,
  extractSessionHygieneTelemetry,
  formatCompactBytes,
} from '../../src/domain/index.js';
import type {
  FactEvent,
  RuleAlert,
  SessionDiskFootprint,
  SessionProjection,
  SessionSummary,
  TurnProjection,
} from '../../src/domain/types.js';
import type { WorkWaveSessionInput } from '../../src/domain/work-wave.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/vigil';
const MB = 1024 * 1024;
const GB = 1024 * MB;

const EMPTY_SUMMARY: SessionSummary = {
  totalTurns: 0,
  totalFacts: 0,
  totalActions: 0,
  totalMutations: 0,
  totalVerifies: 0,
  verifyPassCount: 0,
  verifyFailCount: 0,
  probeCount: 0,
  errorCount: 0,
  compactionCount: 0,
  uniqueTouchedFiles: [],
  durationMs: 0,
  unverifiedMutationsRemaining: 0,
};

function makeTurn(turnIndex: number, overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: `turn-${turnIndex}`,
    turnIndex,
    userPrompt: `Turn ${turnIndex}`,
    startedAt: TS + turnIndex * 10_000,
    endedAt: TS + turnIndex * 10_000 + 5_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: [`ep-${turnIndex}`],
    representativeEpisodeId: `ep-${turnIndex}`,
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: ['src/a.ts'],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: `hash-${turnIndex}`,
    ...overrides,
  };
}

function makeAlert(overrides: Partial<RuleAlert> = {}): RuleAlert {
  return {
    id: 'alert-1',
    code: 'error_loop',
    severity: 'watch',
    episodeId: 'ep-1',
    title: 'Error loop',
    detail: 'Repeated failing command',
    factIds: ['f-1'],
    metricValue: 4,
    threshold: 3,
    detectedAt: TS + 1_000,
    ...overrides,
  };
}

function makeFootprint(overrides: Partial<SessionDiskFootprint> = {}): SessionDiskFootprint {
  return {
    sessionFileBytes: 12 * MB,
    artifactDirBytes: 8 * MB,
    tempFileCount: 0,
    tempFileBytes: 0,
    totalBytes: 20 * MB,
    trashablePaths: [],
    measuredAt: TS + 60_000,
    ...overrides,
  };
}

function makeProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    lifecycleState: 'idle',
    health: 'healthy',
    currentTurnPrompt: '',
    episodes: [],
    turns: [],
    alerts: [],
    annotations: [],
    summary: EMPTY_SUMMARY,
    pendingL2Triggers: [],
    ...overrides,
  };
}

function makeWaveSession(overrides: Partial<WorkWaveSessionInput> = {}): WorkWaveSessionInput {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    projectName: 'vigil',
    liveState: 'idle',
    lastActivityAt: TS + 60_000,
    headline: '空闲',
    projection: makeProjection(),
    ...overrides,
  };
}

describe('formatCompactBytes', () => {
  it('formats bytes, KB, MB, and GB cleanly', () => {
    expect(formatCompactBytes(0)).toBe('0 B');
    expect(formatCompactBytes(-100)).toBe('0 B');
    expect(formatCompactBytes(512)).toBe('512 B');
    expect(formatCompactBytes(820 * 1024)).toBe('820 KB');
    expect(formatCompactBytes(46 * MB)).toBe('46 MB');
    expect(formatCompactBytes(1.5 * MB)).toBe('1.5 MB');
    expect(formatCompactBytes(1.2 * GB)).toBe('1.2 GB');
  });
});

describe('extractSessionHygieneTelemetry', () => {
  it('handles empty facts gracefully', () => {
    const telemetry = extractSessionHygieneTelemetry({
      facts: [],
      turns: [],
      alerts: [],
    });

    expect(telemetry).toEqual({
      compactionCount: 0,
      sessionAgeHours: 0,
      turnCount: 0,
      latencySampleCount: 0,
      hasMemoryDriftAlert: false,
    });
  });

  it('tracks compaction count, post-compaction floor, context fill ratio, and session age', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-1',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 1_000,
        kind: 'assistant_note',
        text: 'Step 1',
        hasThinking: false,
        model: 'claude-sonnet-4-5',
        outputTokens: 2_000,
        totalTokens: 162_000,
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 60_000,
        kind: 'compaction',
        tokensBefore: 160_000,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 65_000,
        kind: 'assistant_note',
        text: 'After compaction 1',
        hasThinking: false,
        model: 'claude-sonnet-4-5',
        outputTokens: 1_000,
        totalTokens: 91_000,
      },
      {
        id: 'f5',
        parentId: 'f4',
        ts: TS + 120_000,
        kind: 'assistant_note',
        text: 'Grew again',
        hasThinking: false,
        model: 'claude-sonnet-4-5',
        outputTokens: 1_500,
        totalTokens: 151_500,
      },
      {
        id: 'f6',
        parentId: 'f5',
        ts: TS + 180_000,
        kind: 'compaction',
        tokensBefore: 150_000,
      },
    ];

    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0), makeTurn(1)],
      alerts: [],
      nowMs: TS + 1_800_000,
    });

    expect(telemetry.compactionCount).toBe(2);
    expect(telemetry.latestContextTokens).toBeUndefined();
    expect(telemetry.contextFillRatio).toBeUndefined();
    expect(telemetry.postCompactionFloorTokens).toBe(90_000);
    expect(telemetry.contextWindowTokens).toBe(200_000);
    expect(telemetry.postCompactionFloorRatio).toBe(0.45);
    expect(telemetry.sessionAgeHours).toBe(0.5);
    expect(telemetry.turnCount).toBe(2);
    expect(telemetry.latencySampleCount).toBe(0);
    expect(telemetry.model).toBe('claude-sonnet-4-5');
  });

  it('ignores stopReason="error" assistant_note steps when tracking context watermark and post-compaction floor', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-err',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 10_000,
        kind: 'compaction',
        tokensBefore: 160_000,
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 12_000,
        kind: 'assistant_note',
        text: 'API aborted',
        hasThinking: false,
        stopReason: 'error',
        model: 'claude-sonnet-4-6',
        outputTokens: 10,
        totalTokens: 310,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 20_000,
        kind: 'assistant_note',
        text: 'Recovered',
        hasThinking: false,
        stopReason: 'stop',
        outputTokens: 1_000,
        totalTokens: 81_000,
      },
      {
        id: 'f5',
        parentId: 'f4',
        ts: TS + 30_000,
        kind: 'assistant_note',
        text: 'Another aborted error',
        hasThinking: false,
        stopReason: 'error',
        outputTokens: 0,
        totalTokens: 300,
      },
    ];

    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(telemetry.model).toBe('claude-sonnet-4-6');
    expect(telemetry.postCompactionFloorTokens).toBe(80_000);
    expect(telemetry.postCompactionFloorRatio).toBe(0.4);
    expect(telemetry.latestContextTokens).toBe(80_000);
    expect(telemetry.contextFillRatio).toBe(0.4);
  });

  it('filters lightweight checkpoints below min(40k, 20% window) while counting real pressure compactions', () => {
    const facts: FactEvent[] = [
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-ckpt',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        id: 'n1',
        parentId: 'm1',
        ts: TS + 1_000,
        kind: 'assistant_note',
        text: 'Initial',
        hasThinking: false,
        model: 'claude-sonnet-4-6',
        outputTokens: 1_000,
        totalTokens: 31_000,
      },
      // Lightweight checkpoint (< 40_000 for 200K window) -> ignored
      {
        id: 'c-light',
        parentId: 'n1',
        ts: TS + 2_000,
        kind: 'compaction',
        tokensBefore: 30_000,
      },
      {
        id: 'n2',
        parentId: 'c-light',
        ts: TS + 3_000,
        kind: 'assistant_note',
        text: 'Continued',
        hasThinking: false,
        model: 'claude-sonnet-4-6[1m]',
        outputTokens: 1_000,
        totalTokens: 39_000,
      },
      // 1M window: min(40_000, 200_000) = 40_000 -> 38_000 is still lightweight
      {
        id: 'c-light-1m',
        parentId: 'n2',
        ts: TS + 4_000,
        kind: 'compaction',
        tokensBefore: 38_000,
      },
      // Real pressure compaction (>= 40_000) -> counted
      {
        id: 'c-real',
        parentId: 'c-light-1m',
        ts: TS + 5_000,
        kind: 'compaction',
        tokensBefore: 165_000,
      },
      {
        id: 'n3',
        parentId: 'c-real',
        ts: TS + 6_000,
        kind: 'assistant_note',
        text: 'Post real compaction',
        hasThinking: false,
        outputTokens: 1_000,
        totalTokens: 201_000,
      },
    ];

    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(telemetry.compactionCount).toBe(1);
    expect(telemetry.contextWindowTokens).toBe(1_000_000);
    expect(telemetry.postCompactionFloorTokens).toBe(200_000);
    expect(telemetry.postCompactionFloorRatio).toBe(0.2);
  });

  it('tracks current-turn unresolved error_loop only and completely excludes duplicate_read', () => {
    const turn0 = makeTurn(0, { startedAt: TS + 10_000, endedAt: TS + 20_000 });
    const turn1 = makeTurn(1, { startedAt: TS + 30_000, endedAt: TS + 40_000 });

    // duplicate_read alone must never set hasMemoryDriftAlert
    const dupOnly = extractSessionHygieneTelemetry({
      facts: [],
      turns: [turn0, turn1],
      alerts: [
        makeAlert({ code: 'duplicate_read', resolved: false, detectedAt: TS + 35_000 }),
      ],
    });
    expect(dupOnly.hasMemoryDriftAlert).toBe(false);

    // Historical turn error_loop (< turn1.startedAt) must be ignored
    const oldTurnError = extractSessionHygieneTelemetry({
      facts: [],
      turns: [turn0, turn1],
      alerts: [
        makeAlert({ code: 'error_loop', resolved: false, detectedAt: TS + 15_000 }),
      ],
    });
    expect(oldTurnError.hasMemoryDriftAlert).toBe(false);

    // Pre-compaction error_loop in same turn must be ignored
    const preCompaction = extractSessionHygieneTelemetry({
      facts: [
        {
          id: 'c1',
          parentId: null,
          ts: TS + 34_000,
          kind: 'compaction',
          tokensBefore: 160_000,
        },
      ],
      turns: [turn0, turn1],
      alerts: [
        makeAlert({ code: 'error_loop', resolved: false, detectedAt: TS + 32_000 }),
      ],
    });
    expect(preCompaction.hasMemoryDriftAlert).toBe(false);

    // Current-turn post-compaction unresolved error_loop sets true
    const currentTurnError = extractSessionHygieneTelemetry({
      facts: [
        {
          id: 'c1',
          parentId: null,
          ts: TS + 34_000,
          kind: 'compaction',
          tokensBefore: 160_000,
        },
      ],
      turns: [turn0, turn1],
      alerts: [
        makeAlert({ code: 'error_loop', resolved: false, detectedAt: TS + 35_000 }),
      ],
    });
    expect(currentTurnError.hasMemoryDriftAlert).toBe(true);

    // Resolved error_loop is ignored
    const resolvedError = extractSessionHygieneTelemetry({
      facts: [],
      turns: [turn1],
      alerts: [
        makeAlert({ code: 'error_loop', resolved: true, detectedAt: TS + 35_000 }),
      ],
    });
    expect(resolvedError.hasMemoryDriftAlert).toBe(false);
  });

  it('resolves Gemini 4 Neon High and [1m] variants to 1M context window', () => {
    const facts: FactEvent[] = [
      {
        id: 'm-neon',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-neon',
        cwd: CWD,
        agentType: 'antigravity',
      },
      {
        id: 'n-neon',
        parentId: 'm-neon',
        ts: TS + 5_000,
        kind: 'assistant_note',
        text: 'Working on it',
        hasThinking: false,
        model: 'Gemini 4 Neon High',
        outputTokens: 500,
        totalTokens: 732_500,
      },
    ];

    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(telemetry.model).toBe('Gemini 4 Neon High');
    expect(telemetry.contextWindowTokens).toBe(1_000_000);
    expect(telemetry.latestContextTokens).toBe(732_000);
    expect(telemetry.contextFillRatio).toBe(0.732);
  });

  it('prefers explicit fact.modelContextWindow over lookupModelSpec fallback', () => {
    const telemetry = extractSessionHygieneTelemetry({
      facts: [
        {
          id: 'm1',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'sess-win',
          cwd: CWD,
          agentType: 'codex',
        },
        {
          id: 'n1',
          parentId: 'm1',
          ts: TS + 5_000,
          kind: 'assistant_note',
          text: 'Step',
          hasThinking: false,
          model: 'claude-sonnet-4-6',
          modelContextWindow: 128_000,
          outputTokens: 400,
          totalTokens: 64_400,
        },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(telemetry.contextWindowTokens).toBe(128_000);
    expect(telemetry.latestContextTokens).toBe(64_000);
    expect(telemetry.contextFillRatio).toBe(0.5);
  });

  it('counts active-window images from user_prompt and image read actions and resets on real compaction', () => {
    const telemetryBefore = extractSessionHygieneTelemetry({
      facts: [
        {
          id: 'm1',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'sess-img',
          cwd: CWD,
          agentType: 'pi',
        },
        {
          id: 'u1',
          parentId: 'm1',
          ts: TS + 1_000,
          kind: 'user_prompt',
          text: 'Inspect screenshots',
          imageCount: 3,
        },
        {
          id: 'a1',
          parentId: 'u1',
          ts: TS + 2_000,
          kind: 'action_started',
          callId: 'c1',
          tool: 'read_file',
          category: 'inspect',
          targetPath: '/tmp/ui/screen1.PNG',
        },
        {
          id: 'a2',
          parentId: 'a1',
          ts: TS + 3_000,
          kind: 'action_started',
          callId: 'c2',
          tool: 'view_file',
          category: 'inspect',
          targetPath: '/tmp/ui/screen2.webp',
        },
        {
          id: 'a3',
          parentId: 'a2',
          ts: TS + 4_000,
          kind: 'action_started',
          callId: 'c3',
          tool: 'read_file',
          category: 'inspect',
          targetPath: 'src/index.ts',
        },
        // Lightweight checkpoint should NOT reset image count
        {
          id: 'c-light',
          parentId: 'a3',
          ts: TS + 5_000,
          kind: 'compaction',
          tokensBefore: 20_000,
        },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });
    expect(telemetryBefore.activeWindowImageCount).toBe(5);

    const telemetryAfter = extractSessionHygieneTelemetry({
      facts: [
        {
          id: 'm1',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'sess-img-reset',
          cwd: CWD,
          agentType: 'pi',
        },
        {
          id: 'u1',
          parentId: 'm1',
          ts: TS + 1_000,
          kind: 'user_prompt',
          text: 'Inspect 6 images',
          imageCount: 6,
        },
        {
          id: 'c-real',
          parentId: 'u1',
          ts: TS + 10_000,
          kind: 'compaction',
          tokensBefore: 160_000,
        },
        {
          id: 'a-post',
          parentId: 'c-real',
          ts: TS + 15_000,
          kind: 'action_started',
          callId: 'c-post',
          tool: 'read_file',
          category: 'inspect',
          targetPath: '/tmp/after.heic',
        },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });
    expect(telemetryAfter.activeWindowImageCount).toBe(1);
  });

  it('tracks live-transcript cache thrashing while filtering cold-start steps after session_meta, compaction, model change, and >10m idle gaps', () => {
    // Reproduces live transcript: cold start + 3 warm thrashing steps (260K / 283K / 326K uncached, 0-8% hit)
    const thrashing = extractSessionHygieneTelemetry({
      facts: [
        {
          id: 'm1',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'sess-cache-thrash',
          cwd: CWD,
          agentType: 'claude',
        },
        // 1st step right after session_meta -> cold start filtered out
        {
          id: 'n0',
          parentId: 'm1',
          ts: TS + 2_000,
          kind: 'assistant_note',
          text: 'Cold start',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 200_000,
          cacheReadTokens: 0,
          outputTokens: 500,
          totalTokens: 200_500,
        },
        {
          id: 'n1',
          parentId: 'n0',
          ts: TS + 15_000,
          kind: 'assistant_note',
          text: 'Warm step 1',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 260_000,
          cacheReadTokens: 20_000,
          outputTokens: 500,
          totalTokens: 280_500,
        },
        {
          id: 'n2',
          parentId: 'n1',
          ts: TS + 30_000,
          kind: 'assistant_note',
          text: 'Warm step 2',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 283_000,
          cacheReadTokens: 15_000,
          outputTokens: 500,
          totalTokens: 298_500,
        },
        {
          id: 'n3',
          parentId: 'n2',
          ts: TS + 45_000,
          kind: 'assistant_note',
          text: 'Warm step 3',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 326_000,
          cacheReadTokens: 0,
          outputTokens: 500,
          totalTokens: 326_500,
        },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(thrashing.cacheMissStreak).toBe(3);
    expect(thrashing.recentUncachedTokens).toBe(260_000 + 283_000 + 326_000);
    expect(thrashing.recentCacheHitRatio).toBeLessThan(0.10);

    // Cold-start after compaction and after >10m idle gap must NOT trigger cacheMissStreak
    const coldOnly = extractSessionHygieneTelemetry({
      facts: [
        {
          id: 'm1',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'sess-cold',
          cwd: CWD,
          agentType: 'claude',
        },
        {
          id: 'n0',
          parentId: 'm1',
          ts: TS + 1_000,
          kind: 'assistant_note',
          text: 'Initial cold',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 150_000,
          cacheReadTokens: 0,
        },
        {
          id: 'n1',
          parentId: 'n0',
          ts: TS + 10_000,
          kind: 'assistant_note',
          text: 'Warm hit',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 5_000,
          cacheReadTokens: 150_000,
        },
        // 15 minute idle gap -> TTL expired -> cold start filtered
        {
          id: 'n2',
          parentId: 'n1',
          ts: TS + 10_000 + 15 * 60_000,
          kind: 'assistant_note',
          text: 'Post idle cold miss',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 160_000,
          cacheReadTokens: 0,
        },
        // Compaction + 1st post-compaction step -> cold start filtered
        {
          id: 'c1',
          parentId: 'n2',
          ts: TS + 20 * 60_000,
          kind: 'compaction',
          tokensBefore: 170_000,
        },
        {
          id: 'n3',
          parentId: 'c1',
          ts: TS + 20 * 60_000 + 5_000,
          kind: 'assistant_note',
          text: 'Post compaction cold miss',
          hasThinking: false,
          model: 'claude-opus-4',
          uncachedInputTokens: 90_000,
          cacheReadTokens: 0,
        },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(coldOnly.cacheMissStreak).toBeUndefined();
    expect(coldOnly.recentUncachedTokens).toBeUndefined();
  });

  it('computes token-normalized prefill latency while excluding tool execution, high-output 83s steps, and waiting_user gaps', () => {
    const facts: FactEvent[] = [
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-lat',
        cwd: CWD,
        agentType: 'pi',
      },
    ];
    let t = TS + 1_000;
    // 4 early fast steps (~2_000ms prefill)
    for (let i = 0; i < 4; i += 1) {
      facts.push({
        id: `u-early-${i}`,
        parentId: 'm1',
        ts: t,
        kind: 'user_prompt',
        text: `Early ${i}`,
      });
      t += 2_500;
      facts.push({
        id: `n-early-${i}`,
        parentId: `u-early-${i}`,
        ts: t,
        kind: 'assistant_note',
        text: 'ok',
        hasThinking: false,
        model: 'claude-sonnet-4-6',
        outputTokens: 75, // 500ms output at 150 tok/s -> 2000ms effective prefill
      });
      t += 1_000;
    }
    // High-output outlier step (83s with 11,693 outputTokens) -> MUST be ignored!
    facts.push({
      id: 'u-huge',
      parentId: 'm1',
      ts: t,
      kind: 'user_prompt',
      text: 'Write huge file',
    });
    t += 83_000;
    facts.push({
      id: 'n-huge',
      parentId: 'u-huge',
      ts: t,
      kind: 'assistant_note',
      text: 'Huge output',
      hasThinking: false,
      model: 'claude-sonnet-4-6',
      outputTokens: 11_693,
    });
    t += 1_000;
    // Tool execution overlap -> bash runs 45s, then 16s prefill after action_finished
    for (let i = 0; i < 4; i += 1) {
      facts.push({
        id: `as-${i}`,
        parentId: 'm1',
        ts: t,
        kind: 'action_started',
        callId: `call-${i}`,
        tool: 'run_command',
        category: 'verify',
      });
      t += 45_000;
      facts.push({
        id: `af-${i}`,
        parentId: `as-${i}`,
        ts: t,
        kind: 'action_finished',
        callId: `call-${i}`,
        tool: 'run_command',
        isError: false,
      });
      t += 16_500;
      facts.push({
        id: `n-late-${i}`,
        parentId: `af-${i}`,
        ts: t,
        kind: 'assistant_note',
        text: 'Analyzed tool output',
        hasThinking: false,
        model: 'claude-sonnet-4-6',
        outputTokens: 75, // 500ms output at 150 tok/s -> 16000ms effective prefill
      });
      t += 1_000;
    }

    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(telemetry.latencySampleCount).toBe(8);
    expect(telemetry.earlyMedianLatencyMs).toBe(2_000);
    expect(telemetry.recentMedianLatencyMs).toBe(16_000);
    expect(telemetry.latencyDegradationRatio).toBe(8);
  });

  it('handles start-anchored assistant notes, background lifecycle handoff, parallel tools, and resets', () => {
    const facts: FactEvent[] = [
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-start-anchor',
        cwd: CWD,
        agentType: 'antigravity',
      },
      // Previous tool finished 20s earlier — start-anchored note must NOT sample (note.ts - prevActionFinished.ts)
      {
        id: 'as-prev',
        parentId: 'm1',
        ts: TS + 1_000,
        kind: 'action_started',
        callId: 'prev-1',
        tool: 'read_file',
        category: 'inspect',
      },
      {
        id: 'af-prev',
        parentId: 'as-prev',
        ts: TS + 2_000,
        kind: 'action_finished',
        callId: 'prev-1',
        tool: 'read_file',
        isError: false,
      },
      // 1) Start-anchored tool_use with 2 parallel tools: samples first action_finished only
      {
        id: 'n-start-1',
        parentId: 'af-prev',
        ts: TS + 22_000,
        kind: 'assistant_note',
        text: 'Running two tools',
        hasThinking: false,
        stopReason: 'tool_use',
        model: 'gemini-3-flash',
        outputTokens: 150, // 1000ms output -> 4000 - 1000 = 3000ms effective
        timestampAnchor: 'start',
      },
      {
        id: 'as-p1',
        parentId: 'n-start-1',
        ts: TS + 26_000,
        kind: 'action_started',
        callId: 'p1',
        tool: 'read_file',
        category: 'inspect',
      },
      {
        id: 'as-p2',
        parentId: 'n-start-1',
        ts: TS + 26_000,
        kind: 'action_started',
        callId: 'p2',
        tool: 'read_file',
        category: 'inspect',
      },
      {
        id: 'af-p1',
        parentId: 'as-p1',
        ts: TS + 26_000,
        kind: 'action_finished',
        callId: 'p1',
        tool: 'read_file',
        isError: false,
      },
      {
        id: 'af-p2',
        parentId: 'as-p2',
        ts: TS + 35_000, // 2nd parallel tool finish MUST NOT double-sample
        kind: 'action_finished',
        callId: 'p2',
        tool: 'read_file',
        isError: false,
      },
      // 2) Start-anchored tool_use resolved by lifecycle executing_tool (background handoff)
      {
        id: 'n-start-bg',
        parentId: 'af-p2',
        ts: TS + 40_000,
        kind: 'assistant_note',
        text: 'Starting background task',
        hasThinking: false,
        stopReason: 'tool_use',
        outputTokens: 75, // 500ms output -> 5500 - 500 = 5000ms effective
        timestampAnchor: 'start',
      },
      {
        id: 'lc-bg',
        parentId: 'n-start-bg',
        ts: TS + 45_500,
        kind: 'lifecycle',
        state: 'executing_tool',
        approvedCallIds: ['bg-1'],
      },
      {
        id: 'af-bg',
        parentId: 'lc-bg',
        ts: TS + 60_000, // Must NOT double-sample after lifecycle already sampled
        kind: 'action_finished',
        callId: 'bg-1',
        tool: 'run_command',
        isError: false,
      },
      // 3) High thinkingLength (> 3000) and high outputTokens (> 1500) must be excluded
      {
        id: 'n-high-think',
        parentId: 'af-bg',
        ts: TS + 65_000,
        kind: 'assistant_note',
        text: 'Deep thinking',
        hasThinking: true,
        thinkingLength: 3_500,
        stopReason: 'tool_use',
        outputTokens: 100,
        timestampAnchor: 'start',
      },
      {
        id: 'af-high-think',
        parentId: 'n-high-think',
        ts: TS + 70_000,
        kind: 'action_finished',
        callId: 'c-ht',
        tool: 'read_file',
        isError: false,
      },
      {
        id: 'n-high-out',
        parentId: 'af-high-think',
        ts: TS + 75_000,
        kind: 'assistant_note',
        text: 'Long codegen',
        hasThinking: false,
        stopReason: 'tool_use',
        outputTokens: 1_600,
        timestampAnchor: 'start',
      },
      {
        id: 'af-high-out',
        parentId: 'n-high-out',
        ts: TS + 85_000,
        kind: 'action_finished',
        callId: 'c-ho',
        tool: 'write_file',
        isError: false,
      },
      // 4) stopReason: 'stop' with timestampAnchor: 'start' must NOT arm pending sampling
      {
        id: 'n-stop',
        parentId: 'af-high-out',
        ts: TS + 90_000,
        kind: 'assistant_note',
        text: 'Done for now',
        hasThinking: false,
        stopReason: 'stop',
        outputTokens: 75,
        timestampAnchor: 'start',
      },
      {
        id: 'af-after-stop',
        parentId: 'n-stop',
        ts: TS + 95_000,
        kind: 'action_finished',
        callId: 'c-stop',
        tool: 'read_file',
        isError: false,
      },
      // 5) Reset cleanly on user_prompt and real compaction
      {
        id: 'n-before-prompt',
        parentId: 'af-after-stop',
        ts: TS + 100_000,
        kind: 'assistant_note',
        text: 'Interrupted before tool',
        hasThinking: false,
        stopReason: 'tool_use',
        outputTokens: 75,
        timestampAnchor: 'start',
      },
      {
        id: 'u-reset',
        parentId: 'n-before-prompt',
        ts: TS + 102_000,
        kind: 'user_prompt',
        text: 'Actually do this instead',
      },
      {
        id: 'af-after-prompt',
        parentId: 'u-reset',
        ts: TS + 106_000,
        kind: 'action_finished',
        callId: 'c-rst-1',
        tool: 'read_file',
        isError: false,
      },
      {
        id: 'n-before-compact',
        parentId: 'af-after-prompt',
        ts: TS + 110_000,
        kind: 'assistant_note',
        text: 'Interrupted by compaction',
        hasThinking: false,
        stopReason: 'tool_use',
        outputTokens: 75,
        timestampAnchor: 'start',
      },
      {
        id: 'c-real',
        parentId: 'n-before-compact',
        ts: TS + 112_000,
        kind: 'compaction',
        tokensBefore: 160_000,
      },
      {
        id: 'af-after-compact',
        parentId: 'c-real',
        ts: TS + 116_000,
        kind: 'action_finished',
        callId: 'c-rst-2',
        tool: 'read_file',
        isError: false,
      },
      // 6) Explicit responseDurationMs sampled directly (+6 more samples to reach minLatencySamples=8)
      ...Array.from({ length: 6 }, (_, idx): FactEvent => ({
        id: `n-explicit-${idx}`,
        parentId: 'af-after-compact',
        ts: TS + 120_000 + idx * 10_000,
        kind: 'assistant_note',
        text: `Explicit ${idx}`,
        hasThinking: false,
        stopReason: 'stop',
        outputTokens: 150, // 1000ms output -> 11_000 - 1000 = 10_000ms effective
        responseDurationMs: 11_000,
      })),
    ];

    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0)],
      alerts: [],
    });

    // Only 2 valid start-anchored samples (3_000ms, 5_000ms) + 6 explicit responseDurationMs samples (10_000ms each) = 8
    expect(telemetry.latencySampleCount).toBe(8);
    // Early 4: [3_000, 5_000, 10_000, 10_000] -> median 7_500
    expect(telemetry.earlyMedianLatencyMs).toBe(7_500);
    // Recent 4: [10_000, 10_000, 10_000, 10_000] -> median 10_000
    expect(telemetry.recentMedianLatencyMs).toBe(10_000);
  });

  it('clears recentLatencySamples on compaction and records lastPreCompactionTokens, compactionRetentionRatio, and turnCountAtLastCompaction', () => {
    const facts: FactEvent[] = [
      { id: 'm1', parentId: null, ts: TS, kind: 'session_meta', sessionId: 'sess-cmp-reset', cwd: CWD, agentType: 'pi' },
      { id: 'u1', parentId: 'm1', ts: TS + 1_000, kind: 'user_prompt', text: 'turn 1' },
      ...Array.from({ length: 8 }, (_, idx): FactEvent => ({
        id: `n-pre-${idx}`,
        parentId: 'u1',
        ts: TS + 2_000 + idx * 1_000,
        kind: 'assistant_note',
        text: `step ${idx}`,
        hasThinking: false,
        model: 'claude-sonnet-4-6',
        outputTokens: 150,
        totalTokens: 160_150,
        responseDurationMs: idx < 4 ? 2_500 : 19_000,
      })),
      { id: 'u2', parentId: 'n-pre-7', ts: TS + 20_000, kind: 'user_prompt', text: 'turn 2' },
      { id: 'c1', parentId: 'u2', ts: TS + 21_000, kind: 'compaction', tokensBefore: 160_000 },
      {
        id: 'n-post',
        parentId: 'c1',
        ts: TS + 25_000,
        kind: 'assistant_note',
        text: 'post compact',
        hasThinking: false,
        model: 'claude-sonnet-4-6',
        outputTokens: 150,
        totalTokens: 40_150,
        responseDurationMs: 3_000,
      },
    ];

    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0), makeTurn(1)],
      alerts: [],
    });

    expect(telemetry.compactionCount).toBe(1);
    expect(telemetry.lastPreCompactionTokens).toBe(160_000);
    expect(telemetry.postCompactionFloorTokens).toBe(40_000);
    expect(telemetry.compactionRetentionRatio).toBe(0.25);
    expect(telemetry.turnCountAtLastCompaction).toBe(2);
    // recentLatencySamples cleared on compaction -> reflects post-compaction 2_000ms effective prefill, NOT 18_000ms pre-compaction
    expect(telemetry.recentMedianLatencyMs).toBe(2_000);
  });

  it('deduplicates activeWindowImageCount across read/Read/view_image/read_file/view_file and drops errored image reads', () => {
    const telemetry = extractSessionHygieneTelemetry({
      facts: [
        { id: 'm1', parentId: null, ts: TS, kind: 'session_meta', sessionId: 'sess-img-dedup', cwd: CWD, agentType: 'claude-code' },
        { id: 'u1', parentId: 'm1', ts: TS + 1_000, kind: 'user_prompt', text: 'check images', imageCount: 2 },
        // Same path read twice with different tools -> counted once
        { id: 's1', parentId: 'u1', ts: TS + 2_000, kind: 'action_started', callId: 'c1', tool: 'Read', category: 'inspect', targetPath: '/tmp/a.png' },
        { id: 'f1', parentId: 's1', ts: TS + 2_100, kind: 'action_finished', callId: 'c1', tool: 'Read', isError: false },
        { id: 's2', parentId: 'f1', ts: TS + 3_000, kind: 'action_started', callId: 'c2', tool: 'read_file', category: 'inspect', targetPath: '/tmp/a.png' },
        { id: 'f2', parentId: 's2', ts: TS + 3_100, kind: 'action_finished', callId: 'c2', tool: 'read_file', isError: false },
        // Supported new tools: read & view_image
        { id: 's3', parentId: 'f2', ts: TS + 4_000, kind: 'action_started', callId: 'c3', tool: 'read', category: 'inspect', targetPath: '/tmp/b.jpg' },
        { id: 'f3', parentId: 's3', ts: TS + 4_100, kind: 'action_finished', callId: 'c3', tool: 'read', isError: false },
        { id: 's4', parentId: 'f3', ts: TS + 5_000, kind: 'action_started', callId: 'c4', tool: 'view_image', category: 'inspect', targetPath: '/tmp/c.webp' },
        { id: 'f4', parentId: 's4', ts: TS + 5_100, kind: 'action_finished', callId: 'c4', tool: 'view_image', isError: false },
        // Failed read must NOT increment activeWindowImageCount
        { id: 's5', parentId: 'f4', ts: TS + 6_000, kind: 'action_started', callId: 'c5', tool: 'view_file', category: 'inspect', targetPath: '/tmp/missing.png' },
        { id: 'f5', parentId: 's5', ts: TS + 6_100, kind: 'action_finished', callId: 'c5', tool: 'view_file', isError: true },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });

    // 2 from prompt + 3 unique succeeded paths (/tmp/a.png, /tmp/b.jpg, /tmp/c.webp) = 5
    expect(telemetry.activeWindowImageCount).toBe(5);
  });

  it('computes real prefixRetentionRatio rho_t <= 240s, exempts >4m TTL expiry and fast file ingestion, and lifts Claude 4.5/4.6 >200K to 1M', () => {
    // 1. Fast file ingestion (45K -> 140K -> 260K) keeps rho_t = 1.0 and lifts Claude 4.6 to 1M
    const ingestion = extractSessionHygieneTelemetry({
      facts: [
        { id: 'm1', parentId: null, ts: TS, kind: 'session_meta', sessionId: 'sess-ingest', cwd: CWD, agentType: 'claude-code' },
        { id: 'n0', parentId: 'm1', ts: TS + 1_000, kind: 'assistant_note', text: 'cold', hasThinking: false, model: 'claude-sonnet-4-6', uncachedInputTokens: 45_000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 45_200 },
        { id: 'n1', parentId: 'n0', ts: TS + 10_000, kind: 'assistant_note', text: 'read big 1', hasThinking: false, model: 'claude-sonnet-4-6', uncachedInputTokens: 95_000, cacheReadTokens: 45_000, outputTokens: 200, totalTokens: 140_200 },
        { id: 'n2', parentId: 'n1', ts: TS + 20_000, kind: 'assistant_note', text: 'read big 2', hasThinking: false, model: 'claude-sonnet-4-6', uncachedInputTokens: 120_000, cacheReadTokens: 140_000, outputTokens: 200, totalTokens: 260_200 },
        // 6-minute idle gap (> 240s, Anthropic 5m TTL expired) -> MUST NOT trigger prefix miss streak
        { id: 'n3', parentId: 'n2', ts: TS + 20_000 + 360_000, kind: 'assistant_note', text: 'after 6m idle', hasThinking: false, model: 'claude-sonnet-4-6', uncachedInputTokens: 260_000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 260_200 },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(ingestion.contextWindowTokens).toBe(1_000_000);
    expect(ingestion.contextFillRatio).toBe(0.26);
    expect(ingestion.prefixRetentionRatio).toBe(1);
    expect(ingestion.trailingPrefixMissStreak).toBeUndefined();

    // 2. Intra-burst prefix invalidation (<= 4m, prevCtx >= 100K, 3 consecutive rho_t < 0.30)
    const burstThrash = extractSessionHygieneTelemetry({
      facts: [
        { id: 'm1', parentId: null, ts: TS, kind: 'session_meta', sessionId: 'sess-rho-miss', cwd: CWD, agentType: 'claude-code' },
        { id: 'n0', parentId: 'm1', ts: TS + 1_000, kind: 'assistant_note', text: 'warm', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 120_000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 120_200 },
        { id: 'n1', parentId: 'n0', ts: TS + 20_000, kind: 'assistant_note', text: 'miss 1', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 110_000, cacheReadTokens: 15_000, outputTokens: 200, totalTokens: 125_200 },
        { id: 'n2', parentId: 'n1', ts: TS + 40_000, kind: 'assistant_note', text: 'miss 2', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 120_000, cacheReadTokens: 10_000, outputTokens: 200, totalTokens: 130_200 },
        { id: 'n3', parentId: 'n2', ts: TS + 60_000, kind: 'assistant_note', text: 'miss 3', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 130_000, cacheReadTokens: 5_000, outputTokens: 200, totalTokens: 135_200 },
      ],
      turns: [makeTurn(0)],
      alerts: [],
    });

    expect(burstThrash.trailingPrefixMissStreak).toBe(3);
    expect(burstThrash.prefixRetentionRatio).toBeLessThan(0.3);
  });
});

describe('evaluateSessionHygiene (Orthogonal Causal SSOT)', () => {
  it('returns healthy for light sessions and degrades gracefully without telemetry or footprint', () => {
    const report = evaluateSessionHygiene({
      sessionId: 'sess-healthy',
    });

    expect(report.level).toBe('healthy');
    expect(report.headline).toBe('会话状态轻快');
    expect(report.reasons).toEqual([]);
    expect(report.compactionCount).toBe(0);
    expect(report.inspectPath).toBeUndefined();
    expect(report.trashablePaths).toBeUndefined();
    expect(report.decision?.decisionVersion).toBe(1);
    expect(report.decision?.recommendedAction).toBe('none');
    expect(report.decision?.severity).toBe('none');
    expect(report.decision?.suppressedReason).toBe('healthy');
    expect(report.decision?.surfaces).toEqual({
      collapsedPill: false,
      completionPeek: false,
      runningCardStrip: false,
      settledCardCallout: false,
    });
  });

  it('keeps clean-floor sessions healthy regardless of compaction count (k=2..12)', () => {
    for (const compactions of [2, 3, 4, 6, 12]) {
      for (const floor of [0.03, 0.10, 0.15]) {
        const report = evaluateSessionHygiene({
          sessionId: `sess-c${compactions}-f${floor}`,
          telemetry: {
            compactionCount: compactions,
            postCompactionFloorRatio: floor,
            contextFillRatio: 0.35,
            sessionAgeHours: 2.0,
            turnCount: 16,
            latencySampleCount: 0,
            hasMemoryDriftAlert: false,
          },
          footprint: makeFootprint({ totalBytes: 120 * MB }),
        });
        expect(report.level).toBe('healthy');
        expect(report.reasons).toEqual([]);
        expect(report.decision?.recommendedAction).toBe('none');
        expect(report.decision?.surfaces.completionPeek).toBe(false);
        expect(report.decision?.surfaces.settledCardCallout).toBe(false);
      }
    }
  });

  it('evaluates D2 unshrinkable floor saturation (passive watch vs rollover_recommended)', () => {
    // Passive watch: k>=1, f_k >= 0.40, u_t >= 0.75 (surfaces stay false)
    const passiveWatch = evaluateSessionHygiene({
      sessionId: 'sess-d2-watch',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 152_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 84_000,
        postCompactionFloorRatio: 0.42,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(passiveWatch.level).toBe('watch');
    expect(passiveWatch.decision?.recommendedAction).toBe('none');
    expect(passiveWatch.decision?.severity).toBe('passive');
    expect(passiveWatch.decision?.surfaces).toEqual({
      collapsedPill: false,
      completionPeek: false,
      runningCardStrip: false,
      settledCardCallout: false,
    });

    // P1 Rollover (a): f_k >= 0.50 && u_t >= 0.80
    const rolloverFloor56 = evaluateSessionHygiene({
      sessionId: 'sess-d2-56',
      telemetry: {
        compactionCount: 3,
        latestContextTokens: 170_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 112_000,
        postCompactionFloorRatio: 0.56,
        sessionAgeHours: 2,
        turnCount: 18,
        turnCountAtLastCompaction: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(rolloverFloor56.level).toBe('rollover_recommended');
    expect(rolloverFloor56.decision?.recommendedAction).toBe('new_session');
    expect(rolloverFloor56.decision?.guidanceTier).toBe('rollover_recommended');
    expect(rolloverFloor56.decision?.severity).toBe('advisory');
    expect(rolloverFloor56.decision?.surfaces).toEqual({
      collapsedPill: false,
      completionPeek: true,
      runningCardStrip: false,
      settledCardCallout: true,
    });
    expect(rolloverFloor56.decision?.copy.explanation).toContain('170K/200K (85%)');

    // P1 Rollover (b): f_k >= 0.38 && compactionRetentionRatio >= 0.75 && u_t >= 0.85
    const rolloverRetentionCollapse = evaluateSessionHygiene({
      sessionId: 'sess-d2-retention',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 172_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 80_000,
        postCompactionFloorRatio: 0.40,
        lastPreCompactionTokens: 100_000,
        compactionRetentionRatio: 0.80,
        sessionAgeHours: 2,
        turnCount: 20,
        turnCountAtLastCompaction: 14,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(rolloverRetentionCollapse.level).toBe('rollover_recommended');
    expect(rolloverRetentionCollapse.decision?.recommendedAction).toBe('new_session');
    expect(rolloverRetentionCollapse.decision?.compactionRetentionRatio).toBe(0.8);
  });

  it('evaluates D3a true intra-burst prefix invalidation (requires compactionCount >= 1 + high floor or post-compact recurrence)', () => {
    // Fresh session (k=0) with prefix misses must NEVER recommend new_session
    const freshPrefixMiss = evaluateSessionHygiene({
      sessionId: 'sess-d3a-fresh',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 150_000,
        contextWindowTokens: 200_000,
        prefixRetentionRatio: 0.12,
        trailingPrefixMissStreak: 4,
        sessionAgeHours: 0.5,
        turnCount: 5,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(freshPrefixMiss.level).toBe('healthy');
    expect(freshPrefixMiss.decision?.recommendedAction).toBe('none');

    // Compacted session with floor >= 100K and streak >= 3 -> P1 recommend_rollover
    const postCompactThrash = evaluateSessionHygiene({
      sessionId: 'sess-d3a-rollover',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 150_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 105_000,
        postCompactionFloorRatio: 0.525,
        prefixRetentionRatio: 0.12,
        trailingPrefixMissStreak: 3,
        sessionAgeHours: 1.5,
        turnCount: 14,
        turnCountAtLastCompaction: 8,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(postCompactThrash.level).toBe('rollover_recommended');
    expect(postCompactThrash.decision?.recommendedAction).toBe('new_session');
    expect(postCompactThrash.decision?.primaryReasonCode).toBe('cache_thrashing');
    expect(postCompactThrash.decision?.surfaces.completionPeek).toBe(true);
  });

  it('abolishes multi_watch_compounded, LARGE_WINDOW_WATCH_TOKENS, disk bloat escalation, and pseudo-latency hard alerts', () => {
    // Exact agentBuild real scene: 512K window, 379.9K (74.2%), 9 images, 9.07s latency, 49.8K floor (9.7%), 99.4% cache, k=4, 65MB disk
    const agentBuildScene = evaluateSessionHygiene({
      sessionId: 'sess-agentbuild-scene',
      telemetry: {
        compactionCount: 4,
        latestContextTokens: 379_926,
        contextWindowTokens: 512_000,
        postCompactionFloorTokens: 49_800,
        postCompactionFloorRatio: 0.0973,
        recentCacheHitRatio: 0.994,
        prefixRetentionRatio: 0.994,
        activeWindowImageCount: 9,
        sessionAgeHours: 4.5,
        turnCount: 38,
        turnCountAtLastCompaction: 28,
        latencySampleCount: 12,
        earlyMedianLatencyMs: 3_500,
        recentMedianLatencyMs: 9_071,
        latencyDegradationRatio: 2.59,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 65 * MB }),
    });
    expect(agentBuildScene.level).toBe('watch');
    expect(agentBuildScene.decision?.recommendedAction).toBe('none');
    expect(agentBuildScene.decision?.severity).toBe('passive');
    expect(agentBuildScene.decision?.surfaces).toEqual({
      collapsedPill: false,
      completionPeek: false,
      runningCardStrip: false,
      settledCardCallout: false,
    });
    expect(agentBuildScene.summary).not.toContain('预警叠加');
    expect(agentBuildScene.decision?.copy.explanation).toContain('380K/512K (74%)');

    // 1M window at 455K (45.5%) with zero images & clean floor -> completely healthy (no 250K false threshold!)
    const large1M455k = evaluateSessionHygiene({
      sessionId: 'sess-1m-455k',
      telemetry: {
        compactionCount: 11,
        latestContextTokens: 455_000,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 52_000,
        postCompactionFloorRatio: 0.052,
        recentCacheHitRatio: 0.96,
        sessionAgeHours: 6.5,
        turnCount: 52,
        latencySampleCount: 14,
        earlyMedianLatencyMs: 5_400,
        recentMedianLatencyMs: 14_600,
        latencyDegradationRatio: 2.7,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 150 * MB, tempFileBytes: 10 * MB }),
    });
    expect(large1M455k.level).toBe('healthy');
    expect(large1M455k.decision?.recommendedAction).toBe('none');
    expect(large1M455k.totalFootprintBytes).toBe(150 * MB);
    expect(large1M455k.tempFileBytes).toBe(10 * MB);
  });

  it('recommends /compact (never rollover_recommended) when reversible payload hits >= 85% or >= 12 images at >= 70% with reclaimable space', () => {
    // Plaintext 92% with 0 images -> compact, and copy NEVER mentions "图片"
    const plaintext92 = evaluateSessionHygiene({
      sessionId: 'sess-plain-92',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 184_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 30_000,
        postCompactionFloorRatio: 0.15,
        activeWindowImageCount: 0,
        sessionAgeHours: 1.5,
        turnCount: 12,
        turnCountAtLastCompaction: 5,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(plaintext92.level).toBe('watch');
    expect(plaintext92.decision?.recommendedAction).toBe('compact');
    expect(plaintext92.decision?.guidanceTier).toBe('compact_recoverable');
    expect(plaintext92.decision?.severity).toBe('gentle');
    expect(plaintext92.decision?.surfaces).toEqual({
      collapsedPill: false,
      completionPeek: false,
      runningCardStrip: false,
      settledCardCallout: true,
    });
    expect(plaintext92.headline).not.toContain('图片');
    expect(plaintext92.summary).not.toContain('图片');
    expect(plaintext92.decision?.copy.explanation).not.toContain('图片');
    expect(plaintext92.decision?.copy.evidenceLines.some((l) => l.label.includes('图片'))).toBe(false);

    // 12+ images at 74% with clean floor -> recommend_compact
    const images12At74 = evaluateSessionHygiene({
      sessionId: 'sess-img-12-74',
      telemetry: {
        compactionCount: 4,
        latestContextTokens: 378_880,
        contextWindowTokens: 512_000,
        postCompactionFloorTokens: 48_000,
        postCompactionFloorRatio: 0.0938,
        activeWindowImageCount: 12,
        sessionAgeHours: 3,
        turnCount: 25,
        turnCountAtLastCompaction: 18,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(images12At74.level).toBe('watch');
    expect(images12At74.decision?.recommendedAction).toBe('compact');
    expect(images12At74.decision?.primaryReasonCode).toBe('multimodal_bloat');
    expect(images12At74.decision?.surfaces.completionPeek).toBe(false);
    expect(images12At74.decision?.surfaces.settledCardCallout).toBe(true);
  });

  it('triggers P0 urgent_rollover only for error_loop corroborated by high context or recent post-compaction failure', () => {
    const lightDrift = evaluateSessionHygiene({
      sessionId: 'sess-light-drift',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 40_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 0.2,
        turnCount: 3,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
    });
    expect(lightDrift.level).toBe('healthy');
    expect(lightDrift.decision?.recommendedAction).toBe('none');
    expect(lightDrift.decision?.suppressedReason).toBe('below_threshold');

    const urgentAt70 = evaluateSessionHygiene({
      sessionId: 'sess-urgent-70',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 140_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 8,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
    });
    expect(urgentAt70.level).toBe('rollover_recommended');
    expect(urgentAt70.decision?.recommendedAction).toBe('new_session');
    expect(urgentAt70.decision?.guidanceTier).toBe('urgent_rollover');
    expect(urgentAt70.decision?.severity).toBe('urgent');
    expect(urgentAt70.decision?.surfaces.completionPeek).toBe(true);
  });

  it('enforces running silence, headless suppression, post-compaction grace, snooze breakout, false-positive mute, and 1-peek cap', () => {
    // 1. Running silence preserves recommendedAction='compact' but silences all surfaces
    const runningCompact = evaluateSessionHygiene({
      sessionId: 'sess-running-91',
      telemetry: {
        compactionCount: 4,
        latestContextTokens: 465_920,
        contextWindowTokens: 512_000,
        postCompactionFloorTokens: 49_800,
        postCompactionFloorRatio: 0.0973,
        sessionAgeHours: 2,
        turnCount: 20,
        turnCountAtLastCompaction: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      isRunning: true,
    });
    expect(runningCompact.decision?.recommendedAction).toBe('compact');
    expect(runningCompact.decision?.suppressedReason).toBe('running_silent');
    expect(runningCompact.decision?.surfaces).toEqual({
      collapsedPill: false,
      completionPeek: false,
      runningCardStrip: false,
      settledCardCallout: false,
    });

    // 2. Post-compaction grace (<= 3 turns after compaction) suppresses non-P0
    const grace = evaluateSessionHygiene({
      sessionId: 'sess-grace',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 170_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 110_000,
        postCompactionFloorRatio: 0.55,
        sessionAgeHours: 1,
        turnCount: 12,
        turnCountAtLastCompaction: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(grace.level).toBe('healthy');
    expect(grace.decision?.suppressedReason).toBe('post_compaction_grace');
    expect(grace.decision?.surfaces.settledCardCallout).toBe(false);

    // 3. Session snooze silences ordinary 88%, breaks out on >= 92% + >= +20% surge or new compaction
    const snoozed88 = evaluateSessionHygiene({
      sessionId: 'sess-snooze',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 176_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      suppression: {
        mode: 'session',
        suppressedAt: TS,
        suppressedAtTurn: 10,
        suppressedContextRatio: 0.85,
        compactionCountAtSuppression: 0,
      },
    });
    expect(snoozed88.level).toBe('healthy');
    expect(snoozed88.decision?.suppressedReason).toBe('snoozed_by_user');
    expect(snoozed88.decision?.surfaces.settledCardCallout).toBe(false);

    const snoozedBreakout = evaluateSessionHygiene({
      sessionId: 'sess-snooze',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 188_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 15,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      suppression: {
        mode: 'session',
        suppressedAt: TS,
        suppressedAtTurn: 8,
        suppressedContextRatio: 0.70,
        compactionCountAtSuppression: 0,
      },
    });
    expect(snoozedBreakout.decision?.recommendedAction).toBe('compact');
    expect(snoozedBreakout.decision?.surfaces.settledCardCallout).toBe(true);

    // 4. false_positive permanently mutes even P0
    const fpMuted = evaluateSessionHygiene({
      sessionId: 'sess-fp',
      telemetry: {
        compactionCount: 3,
        latestContextTokens: 170_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 112_000,
        postCompactionFloorRatio: 0.56,
        sessionAgeHours: 2,
        turnCount: 20,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
      suppression: {
        mode: 'false_positive',
        suppressedAt: TS,
        suppressedAtTurn: 19,
      },
    });
    expect(fpMuted.level).toBe('healthy');
    expect(fpMuted.decision?.suppressedReason).toBe('false_positive_muted');
    expect(fpMuted.decision?.surfaces.completionPeek).toBe(false);

    // 5. completionPeek capped at 1 per session
    const secondPeekCapped = evaluateSessionHygiene({
      sessionId: 'sess-peek-cap',
      telemetry: {
        compactionCount: 3,
        latestContextTokens: 170_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 112_000,
        postCompactionFloorRatio: 0.56,
        sessionAgeHours: 2,
        turnCount: 25,
        turnCountAtLastCompaction: 18,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      suppression: {
        mode: 'cooldown',
        suppressedAt: TS,
        suppressedAtTurn: 19,
        untilTurn: 22,
        untilTs: TS + 60_000,
        completionPeekShownCount: 1,
      },
      nowMs: TS + 120_000,
    });
    expect(secondPeekCapped.decision?.recommendedAction).toBe('new_session');
    expect(secondPeekCapped.decision?.surfaces.completionPeek).toBe(false);
    expect(secondPeekCapped.decision?.surfaces.settledCardCallout).toBe(true);
  });

  it('preserves SessionDiskFootprint fields cleanly without polluting decision or level', () => {
    const tempHeavyOnly = evaluateSessionHygiene({
      sessionId: 'sess-temp-120mb',
      telemetry: {
        compactionCount: 0,
        contextFillRatio: 0.3,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({
        totalBytes: 128 * MB,
        tempFileCount: 12,
        tempFileBytes: 120 * MB,
        inspectPath: '/tmp/sess-temp',
        trashablePaths: ['/tmp/sess-temp/scratch/big.tmp'],
      }),
    });

    expect(tempHeavyOnly.level).toBe('healthy');
    expect(tempHeavyOnly.reasons).toEqual([]);
    expect(tempHeavyOnly.totalFootprintBytes).toBe(128 * MB);
    expect(tempHeavyOnly.tempFileBytes).toBe(120 * MB);
    expect(tempHeavyOnly.trashablePaths).toEqual(['/tmp/sess-temp/scratch/big.tmp']);
  });

  it('records global_network_congestion suppression reason when slow latency is suppressed by healthy-lightweight witness', () => {
    const congested = evaluateSessionHygiene({
      sessionId: 'sess-congested',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 150_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 10,
        earlyMedianLatencyMs: 3_000,
        recentMedianLatencyMs: 20_000,
        latencyDegradationRatio: 6.67,
        latencySampleCount: 10,
        hasMemoryDriftAlert: false,
      },
      globalNetworkCongestionDetected: true,
    });
    expect(congested.level).toBe('healthy');
    expect(congested.decision?.suppressedReason).toBe('global_network_congestion');
  });
});

describe('SessionEngine & WorkWave integration', () => {
  it('populates hygieneTelemetry on SessionEngine.getProjection()', () => {
    const engine = new SessionEngine();
    engine.appendAll([
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-eng',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        id: 'u1',
        parentId: 'm1',
        ts: TS + 1_000,
        kind: 'user_prompt',
        text: 'Refactor module',
      },
      {
        id: 'as1',
        parentId: 'u1',
        ts: TS + 2_000,
        kind: 'action_started',
        callId: 'call-1',
        tool: 'edit_file',
        category: 'mutate',
        targetPath: 'src/a.ts',
      },
      {
        id: 'af1',
        parentId: 'as1',
        ts: TS + 3_000,
        kind: 'action_finished',
        callId: 'call-1',
        tool: 'edit_file',
        isError: false,
      },
      {
        id: 'c1',
        parentId: 'af1',
        ts: TS + 20_000,
        kind: 'compaction',
        tokensBefore: 175_000,
      },
      {
        id: 'a1',
        parentId: 'c1',
        ts: TS + 25_000,
        kind: 'assistant_note',
        text: 'Done',
        hasThinking: false,
        stopReason: 'stop',
        model: 'claude-opus-4',
        outputTokens: 2_000,
        totalTokens: 92_000,
      },
    ]);

    const projection = engine.getProjection();
    expect(projection.hygieneTelemetry).toBeDefined();
    expect(projection.hygieneTelemetry?.compactionCount).toBe(1);
    expect(projection.hygieneTelemetry?.postCompactionFloorTokens).toBe(90_000);
    expect(projection.hygieneTelemetry?.postCompactionFloorRatio).toBe(0.45);
    expect(projection.hygieneTelemetry?.turnCount).toBe(1);
  });

  it('attaches sessionHygiene only on the latest workspace wave when unhealthy', () => {
    const bloatedSession = makeWaveSession({
      sessionId: 'sess-long',
      lastActivityAt: TS + 900_000,
      projection: makeProjection({
        sessionId: 'sess-long',
        turns: [
          makeTurn(0, { startedAt: TS, endedAt: TS + 30_000 }),
          makeTurn(1, { startedAt: TS + 600_000, endedAt: TS + 660_000 }),
        ],
        hygieneTelemetry: {
          compactionCount: 4,
          postCompactionFloorTokens: 100_000,
          postCompactionFloorRatio: 0.5,
          contextFillRatio: 0.86,
          sessionAgeHours: 2,
          turnCount: 2,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
      }),
    });

    const footprints = new Map<string, SessionDiskFootprint>([
      [
        'sess-long',
        makeFootprint({
          totalBytes: 95 * MB,
          tempFileCount: 2,
          tempFileBytes: 10 * MB,
          inspectPath: '/tmp/sess-long',
          trashablePaths: ['/tmp/sess-long/tmp1'],
        }),
      ],
    ]);

    const summaries = buildWorkspaceSummaries([bloatedSession], {
      sessionFootprintBySessionId: footprints,
    });
    expect(summaries).toHaveLength(1);
    const waves = summaries[0]!.waves;
    expect(waves).toHaveLength(2);
    expect(waves[0]!.sessionHygiene).toBeDefined();
    expect(waves[0]!.sessionHygiene?.level).toBe('rollover_recommended');
    expect(waves[0]!.sessionHygiene?.totalFootprintBytes).toBe(95 * MB);
    expect(waves[0]!.sessionHygiene?.trashablePaths).toEqual(['/tmp/sess-long/tmp1']);
    expect(waves[1]!.sessionHygiene).toBeUndefined();
  });

  it('omits sessionHygiene on WorkWave when session is healthy', () => {
    const healthySession = makeWaveSession({
      sessionId: 'sess-clean',
      projection: makeProjection({
        sessionId: 'sess-clean',
        turns: [makeTurn(0)],
        hygieneTelemetry: {
          compactionCount: 0,
          contextFillRatio: 0.25,
          sessionAgeHours: 0.3,
          turnCount: 1,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
      }),
    });

    const summaries = buildWorkspaceSummaries([healthySession]);
    expect(summaries[0]!.waves[0]!.sessionHygiene).toBeUndefined();
  });

  it('prefers orchestrator session when evaluating sessionHygiene on an orchestrated wave', () => {
    const orch = makeWaveSession({
      sessionId: 'orch-1',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'orch-1',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [makeTurn(0, { startedAt: TS, endedAt: undefined, isRunning: true })],
        hygieneTelemetry: {
          compactionCount: 3,
          latestContextTokens: 170_000,
          contextWindowTokens: 200_000,
          postCompactionFloorTokens: 112_000,
          postCompactionFloorRatio: 0.56,
          sessionAgeHours: 3.0,
          turnCount: 10,
          turnCountAtLastCompaction: 5,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
      }),
    });
    const worker = makeWaveSession({
      sessionId: 'worker-1',
      agentType: 'pi',
      parentSessionId: 'orch-1',
      lastActivityAt: TS + 25_000,
      projection: makeProjection({
        sessionId: 'worker-1',
        agentType: 'pi',
        turns: [makeTurn(0, { startedAt: TS + 5_000, endedAt: TS + 25_000 })],
        hygieneTelemetry: {
          compactionCount: 0,
          sessionAgeHours: 0.1,
          turnCount: 1,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
      }),
    });

    const summaries = buildWorkspaceSummaries([orch, worker]);
    const headWave = summaries[0]!.waves[0]!;
    expect(headWave.sessionHygiene).toBeDefined();
    expect(headWave.sessionHygiene?.sessionId).toBe('orch-1');
    expect(headWave.sessionHygiene?.level).toBe('rollover_recommended');
  });

  it('attaches sessionHygiene on a healthy session when trashablePaths exist', () => {
    const healthyWithTrash = makeWaveSession({
      sessionId: 'sess-clean-trash',
      projection: makeProjection({
        sessionId: 'sess-clean-trash',
        turns: [makeTurn(0)],
        hygieneTelemetry: {
          compactionCount: 0,
          contextFillRatio: 0.25,
          sessionAgeHours: 0.3,
          turnCount: 1,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
      }),
    });

    const summaries = buildWorkspaceSummaries([healthyWithTrash], {
      sessionFootprintBySessionId: new Map([
        [
          'sess-clean-trash',
          makeFootprint({
            totalBytes: 25 * MB,
            tempFileCount: 2,
            tempFileBytes: 15 * MB,
            trashablePaths: ['/tmp/sess-clean-trash/a.tmp'],
          }),
        ],
      ]),
    });
    const wave = summaries[0]!.waves[0]!;
    expect(wave.sessionHygiene).toBeDefined();
    expect(wave.sessionHygiene?.level).toBe('healthy');
    expect(wave.sessionHygiene?.trashablePaths).toEqual(['/tmp/sess-clean-trash/a.tmp']);
  });

  it('suppresses latency_degraded on heavy session when another lightweight active/recent session also shows elevated latency', () => {
    const heavySession = makeWaveSession({
      sessionId: 'sess-heavy-target',
      cwd: '/Users/dev/project-a',
      projectName: 'project-a',
      liveState: 'thinking',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-heavy-target',
        cwd: '/Users/dev/project-a',
        turns: [makeTurn(0, { startedAt: TS, endedAt: undefined, isRunning: true })],
        hygieneTelemetry: {
          compactionCount: 0,
          latestContextTokens: 150_000,
          contextWindowTokens: 200_000,
          contextFillRatio: 0.75,
          recentCacheHitRatio: 0.85,
          activeWindowImageCount: 0,
          sessionAgeHours: 1.0,
          turnCount: 10,
          earlyMedianLatencyMs: 2_500,
          recentMedianLatencyMs: 18_000,
          latencyDegradationRatio: 7.2,
          latencySampleCount: 10,
          hasMemoryDriftAlert: false,
        },
      }),
    });

    const lightSlowWitness = makeWaveSession({
      sessionId: 'sess-light-witness',
      cwd: '/Users/dev/project-b',
      projectName: 'project-b',
      liveState: 'idle',
      lastActivityAt: TS + 55_000,
      projection: makeProjection({
        sessionId: 'sess-light-witness',
        cwd: '/Users/dev/project-b',
        turns: [makeTurn(0, { startedAt: TS + 10_000, endedAt: TS + 55_000 })],
        hygieneTelemetry: {
          compactionCount: 0,
          latestContextTokens: 32_000,
          contextWindowTokens: 200_000,
          contextFillRatio: 0.16,
          recentCacheHitRatio: 0.92,
          activeWindowImageCount: 0,
          sessionAgeHours: 0.3,
          turnCount: 6,
          earlyMedianLatencyMs: 2_000,
          recentMedianLatencyMs: 9_500,
          latencyDegradationRatio: 4.75,
          latencySampleCount: 5,
          hasMemoryDriftAlert: false,
        },
      }),
    });

    const summaries = buildWorkspaceSummaries([heavySession, lightSlowWitness], {
      nowMs: TS + 60_000,
    });
    const projectASummary = summaries.find((s) => s.projectName === 'project-a')!;
    expect(projectASummary.waves[0]!.sessionHygiene).toBeUndefined();
  });

  it('tracks lastCacheActivityTs in extractSessionHygieneTelemetry and emits idle_cache_cold only when coldCacheAlertEnabled is true', () => {
    const facts: FactEvent[] = [
      {
        id: 'f-1',
        sessionId: 'sess-cold',
        agentType: 'claude-code',
        cwd: CWD,
        ts: TS,
        kind: 'user_prompt',
        text: 'analyze codebase',
      },
      {
        id: 'f-2',
        sessionId: 'sess-cold',
        agentType: 'claude-code',
        cwd: CWD,
        ts: TS + 30_000,
        kind: 'assistant_note',
        model: 'claude-sonnet-4-5',
        totalTokens: 160_000,
        outputTokens: 1_000,
        uncachedInputTokens: 5_000,
        cacheReadTokens: 154_000,
      },
    ];
    const telemetry = extractSessionHygieneTelemetry({
      facts,
      turns: [makeTurn(0, { startedAt: TS, endedAt: TS + 30_000 })],
      alerts: [],
      nowMs: TS + 15 * 60_000,
    });
    expect(telemetry.lastCacheActivityTs).toBe(TS + 30_000);
    expect(telemetry.latestContextTokens).toBe(159_000);

    // Disabled by default -> backward compatible healthy
    const disabledReport = evaluateSessionHygiene({
      sessionId: 'sess-cold',
      telemetry,
      nowMs: TS + 15 * 60_000 + 30_000,
      isRunning: false,
    });
    expect(disabledReport.level).toBe('healthy');
    expect(disabledReport.reasons).toEqual([]);
    expect(disabledReport.idleMinutes).toBeUndefined();

    // Enabled + 150k+ tokens + idle 15 min + not running -> watch + plain Chinese copy
    const watchReport = evaluateSessionHygiene({
      sessionId: 'sess-cold',
      telemetry,
      nowMs: TS + 15 * 60_000 + 30_000,
      isRunning: false,
      coldCacheAlertEnabled: true,
    });
    expect(watchReport.level).toBe('watch');
    expect(watchReport.idleMinutes).toBe(15);
    expect(watchReport.headline).toBe('对话已闲置，开新窗可避开冷重算');
    expect(watchReport.summary).toContain('已闲置 15 分钟');
    expect(watchReport.reasons[0]?.code).toBe('idle_cache_cold');
    expect(watchReport.reasons[0]?.severity).toBe('watch');

    // Low fill-ratio (22% of 1M window, even with >= 120k tokens) must NOT trigger idle_cache_cold
    const lowFillIdleReport = evaluateSessionHygiene({
      sessionId: 'sess-cold',
      telemetry: {
        ...telemetry,
        latestContextTokens: 220_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.22,
      },
      nowMs: TS + 25 * 60_000 + 30_000,
      isRunning: false,
      coldCacheAlertEnabled: true,
    });
    expect(lowFillIdleReport.reasons).toEqual([]);
    expect(lowFillIdleReport.idleMinutes).toBeUndefined();

    // Enabled + >= 250k tokens + fillRatio >= 0.45 + idle 25 min -> stays calm watch (never flashes red alert box)
    // and deduplicates context token size in summary even when context_fill_high also triggers.
    const heavyIdleReport = evaluateSessionHygiene({
      sessionId: 'sess-cold',
      telemetry: {
        ...telemetry,
        latestContextTokens: 480_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.48,
        compactionCount: 6,
      },
      nowMs: TS + 25 * 60_000 + 30_000,
      isRunning: false,
      coldCacheAlertEnabled: true,
    });
    expect(heavyIdleReport.level).toBe('watch');
    expect(heavyIdleReport.idleMinutes).toBe(25);
    expect(heavyIdleReport.headline).toBe('对话已闲置，开新窗可避开冷重算');
    const coldReason = heavyIdleReport.reasons.find((r) => r.code === 'idle_cache_cold');
    expect(coldReason?.severity).toBe('watch');
    expect(heavyIdleReport.decision?.recommendedAction).toBe('new_session');
    expect(heavyIdleReport.decision?.surfaces.settledCardCallout).toBe(true);
    expect(heavyIdleReport.decision?.surfaces.completionPeek).toBe(false);

    // Running session or >8h idle does not trigger
    const runningReport = evaluateSessionHygiene({
      sessionId: 'sess-cold',
      telemetry,
      nowMs: TS + 20 * 60_000,
      isRunning: true,
      coldCacheAlertEnabled: true,
    });
    expect(runningReport.reasons).toEqual([]);

    const staleOver8h = evaluateSessionHygiene({
      sessionId: 'sess-cold',
      telemetry,
      nowMs: TS + 9 * 3_600_000,
      isRunning: false,
      coldCacheAlertEnabled: true,
    });
    expect(staleOver8h.reasons).toEqual([]);

    // WorkWave integration forwards coldCacheAlertEnabled + nowMs
    const coldWaveSession = makeWaveSession({
      sessionId: 'sess-cold-wave',
      liveState: 'idle',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'sess-cold-wave',
        turns: [makeTurn(0, { startedAt: TS, endedAt: TS + 30_000 })],
        hygieneTelemetry: {
          ...telemetry,
          latestContextTokens: 520_000,
          contextWindowTokens: 1_000_000,
          contextFillRatio: 0.52,
        },
      }),
    });
    const waveSummaries = buildWorkspaceSummaries([coldWaveSession], {
      nowMs: TS + 25 * 60_000 + 30_000,
      coldCacheAlertEnabled: true,
    });
    expect(
      waveSummaries[0]?.waves[0]?.sessionHygiene?.reasons.some((r) => r.code === 'idle_cache_cold'),
    ).toBe(true);
    expect(waveSummaries[0]?.waves[0]?.sessionHygiene?.idleMinutes).toBe(25);
  });

  it('mounts sessionHygiene on non-head waves for distinct sessions and forwards hygieneSuppressionMap & headless surface', () => {
    const sessA = makeWaveSession({
      sessionId: 'sess-a',
      liveState: 'thinking',
      lastActivityAt: TS + 200_000,
      projection: makeProjection({
        sessionId: 'sess-a',
        lifecycleState: 'thinking',
        turns: [makeTurn(0, { startedAt: TS + 180_000, endedAt: undefined, isRunning: true })],
        hygieneTelemetry: {
          compactionCount: 0,
          latestContextTokens: 184_000,
          contextWindowTokens: 200_000,
          sessionAgeHours: 1,
          turnCount: 6,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
      }),
    });
    const sessB = makeWaveSession({
      sessionId: 'sess-b',
      liveState: 'idle',
      lastActivityAt: TS - 600_000,
      projection: makeProjection({
        sessionId: 'sess-b',
        turns: [makeTurn(0, { startedAt: TS - 610_000, endedAt: TS - 600_000 })],
        hygieneTelemetry: {
          compactionCount: 3,
          latestContextTokens: 170_000,
          contextWindowTokens: 200_000,
          postCompactionFloorTokens: 112_000,
          postCompactionFloorRatio: 0.56,
          sessionAgeHours: 2,
          turnCount: 15,
          turnCountAtLastCompaction: 9,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
      }),
    });

    const summaries = buildWorkspaceSummaries([sessA, sessB], {
      hygieneSuppressionMap: new Map([
        [
          'sess-b',
          {
            mode: 'session',
            suppressedAt: TS + 90_000,
            suppressedAtTurn: 14,
            suppressedContextRatio: 0.82,
            compactionCountAtSuppression: 3,
          },
        ],
      ]),
    });

    const waves = summaries[0]!.waves;
    expect(waves).toHaveLength(2);
    // waves[0] = sess-a (running, silent)
    expect(waves[0]!.primarySessionId).toBe('sess-a');
    expect(waves[0]!.sessionHygiene?.decision?.suppressedReason).toBe('running_silent');
    expect(waves[0]!.sessionHygiene?.decision?.surfaces.runningCardStrip).toBe(false);
    // waves[1] = sess-b (non-head wave still gets evaluated and receives suppression)
    expect(waves[1]!.primarySessionId).toBe('sess-b');
    expect(waves[1]!.sessionHygiene?.decision?.suppressedReason).toBe('snoozed_by_user');
    expect(waves[1]!.sessionHygiene?.decision?.surfaces.settledCardCallout).toBe(false);
  });

  it('keeps multi-compaction recoverable sessions out of rollover_recommended and clears after compaction', () => {
    const recoverableMultiCompact = evaluateSessionHygiene({
      sessionId: 'sess-chronic-img-recoverable',
      telemetry: {
        compactionCount: 9,
        latestContextTokens: 206_920,
        contextWindowTokens: 512_000,
        postCompactionFloorTokens: 43_821,
        postCompactionFloorRatio: 0.0856,
        recentCacheHitRatio: 0.9873,
        activeWindowImageCount: 17,
        sessionAgeHours: 247.8,
        turnCount: 102,
        turnCountAtLastCompaction: 90,
        earlyMedianLatencyMs: 5_530,
        recentMedianLatencyMs: 9_003,
        latencyDegradationRatio: 1.63,
        latencySampleCount: 67,
        hasMemoryDriftAlert: false,
      },
    });
    // 206.9K / 512K = 40.4% < 60% -> healthy, never false-positive rollover
    expect(recoverableMultiCompact.level).toBe('healthy');
    expect(recoverableMultiCompact.decision?.recommendedAction).toBe('none');

    // Once compacted (48K / 512K = 9.4%), stays healthy even at compactionCount = 10
    const postCompact = evaluateSessionHygiene({
      sessionId: 'sess-chronic-img-cleared',
      telemetry: {
        compactionCount: 10,
        latestContextTokens: 48_000,
        contextWindowTokens: 512_000,
        postCompactionFloorTokens: 48_000,
        postCompactionFloorRatio: 0.0938,
        recentCacheHitRatio: 0.98,
        activeWindowImageCount: 0,
        sessionAgeHours: 248.0,
        turnCount: 103,
        turnCountAtLastCompaction: 103,
        earlyMedianLatencyMs: 5_530,
        recentMedianLatencyMs: 6_200,
        latencyDegradationRatio: 1.12,
        latencySampleCount: 69,
        hasMemoryDriftAlert: false,
      },
    });
    expect(postCompact.level).toBe('healthy');
    expect(postCompact.decision?.recommendedAction).toBe('none');
  });
});
