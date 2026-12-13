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
});

describe('evaluateSessionHygiene', () => {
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
  });

  it('keeps 2-3 compactions with low 3%-15% post-compaction floor and short session completely healthy', () => {
    for (const compactions of [2, 3]) {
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
          footprint: makeFootprint({ totalBytes: 12 * MB }),
        });
        expect(report.level).toBe('healthy');
        expect(report.reasons).toEqual([]);
      }
    }
  });

  it('evaluates V4 Tier A compaction_floor_high rules (watch at >=35%, rollover at 2+>=45% or 3+>=35%) and Tier B compaction_count_high (watch only)', () => {
    const watchA1 = evaluateSessionHygiene({
      sessionId: 'sess-a1',
      telemetry: {
        compactionCount: 1,
        postCompactionFloorTokens: 76_000,
        postCompactionFloorRatio: 0.38,
        sessionAgeHours: 1,
        turnCount: 8,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(watchA1.level).toBe('watch');
    expect(watchA1.headline).toBe('长会话留意收口');
    expect(watchA1.reasons.map((r) => r.code)).toEqual(['compaction_floor_high']);
    expect(watchA1.summary).toBe('历史冗余 38% (压缩 1 次)');

    const watchCountOnly = evaluateSessionHygiene({
      sessionId: 'sess-c4-low',
      telemetry: {
        compactionCount: 4,
        postCompactionFloorRatio: 0.24,
        sessionAgeHours: 2,
        turnCount: 15,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(watchCountOnly.level).toBe('watch');
    expect(watchCountOnly.reasons.map((r) => r.code)).toEqual(['compaction_count_high']);

    const alertR1a = evaluateSessionHygiene({
      sessionId: 'sess-r1a',
      telemetry: {
        compactionCount: 2,
        postCompactionFloorRatio: 0.45,
        sessionAgeHours: 2,
        turnCount: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(alertR1a.level).toBe('rollover_recommended');
    expect(alertR1a.headline).toBe('建议切换新会话');
    expect(alertR1a.reasons.map((r) => r.code)).toEqual(['compaction_floor_high']);
    expect(alertR1a.summary).toBe('历史冗余 45% (压缩 2 次)');

    const alertR1b = evaluateSessionHygiene({
      sessionId: 'sess-r1b',
      telemetry: {
        compactionCount: 3,
        postCompactionFloorTokens: 72_000,
        postCompactionFloorRatio: 0.36,
        sessionAgeHours: 2.5,
        turnCount: 18,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(alertR1b.level).toBe('rollover_recommended');
    expect(alertR1b.reasons.map((r) => r.code)).toEqual(['compaction_floor_high']);
    expect(alertR1b.summary).toBe('历史冗余 36% (压缩 3 次)');
  });

  it('applies V4 dynamic floor thresholds (22% watch / 30% rollover) for 1M context windows', () => {
    const light1M = evaluateSessionHygiene({
      sessionId: 'sess-1m-light',
      telemetry: {
        compactionCount: 1,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 200_000,
        postCompactionFloorRatio: 0.20,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(light1M.level).toBe('healthy');

    const watch1M = evaluateSessionHygiene({
      sessionId: 'sess-1m-watch',
      telemetry: {
        compactionCount: 1,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 220_000,
        postCompactionFloorRatio: 0.22,
        sessionAgeHours: 1.5,
        turnCount: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(watch1M.level).toBe('watch');
    expect(watch1M.reasons.map((r) => r.code)).toEqual(['compaction_floor_high']);

    const watchCount1M = evaluateSessionHygiene({
      sessionId: 'sess-1m-count-watch',
      telemetry: {
        compactionCount: 4,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 180_000,
        postCompactionFloorRatio: 0.18,
        sessionAgeHours: 2,
        turnCount: 20,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(watchCount1M.level).toBe('watch');
    expect(watchCount1M.reasons.map((r) => r.code)).toEqual(['compaction_count_high']);

    const rollover1M = evaluateSessionHygiene({
      sessionId: 'sess-1m-rollover',
      telemetry: {
        compactionCount: 2,
        contextWindowTokens: 1_000_000,
        postCompactionFloorTokens: 300_000,
        postCompactionFloorRatio: 0.30,
        sessionAgeHours: 2.5,
        turnCount: 22,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(rollover1M.level).toBe('rollover_recommended');
    expect(rollover1M.reasons.map((r) => r.code)).toEqual(['compaction_floor_high']);
  });

  it('keeps Tier B compaction_count_high strictly at watch even at high counts without contradicting low floor', () => {
    const watch4LowFloor = evaluateSessionHygiene({
      sessionId: 'sess-c4-low',
      telemetry: {
        compactionCount: 4,
        postCompactionFloorRatio: 0.03,
        sessionAgeHours: 3,
        turnCount: 20,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(watch4LowFloor.level).toBe('watch');
    expect(watch4LowFloor.reasons.map((r) => r.code)).toEqual(['compaction_count_high']);
    expect(watch4LowFloor.summary).toBe('已压缩 4 次 · 细节易失真');
    expect(watch4LowFloor.summary).not.toContain('历史冗余 3%');

    const watch6LowFloor = evaluateSessionHygiene({
      sessionId: 'sess-c6-low',
      telemetry: {
        compactionCount: 6,
        postCompactionFloorRatio: 0.03,
        sessionAgeHours: 4,
        turnCount: 30,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(watch6LowFloor.level).toBe('watch');
    expect(watch6LowFloor.reasons.map((r) => r.code)).toEqual(['compaction_count_high']);
    expect(watch6LowFloor.reasons[0]?.severity).toBe('watch');
  });

  it('never emits rollover_recommended from pure longevity/size proxies alone (80 turns, 34h, 6 compactions, 150 MB disk, 40K tokens, 95% cache hit, 0 images)', () => {
    const proxyOnly = evaluateSessionHygiene({
      sessionId: 'sess-proxy-only',
      telemetry: {
        compactionCount: 6,
        latestContextTokens: 40_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.04,
        postCompactionFloorTokens: 25_000,
        postCompactionFloorRatio: 0.025,
        recentCacheHitRatio: 0.95,
        recentUncachedTokens: 6_000,
        cacheMissStreak: 0,
        activeWindowImageCount: 0,
        sessionAgeHours: 34,
        turnCount: 80,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
        model: 'gemini-4-neon-high',
      },
      footprint: makeFootprint({ totalBytes: 150 * MB, tempFileBytes: 0 }),
    });

    expect(proxyOnly.level).toBe('watch');
    expect(proxyOnly.reasons.every((r) => r.severity === 'watch')).toBe(true);
    expect(proxyOnly.reasons.map((r) => r.code)).toEqual([
      'compaction_count_high',
      'disk_footprint_bloat',
    ]);
    expect(proxyOnly.reasons.map((r) => r.code)).not.toContain('memory_drift_compounded');
  });

  it('keeps recoverable 1M-window sessions at watch and escalates unshrinkable, compound-alert, or hard-ceiling sessions to rollover_recommended', () => {
    const report = evaluateSessionHygiene({
      sessionId: 'sess-live-1m-bloated',
      telemetry: {
        compactionCount: 4,
        latestContextTokens: 288_978,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.289,
        postCompactionFloorTokens: 48_860,
        postCompactionFloorRatio: 0.0489,
        sessionAgeHours: 34.38,
        turnCount: 72,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
        model: 'gemini-4-neon-high',
      },
      footprint: makeFootprint({ totalBytes: 55 * MB, tempFileBytes: 0 }),
    });
    expect(report.level).toBe('rollover_recommended');
    expect(report.headline).toBe('建议切换新会话');
    expect(report.reasons.map((r) => r.code)).toContain('context_fill_high');
    expect(report.reasons.map((r) => r.code)).toContain('memory_drift_compounded');
    expect(report.reasons.map((r) => r.code)).toContain('compaction_count_high');
    expect(report.reasons.map((r) => r.code)).toContain('disk_footprint_bloat');
    expect(report.latestContextTokens).toBe(288_978);
    expect(report.contextWindowTokens).toBe(1_000_000);

    const largeWindowWatchOnly = evaluateSessionHygiene({
      sessionId: 'sess-live-1m-tokens-only',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 288_978,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.289,
        sessionAgeHours: 1.5,
        turnCount: 15,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
        model: 'gemini-4-neon-high',
      },
    });
    expect(largeWindowWatchOnly.level).toBe('watch');
    expect(largeWindowWatchOnly.reasons.map((r) => r.code)).toEqual(['context_fill_high']);
    expect(largeWindowWatchOnly.summary).toBe('上下文 289K');

    const recoverable455k = evaluateSessionHygiene({
      sessionId: 'sess-live-1m-455k-recoverable',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 455_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.455,
        sessionAgeHours: 1.5,
        turnCount: 15,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
        model: 'gemini-4-neon-high',
      },
    });
    expect(recoverable455k.level).toBe('watch');
    expect(recoverable455k.reasons.map((r) => r.code)).toEqual(['context_fill_high']);
    expect(recoverable455k.reasons[0]?.severity).toBe('watch');
    expect(recoverable455k.reasons[0]?.detail).toContain('可先 /compact 减负');

    // Regression: real live pre-/compact snapshot (405K tokens, 48.9K floor, 99.3% cache hit, 9.85s watch latency, 4 compactions)
    const livePreCompactSnapshot = evaluateSessionHygiene({
      sessionId: 'sess-live-pre-compact-405k',
      telemetry: {
        compactionCount: 4,
        latestContextTokens: 405_389,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.4054,
        postCompactionFloorTokens: 48_860,
        postCompactionFloorRatio: 0.0489,
        recentCacheHitRatio: 0.9934,
        recentUncachedTokens: 2_675,
        cacheMissStreak: 0,
        latencySampleCount: 12,
        recentMedianLatencyMs: 9_853,
        latencyDegradationRatio: 2.3,
        hasMemoryDriftAlert: false,
        sessionAgeHours: 4.2,
        turnCount: 38,
        model: 'gemini-4-neon-high',
      },
    });
    expect(livePreCompactSnapshot.level).toBe('watch');
    const preCompactFill = livePreCompactSnapshot.reasons.find((r) => r.code === 'context_fill_high');
    expect(preCompactFill?.severity).toBe('watch');
    expect(preCompactFill?.detail).toContain('/compact');
    expect(livePreCompactSnapshot.reasons.find((r) => r.code === 'latency_degraded')?.severity).toBe('watch');

    // 460K tokens with low floor (50K) and healthy cache/latency -> watch (recoverable via /compact)
    const recoverable460k = evaluateSessionHygiene({
      sessionId: 'sess-1m-460k-low-floor',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 460_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.46,
        postCompactionFloorTokens: 50_000,
        postCompactionFloorRatio: 0.05,
        recentCacheHitRatio: 0.96,
        recentUncachedTokens: 12_000,
        cacheMissStreak: 0,
        latencySampleCount: 10,
        recentMedianLatencyMs: 4_000,
        latencyDegradationRatio: 1.2,
        hasMemoryDriftAlert: false,
        sessionAgeHours: 2,
        turnCount: 24,
      },
    });
    expect(recoverable460k.level).toBe('watch');
    expect(recoverable460k.reasons.find((r) => r.code === 'context_fill_high')?.severity).toBe('watch');
    expect(recoverable460k.reasons.find((r) => r.code === 'context_fill_high')?.detail).toContain('/compact');

    // 460K tokens with compactionCount: 2 and elevated floor (200K, 0.20 >= floorElevatedRatio 0.18) -> rollover_recommended
    const unshrinkable460k = evaluateSessionHygiene({
      sessionId: 'sess-1m-460k-elevated-floor',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 460_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.46,
        postCompactionFloorTokens: 200_000,
        postCompactionFloorRatio: 0.20,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
        sessionAgeHours: 2.5,
        turnCount: 28,
      },
    });
    expect(unshrinkable460k.level).toBe('rollover_recommended');
    expect(unshrinkable460k.reasons.find((r) => r.code === 'context_fill_high')?.severity).toBe('alert');

    // 360K tokens compounded with severe alert (hasMemoryDriftAlert / hasCacheAlert / hasLatencyAlert) -> rollover_recommended
    const compound360kDrift = evaluateSessionHygiene({
      sessionId: 'sess-1m-360k-drift',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 360_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.36,
        postCompactionFloorTokens: 45_000,
        postCompactionFloorRatio: 0.045,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
        sessionAgeHours: 1.5,
        turnCount: 16,
      },
    });
    expect(compound360kDrift.level).toBe('rollover_recommended');
    expect(compound360kDrift.reasons.find((r) => r.code === 'context_fill_high')?.severity).toBe('alert');

    const compound360kLatencyAlert = evaluateSessionHygiene({
      sessionId: 'sess-1m-360k-latency-alert',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 360_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.36,
        postCompactionFloorTokens: 45_000,
        postCompactionFloorRatio: 0.045,
        latencySampleCount: 10,
        recentMedianLatencyMs: 16_000,
        latencyDegradationRatio: 3.0,
        hasMemoryDriftAlert: false,
        sessionAgeHours: 1.5,
        turnCount: 16,
      },
    });
    expect(compound360kLatencyAlert.level).toBe('rollover_recommended');
    expect(compound360kLatencyAlert.reasons.find((r) => r.code === 'context_fill_high')?.severity).toBe('alert');

    // 660K tokens (hard ceiling) -> rollover_recommended regardless of compaction history
    const hardCeiling660k = evaluateSessionHygiene({
      sessionId: 'sess-1m-660k-hard-ceiling',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 660_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.66,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
        sessionAgeHours: 1.5,
        turnCount: 15,
      },
    });
    expect(hardCeiling660k.level).toBe('rollover_recommended');
    expect(hardCeiling660k.reasons.map((r) => r.code)).toEqual(['context_fill_high']);
    expect(hardCeiling660k.reasons[0]?.severity).toBe('alert');
  });

  it('evaluates V4 context_fill_high (0.80 watch, 0.90 alert, or 0.85 + >=2 compactions + elevated floor)', () => {
    const fill75 = evaluateSessionHygiene({
      sessionId: 'sess-fill-75',
      telemetry: {
        compactionCount: 0,
        contextFillRatio: 0.75,
        sessionAgeHours: 1,
        turnCount: 8,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(fill75.level).toBe('healthy');

    const fill82 = evaluateSessionHygiene({
      sessionId: 'sess-fill-82',
      telemetry: {
        compactionCount: 0,
        contextFillRatio: 0.82,
        sessionAgeHours: 1,
        turnCount: 8,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(fill82.level).toBe('watch');
    expect(fill82.reasons.map((r) => r.code)).toEqual(['context_fill_high']);

    const compound86 = evaluateSessionHygiene({
      sessionId: 'sess-fill-compound',
      telemetry: {
        compactionCount: 2,
        postCompactionFloorRatio: 0.25,
        contextFillRatio: 0.86,
        sessionAgeHours: 2,
        turnCount: 15,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(compound86.level).toBe('rollover_recommended');
    expect(compound86.reasons.map((r) => r.code)).toEqual(['context_fill_high']);

    const fill90 = evaluateSessionHygiene({
      sessionId: 'sess-fill-90',
      telemetry: {
        compactionCount: 0,
        contextFillRatio: 0.90,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(fill90.level).toBe('rollover_recommended');
    expect(fill90.reasons.map((r) => r.code)).toEqual(['context_fill_high']);
  });

  it('evaluates Tier A cache_thrashing and multimodal_bloat rules and populates V4 report fields', () => {
    const cacheWatch = evaluateSessionHygiene({
      sessionId: 'sess-cache-watch',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 120_000,
        contextWindowTokens: 200_000,
        contextFillRatio: 0.6,
        recentCacheHitRatio: 0.25,
        recentUncachedTokens: 260_000,
        cacheMissStreak: 2,
        sessionAgeHours: 0.5,
        turnCount: 6,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(cacheWatch.level).toBe('watch');
    expect(cacheWatch.reasons.map((r) => r.code)).toEqual(['cache_thrashing']);
    expect(cacheWatch.recentCacheHitRatio).toBe(0.25);
    expect(cacheWatch.recentUncachedTokens).toBe(260_000);

    const cacheAlert = evaluateSessionHygiene({
      sessionId: 'sess-cache-alert',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 326_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.326,
        recentCacheHitRatio: 0.08,
        recentUncachedTokens: 610_000,
        cacheMissStreak: 3,
        sessionAgeHours: 0.5,
        turnCount: 8,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(cacheAlert.level).toBe('rollover_recommended');
    expect(cacheAlert.reasons.map((r) => r.code)).toContain('cache_thrashing');
    expect(cacheAlert.reasons.map((r) => r.code)).toContain('context_fill_high');
    expect(cacheAlert.summary).toContain('未命中 610K (缓存 8%)');

    const imgWatch = evaluateSessionHygiene({
      sessionId: 'sess-img-watch',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 90_000,
        contextFillRatio: 0.45,
        activeWindowImageCount: 6,
        sessionAgeHours: 0.5,
        turnCount: 5,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(imgWatch.level).toBe('watch');
    expect(imgWatch.reasons.map((r) => r.code)).toEqual(['multimodal_bloat']);
    expect(imgWatch.activeWindowImageCount).toBe(6);

    const imgWithWatchLatency = evaluateSessionHygiene({
      sessionId: 'sess-img-watch-latency',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 90_000,
        contextFillRatio: 0.45,
        activeWindowImageCount: 6,
        sessionAgeHours: 0.5,
        turnCount: 10,
        latencySampleCount: 10,
        recentMedianLatencyMs: 9_853,
        latencyDegradationRatio: 2.2,
        hasMemoryDriftAlert: false,
      },
    });
    expect(imgWithWatchLatency.level).toBe('watch');
    expect(imgWithWatchLatency.reasons.find((r) => r.code === 'multimodal_bloat')?.severity).toBe('watch');
    expect(imgWithWatchLatency.reasons.find((r) => r.code === 'latency_degraded')?.severity).toBe('watch');

    // Recoverable pre-/compact state (412K on 1M window, 6 images, 99% cache, 7.3s latency, 42K clean floor)
    // must stay watch (recoverable via /compact) rather than triggering a red /new banner.
    const recoverableImagesHighCtx = evaluateSessionHygiene({
      sessionId: 'sess-img-recoverable-412k',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 412_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.412,
        postCompactionFloorTokens: 42_000,
        postCompactionFloorRatio: 0.042,
        recentCacheHitRatio: 0.99,
        recentUncachedTokens: 4_000,
        cacheMissStreak: 0,
        activeWindowImageCount: 6,
        sessionAgeHours: 1.5,
        turnCount: 24,
        latencySampleCount: 12,
        recentMedianLatencyMs: 7_300,
        latencyDegradationRatio: 2.8,
        hasMemoryDriftAlert: false,
      },
    });
    expect(recoverableImagesHighCtx.level).toBe('watch');
    expect(recoverableImagesHighCtx.reasons.find((r) => r.code === 'multimodal_bloat')?.severity).toBe('watch');
    expect(recoverableImagesHighCtx.reasons.find((r) => r.code === 'multimodal_bloat')?.detail).toContain('/compact');

    // Objective cache degradation (<50% hit) or extreme image burst (>=20) escalates multimodal_bloat to alert.
    const imgCacheBrokenAlert = evaluateSessionHygiene({
      sessionId: 'sess-img-cache-broken',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 160_000,
        contextFillRatio: 0.80,
        recentCacheHitRatio: 0.42,
        activeWindowImageCount: 6,
        sessionAgeHours: 0.5,
        turnCount: 6,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(imgCacheBrokenAlert.level).toBe('rollover_recommended');
    expect(
      imgCacheBrokenAlert.reasons.some((r) => r.code === 'multimodal_bloat' && r.severity === 'alert'),
    ).toBe(true);

    const imgExtremeAlert = evaluateSessionHygiene({
      sessionId: 'sess-img-extreme-burst',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 220_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.22,
        recentCacheHitRatio: 0.92,
        activeWindowImageCount: 20,
        sessionAgeHours: 1.0,
        turnCount: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(imgExtremeAlert.level).toBe('rollover_recommended');
    expect(
      imgExtremeAlert.reasons.some((r) => r.code === 'multimodal_bloat' && r.severity === 'alert'),
    ).toBe(true);
  });

  it('separates irreversible disk bytes from tempFileBytes so temp files alone never trigger watch/rollover', () => {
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

  it('evaluates Tier B token-reporting disk footprint bloat strictly as watch on irreversibleBytes', () => {
    const underWatch = evaluateSessionHygiene({
      sessionId: 'sess-fp-45mb-low-turns',
      telemetry: {
        compactionCount: 1,
        contextFillRatio: 0.4,
        sessionAgeHours: 1,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 45 * MB }),
    });
    expect(underWatch.level).toBe('healthy');

    const watchTurns = evaluateSessionHygiene({
      sessionId: 'sess-fp-55mb-40turns',
      telemetry: {
        compactionCount: 1,
        contextFillRatio: 0.4,
        sessionAgeHours: 1,
        turnCount: 40,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 55 * MB }),
    });
    expect(watchTurns.level).toBe('watch');
    expect(watchTurns.reasons.map((r) => r.code)).toEqual(['disk_footprint_bloat']);
    expect(watchTurns.summary).toBe('日志 55 MB');

    const watchHard180 = evaluateSessionHygiene({
      sessionId: 'sess-fp-180mb',
      telemetry: {
        compactionCount: 1,
        contextFillRatio: 0.4,
        sessionAgeHours: 2,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 185 * MB, tempFileBytes: 5 * MB }),
    });
    expect(watchHard180.level).toBe('watch');
    expect(watchHard180.reasons[0]?.severity).toBe('watch');
    expect(watchHard180.summary).toBe('日志 180 MB');
  });

  it('evaluates Tier B tokenless agent fallback rules strictly as watch (80 MB, 50 MB+40 turns, or 60 turns + 3h)', () => {
    const tokenlessBelowWatch = evaluateSessionHygiene({
      sessionId: 'sess-tokenless-65mb',
      telemetry: {
        compactionCount: 0,
        sessionAgeHours: 1,
        turnCount: 20,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 65 * MB }),
    });
    expect(tokenlessBelowWatch.level).toBe('healthy');

    const tokenlessWatch85mb = evaluateSessionHygiene({
      sessionId: 'sess-tokenless-85mb',
      telemetry: {
        compactionCount: 0,
        sessionAgeHours: 1,
        turnCount: 20,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 85 * MB }),
    });
    expect(tokenlessWatch85mb.level).toBe('watch');
    expect(tokenlessWatch85mb.reasons.map((r) => r.code)).toEqual(['disk_footprint_bloat']);

    const tokenlessWatchTurnsAge = evaluateSessionHygiene({
      sessionId: 'sess-tokenless-turns-age',
      telemetry: {
        compactionCount: 0,
        sessionAgeHours: 3.5,
        turnCount: 65,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(tokenlessWatchTurnsAge.level).toBe('watch');
    expect(tokenlessWatchTurnsAge.reasons[0]?.detail).toBe('长会话已推进 65 轮 (3.5h)');
    expect(tokenlessWatchTurnsAge.summary).toBe('已推进 65 轮');

    const tokenlessWatch145mb = evaluateSessionHygiene({
      sessionId: 'sess-tokenless-145mb',
      telemetry: {
        compactionCount: 0,
        sessionAgeHours: 2,
        turnCount: 60,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 145 * MB }),
    });
    expect(tokenlessWatch145mb.level).toBe('watch');
  });

  it('enforces Hard Guard 1 & 2 on latency_degraded (light session ignored, global congestion suppressed, heavy session corroborated)', () => {
    // Hard Guard 2: light 30K / 95% cache / 0 image session -> completely ignored even with 25s latency
    const lightSessionJitter = evaluateSessionHygiene({
      sessionId: 'sess-light-jitter',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 30_000,
        contextFillRatio: 0.15,
        recentCacheHitRatio: 0.95,
        activeWindowImageCount: 0,
        sessionAgeHours: 0.5,
        turnCount: 10,
        earlyMedianLatencyMs: 2_000,
        recentMedianLatencyMs: 25_000,
        latencyDegradationRatio: 12.5,
        latencySampleCount: 10,
        hasMemoryDriftAlert: false,
      },
    });
    expect(lightSessionJitter.level).toBe('healthy');
    expect(lightSessionJitter.reasons).toEqual([]);
    expect(lightSessionJitter.latencyDegradationRatio).toBe(12.5);
    expect(lightSessionJitter.recentMedianLatencyMs).toBe(25_000);

    // Heavy session with genuine corroborated slow prefill -> rollover_recommended
    const heavyCorroborated = evaluateSessionHygiene({
      sessionId: 'sess-heavy-slow',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 165_000,
        contextWindowTokens: 200_000,
        contextFillRatio: 0.825,
        recentCacheHitRatio: 0.85,
        activeWindowImageCount: 0,
        sessionAgeHours: 1.5,
        turnCount: 12,
        earlyMedianLatencyMs: 3_000,
        recentMedianLatencyMs: 16_000,
        latencyDegradationRatio: 5.33,
        latencySampleCount: 10,
        hasMemoryDriftAlert: false,
      },
    });
    expect(heavyCorroborated.level).toBe('rollover_recommended');
    expect(heavyCorroborated.reasons.map((r) => r.code)).toContain('latency_degraded');

    // Hard Guard 1: globalNetworkCongestionDetected suppresses latency_degraded even on a heavy session
    const suppressedByGlobalCongestion = evaluateSessionHygiene({
      sessionId: 'sess-heavy-suppressed',
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 165_000,
        contextWindowTokens: 200_000,
        contextFillRatio: 0.75,
        recentCacheHitRatio: 0.85,
        activeWindowImageCount: 0,
        sessionAgeHours: 1.5,
        turnCount: 12,
        earlyMedianLatencyMs: 3_000,
        recentMedianLatencyMs: 20_000,
        latencyDegradationRatio: 6.67,
        latencySampleCount: 10,
        hasMemoryDriftAlert: false,
      },
      globalNetworkCongestionDetected: true,
    });
    expect(suppressedByGlobalCongestion.level).toBe('healthy');
    expect(suppressedByGlobalCongestion.reasons).toEqual([]);
  });

  it('fires memory_drift_compounded ONLY on Tier A local context conditions, never on Tier B disk/longevity proxies alone', () => {
    const lightWithDrift = evaluateSessionHygiene({
      sessionId: 'sess-light-drift',
      telemetry: {
        compactionCount: 0,
        contextFillRatio: 0.2,
        sessionAgeHours: 0.1,
        turnCount: 2,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
      footprint: makeFootprint({ totalBytes: 5 * MB, trashablePaths: [] }),
    });
    expect(lightWithDrift.level).toBe('healthy');
    expect(lightWithDrift.trashablePaths).toBeUndefined();

    // Tier B disk_footprint_bloat + compaction_count_high alone must NEVER amplify to memory_drift_compounded
    const tierBOnlyWithDrift = evaluateSessionHygiene({
      sessionId: 'sess-tierb-drift',
      telemetry: {
        compactionCount: 5,
        latestContextTokens: 45_000,
        contextFillRatio: 0.225,
        sessionAgeHours: 12,
        turnCount: 70,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
      footprint: makeFootprint({ totalBytes: 120 * MB }),
    });
    expect(tierBOnlyWithDrift.level).toBe('watch');
    expect(tierBOnlyWithDrift.reasons.map((r) => r.code)).toEqual([
      'compaction_count_high',
      'disk_footprint_bloat',
    ]);

    // Tier A context_fill_high + error_loop -> amplifies to alert
    const fillWatchWithDrift = evaluateSessionHygiene({
      sessionId: 'sess-fill-watch-drift',
      telemetry: {
        compactionCount: 0,
        contextFillRatio: 0.82,
        sessionAgeHours: 1.5,
        turnCount: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
    });
    expect(fillWatchWithDrift.level).toBe('rollover_recommended');
    expect(fillWatchWithDrift.reasons.map((r) => r.code)).toEqual([
      'memory_drift_compounded',
      'context_fill_high',
    ]);

    // Tier A compaction_floor_high + error_loop -> amplifies to alert
    const floorBloatWithDrift = evaluateSessionHygiene({
      sessionId: 'sess-floor-drift',
      telemetry: {
        compactionCount: 1,
        postCompactionFloorRatio: 0.36,
        sessionAgeHours: 1.5,
        turnCount: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
    });
    expect(floorBloatWithDrift.level).toBe('rollover_recommended');
    expect(floorBloatWithDrift.reasons.map((r) => r.code)).toEqual([
      'memory_drift_compounded',
      'compaction_floor_high',
    ]);
    expect(floorBloatWithDrift.reasons[0]?.severity).toBe('alert');
    expect(floorBloatWithDrift.summary).toContain('高水位叠加报错循环');
    expect(floorBloatWithDrift.summary).not.toContain('重复读');
  });

  it('escalates converged multi-watch sessions to rollover_recommended without 0.4s latency boundary flickering', () => {
    // Exact real-world compound case: >250K context + >2.5x latency 0.4s shy of 15s (14.6s) + >10 compactions + >50MB log
    const compound4Watch = evaluateSessionHygiene({
      sessionId: 'sess-compound-4-watch',
      telemetry: {
        compactionCount: 11,
        latestContextTokens: 280_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.28,
        postCompactionFloorTokens: 52_000,
        postCompactionFloorRatio: 0.052,
        recentCacheHitRatio: 0.96,
        recentUncachedTokens: 10_000,
        cacheMissStreak: 0,
        sessionAgeHours: 6.5,
        turnCount: 52,
        latencySampleCount: 14,
        earlyMedianLatencyMs: 5_400,
        recentMedianLatencyMs: 14_600,
        latencyDegradationRatio: 2.7,
        hasMemoryDriftAlert: false,
        model: 'gemini-4-neon-high',
      },
      footprint: makeFootprint({ totalBytes: 58 * MB, tempFileBytes: 0 }),
    });

    expect(compound4Watch.level).toBe('rollover_recommended');
    expect(compound4Watch.headline).toBe('建议切换新会话');
    expect(compound4Watch.reasons[0]?.code).toBe('multi_watch_compounded');
    expect(compound4Watch.reasons[0]?.severity).toBe('alert');
    expect(compound4Watch.reasons[0]?.detail).toContain('同时命中 4 项会话退化信号');
    expect(compound4Watch.reasons.slice(1).map((r) => r.code)).toEqual([
      'context_fill_high',
      'latency_degraded',
      'compaction_count_high',
      'disk_footprint_bloat',
    ]);
    expect(compound4Watch.reasons.slice(1).every((r) => r.severity === 'watch')).toBe(true);
    expect(compound4Watch.summary).toBe('4 项预警叠加 · 上下文 280K · 响应 14.6s');

    // Crossing the standalone 15.0s latency alert cutoff keeps level stable with no redundant multi_watch_compounded
    const crossed15s = evaluateSessionHygiene({
      sessionId: 'sess-compound-crossed-15s',
      telemetry: {
        compactionCount: 11,
        latestContextTokens: 280_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.28,
        sessionAgeHours: 6.5,
        turnCount: 52,
        latencySampleCount: 14,
        earlyMedianLatencyMs: 5_400,
        recentMedianLatencyMs: 15_000,
        latencyDegradationRatio: 2.78,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 58 * MB, tempFileBytes: 0 }),
    });
    expect(crossed15s.level).toBe('rollover_recommended');
    expect(crossed15s.reasons.map((r) => r.code)).not.toContain('multi_watch_compounded');
    expect(crossed15s.reasons.find((r) => r.code === 'latency_degraded')?.severity).toBe('alert');

    // Broad 4-watch cross-tier convergence (2 Tier A + 2 Tier B) even at moderate watch latency/compactions
    const broad4Watch = evaluateSessionHygiene({
      sessionId: 'sess-compound-4-moderate',
      telemetry: {
        compactionCount: 4,
        latestContextTokens: 260_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.26,
        sessionAgeHours: 3.5,
        turnCount: 44,
        latencySampleCount: 10,
        earlyMedianLatencyMs: 4_200,
        recentMedianLatencyMs: 9_000,
        latencyDegradationRatio: 2.14,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 54 * MB, tempFileBytes: 0 }),
    });
    expect(broad4Watch.level).toBe('rollover_recommended');
    expect(broad4Watch.reasons[0]?.code).toBe('multi_watch_compounded');

    // 3-Tier-A convergence (context_fill_high + cache_thrashing + latency_degraded) -> rollover_recommended
    const threeTierA = evaluateSessionHygiene({
      sessionId: 'sess-compound-3-tiera',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 280_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.28,
        recentCacheHitRatio: 0.30,
        recentUncachedTokens: 280_000,
        cacheMissStreak: 2,
        sessionAgeHours: 1.5,
        turnCount: 16,
        latencySampleCount: 10,
        earlyMedianLatencyMs: 4_000,
        recentMedianLatencyMs: 9_600,
        latencyDegradationRatio: 2.4,
        hasMemoryDriftAlert: false,
      },
    });
    expect(threeTierA.level).toBe('rollover_recommended');
    expect(threeTierA.reasons[0]?.code).toBe('multi_watch_compounded');
    expect(threeTierA.summary).toContain('3 项预警叠加');

    // 3-watch high-pressure: near-rollover latency (>=2.5x & >=12s) + context + disk (even when compactionCount < 4)
    const threeWatchNearLatency = evaluateSessionHygiene({
      sessionId: 'sess-compound-3-near-latency',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 270_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.27,
        sessionAgeHours: 3.0,
        turnCount: 45,
        latencySampleCount: 12,
        earlyMedianLatencyMs: 5_200,
        recentMedianLatencyMs: 14_200,
        latencyDegradationRatio: 2.73,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 60 * MB, tempFileBytes: 0 }),
    });
    expect(threeWatchNearLatency.level).toBe('rollover_recommended');
    expect(threeWatchNearLatency.reasons[0]?.code).toBe('multi_watch_compounded');

    // 3-watch high-pressure: near-rollover latency (14.6s, 2.7x, local cause 200K) + both Tier B watches (ctx < 250K)
    const nearLatencyWithBothTierB = evaluateSessionHygiene({
      sessionId: 'sess-compound-near-latency-tierb',
      telemetry: {
        compactionCount: 11,
        latestContextTokens: 200_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.20,
        sessionAgeHours: 5.0,
        turnCount: 50,
        latencySampleCount: 12,
        earlyMedianLatencyMs: 5_400,
        recentMedianLatencyMs: 14_600,
        latencyDegradationRatio: 2.7,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 62 * MB, tempFileBytes: 0 }),
    });
    expect(nearLatencyWithBothTierB.level).toBe('rollover_recommended');
    expect(nearLatencyWithBothTierB.reasons[0]?.code).toBe('multi_watch_compounded');

    // 3-watch high-pressure: severe chronic compaction (>=10) + 2 Tier A watches (even without disk watch / turns < 40)
    const threeWatchSevereCompaction = evaluateSessionHygiene({
      sessionId: 'sess-compound-3-severe-compaction',
      telemetry: {
        compactionCount: 11,
        latestContextTokens: 280_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.28,
        sessionAgeHours: 4.0,
        turnCount: 25,
        latencySampleCount: 12,
        earlyMedianLatencyMs: 3_600,
        recentMedianLatencyMs: 9_400,
        latencyDegradationRatio: 2.61,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 58 * MB, tempFileBytes: 0 }),
    });
    expect(threeWatchSevereCompaction.level).toBe('rollover_recommended');
    expect(threeWatchSevereCompaction.reasons[0]?.code).toBe('multi_watch_compounded');

    // 3-watch high-pressure: cache_thrashing + latency_degraded + Tier B compaction_count_high
    const threeWatchCacheLatency = evaluateSessionHygiene({
      sessionId: 'sess-compound-3-cache-latency',
      telemetry: {
        compactionCount: 5,
        latestContextTokens: 160_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.16,
        recentCacheHitRatio: 0.30,
        recentUncachedTokens: 270_000,
        cacheMissStreak: 2,
        sessionAgeHours: 2.5,
        turnCount: 28,
        latencySampleCount: 10,
        earlyMedianLatencyMs: 4_000,
        recentMedianLatencyMs: 9_200,
        latencyDegradationRatio: 2.3,
        hasMemoryDriftAlert: false,
      },
    });
    expect(threeWatchCacheLatency.level).toBe('rollover_recommended');
    expect(threeWatchCacheLatency.reasons[0]?.code).toBe('multi_watch_compounded');
  });

  it('guards multi-watch compound escalation against Tier-B-only, fast single-Tier-A, network congestion, and idle_cache_cold false positives', () => {
    // 1. Single Tier A (context_fill_high) + both Tier B watches, but fast latency & healthy cache -> stays watch
    const fastContextWithBothTierB = evaluateSessionHygiene({
      sessionId: 'sess-guard-fast-1-tiera',
      telemetry: {
        compactionCount: 12,
        latestContextTokens: 280_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.28,
        postCompactionFloorTokens: 42_000,
        postCompactionFloorRatio: 0.042,
        recentCacheHitRatio: 0.98,
        recentUncachedTokens: 5_000,
        cacheMissStreak: 0,
        sessionAgeHours: 6.0,
        turnCount: 60,
        latencySampleCount: 12,
        earlyMedianLatencyMs: 2_800,
        recentMedianLatencyMs: 3_400,
        latencyDegradationRatio: 1.21,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 85 * MB, tempFileBytes: 0 }),
    });
    expect(fastContextWithBothTierB.level).toBe('watch');
    expect(fastContextWithBothTierB.reasons.map((r) => r.code)).toEqual([
      'context_fill_high',
      'compaction_count_high',
      'disk_footprint_bloat',
    ]);

    // 2. Global network congestion suppresses latency_degraded on the 4-watch scenario -> stays watch (Hard Guard 1)
    const congested4Watch = evaluateSessionHygiene({
      sessionId: 'sess-guard-network-congestion',
      telemetry: {
        compactionCount: 11,
        latestContextTokens: 280_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.28,
        sessionAgeHours: 6.5,
        turnCount: 52,
        latencySampleCount: 14,
        earlyMedianLatencyMs: 5_400,
        recentMedianLatencyMs: 14_600,
        latencyDegradationRatio: 2.7,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 58 * MB, tempFileBytes: 0 }),
      globalNetworkCongestionDetected: true,
    });
    expect(congested4Watch.level).toBe('watch');
    expect(congested4Watch.reasons.map((r) => r.code)).not.toContain('latency_degraded');
    expect(congested4Watch.reasons.map((r) => r.code)).not.toContain('multi_watch_compounded');

    // 3. Pure Tier B extreme counts/size with 0 Tier A -> never escalates
    const extremeTierBOnly = evaluateSessionHygiene({
      sessionId: 'sess-guard-tierb-only',
      telemetry: {
        compactionCount: 15,
        latestContextTokens: 55_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.055,
        postCompactionFloorTokens: 45_000,
        postCompactionFloorRatio: 0.045,
        recentCacheHitRatio: 0.97,
        sessionAgeHours: 14,
        turnCount: 130,
        latencySampleCount: 12,
        earlyMedianLatencyMs: 2_500,
        recentMedianLatencyMs: 3_000,
        latencyDegradationRatio: 1.2,
        hasMemoryDriftAlert: false,
      },
      footprint: makeFootprint({ totalBytes: 210 * MB, tempFileBytes: 0 }),
    });
    expect(extremeTierBOnly.level).toBe('watch');
    expect(extremeTierBOnly.reasons.map((r) => r.code)).toEqual([
      'compaction_count_high',
      'disk_footprint_bloat',
    ]);

    // 4. Passive idle_cache_cold must never count toward compound escalation
    const idlePlus2ActiveWatches = evaluateSessionHygiene({
      sessionId: 'sess-guard-idle-not-counted',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 280_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.28,
        sessionAgeHours: 2.5,
        turnCount: 20,
        latencySampleCount: 10,
        earlyMedianLatencyMs: 5_000,
        recentMedianLatencyMs: 14_200,
        latencyDegradationRatio: 2.84,
        hasMemoryDriftAlert: false,
        lastCacheActivityTs: TS,
      },
      nowMs: TS + 20 * 60_000,
      isRunning: false,
      coldCacheAlertEnabled: true,
    });
    expect(idlePlus2ActiveWatches.level).toBe('watch');
    expect(idlePlus2ActiveWatches.reasons.map((r) => r.code)).toContain('idle_cache_cold');
    expect(idlePlus2ActiveWatches.reasons.map((r) => r.code)).not.toContain('multi_watch_compounded');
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
          postCompactionFloorRatio: 0.48,
          sessionAgeHours: 3.0,
          turnCount: 1,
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
          latestContextTokens: 170_000,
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
    expect(watchReport.headline).toBe('对话已闲置，开新窗更快');
    expect(watchReport.summary).toContain('已闲置 15 分钟');
    expect(watchReport.reasons[0]?.code).toBe('idle_cache_cold');
    expect(watchReport.reasons[0]?.severity).toBe('watch');

    // Enabled + >= 250k tokens + idle 25 min -> stays calm watch (never flashes red alert box)
    // and deduplicates context token size in summary even when context_fill_high also triggers.
    const heavyIdleReport = evaluateSessionHygiene({
      sessionId: 'sess-cold',
      telemetry: {
        ...telemetry,
        latestContextTokens: 320_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.32,
        compactionCount: 6,
      },
      nowMs: TS + 25 * 60_000 + 30_000,
      isRunning: false,
      coldCacheAlertEnabled: true,
    });
    expect(heavyIdleReport.level).toBe('watch');
    expect(heavyIdleReport.idleMinutes).toBe(25);
    expect(heavyIdleReport.headline).toBe('对话已闲置，开新窗更快');
    const coldReason = heavyIdleReport.reasons.find((r) => r.code === 'idle_cache_cold');
    expect(coldReason?.severity).toBe('watch');
    expect(heavyIdleReport.summary.match(/上下文 320K/gu)).toHaveLength(1);
    expect(heavyIdleReport.summary).not.toContain('已压缩 6 次');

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
          latestContextTokens: 260_000,
          contextWindowTokens: 1_000_000,
          contextFillRatio: 0.26,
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

  it('keeps chronic multi-compaction heavy-image sessions steadily at rollover_recommended when short-turn latency dips below 2.0x', () => {
    // Mirrors real `screenshot` turn 102: 17 active images + 9 compactions + 207K context + 9.0s (1.63x < 2.0x)
    const chronicDip = evaluateSessionHygiene({
      sessionId: 'sess-chronic-img-dip',
      telemetry: {
        compactionCount: 9,
        latestContextTokens: 206_920,
        contextWindowTokens: 512_000,
        contextFillRatio: 0.4041,
        postCompactionFloorTokens: 43_821,
        postCompactionFloorRatio: 0.0856,
        recentCacheHitRatio: 0.9873,
        recentUncachedTokens: 7_734,
        cacheMissStreak: 0,
        activeWindowImageCount: 17,
        sessionAgeHours: 247.8,
        turnCount: 102,
        earlyMedianLatencyMs: 5_530,
        recentMedianLatencyMs: 9_003,
        latencyDegradationRatio: 1.63,
        latencySampleCount: 67,
        hasMemoryDriftAlert: false,
      },
    });
    expect(chronicDip.level).toBe('rollover_recommended');
    const multimodal = chronicDip.reasons.find((r) => r.code === 'multimodal_bloat');
    expect(multimodal?.severity).toBe('alert');
    expect(multimodal?.detail).toContain('17 张图片');
    expect(multimodal?.detail).toContain('9 次');

    // Fresh session (< 4 compactions) with identical 17 images + 1.63x latency + 98% cache stays `watch`
    const freshSameImages = evaluateSessionHygiene({
      sessionId: 'sess-fresh-img-dip',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 206_920,
        contextWindowTokens: 512_000,
        contextFillRatio: 0.4041,
        recentCacheHitRatio: 0.9873,
        recentUncachedTokens: 7_734,
        cacheMissStreak: 0,
        activeWindowImageCount: 17,
        sessionAgeHours: 0.5,
        turnCount: 6,
        earlyMedianLatencyMs: 5_530,
        recentMedianLatencyMs: 9_003,
        latencyDegradationRatio: 1.63,
        latencySampleCount: 12,
        hasMemoryDriftAlert: false,
      },
    });
    expect(freshSameImages.level).toBe('watch');
    expect(freshSameImages.reasons.find((r) => r.code === 'multimodal_bloat')?.severity).toBe('watch');

    // Once compacted (activeWindowImageCount resets to 0), chronic image rollover clears cleanly
    const postCompact = evaluateSessionHygiene({
      sessionId: 'sess-chronic-img-cleared',
      telemetry: {
        compactionCount: 10,
        latestContextTokens: 48_000,
        contextWindowTokens: 512_000,
        contextFillRatio: 0.0938,
        postCompactionFloorTokens: 48_000,
        postCompactionFloorRatio: 0.0938,
        recentCacheHitRatio: 0.98,
        activeWindowImageCount: 0,
        sessionAgeHours: 248.0,
        turnCount: 103,
        earlyMedianLatencyMs: 5_530,
        recentMedianLatencyMs: 6_200,
        latencyDegradationRatio: 1.12,
        latencySampleCount: 69,
        hasMemoryDriftAlert: false,
      },
    });
    expect(postCompact.level).toBe('watch');
    expect(postCompact.reasons.some((r) => r.code === 'multimodal_bloat')).toBe(false);
  });
});
