import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  buildWorkspaceSummaries,
  classifyHygieneTraceTier,
  evaluateSessionHygiene,
} from '../../src/domain/index.js';
import type {
  ImmuneTraceRecord,
  SessionHygieneReport,
  SessionHygieneSuppressionInput,
  SessionHygieneTelemetry,
  TurnProjection,
} from '../../src/domain/types.js';

interface GoldenContractCase {
  readonly id: string;
  readonly description: string;
  readonly input: {
    readonly sessionId: string;
    readonly telemetry?: SessionHygieneTelemetry;
    readonly isRunning?: boolean;
    readonly isHeadlessSurface?: boolean;
    readonly coldCacheAlertEnabled?: boolean;
    readonly nowMs?: number;
    readonly suppression?: SessionHygieneSuppressionInput | null;
  };
  readonly expectedReport: SessionHygieneReport;
}

interface GoldenContractFile {
  readonly contractVersion: number;
  readonly cases: readonly GoldenContractCase[];
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = resolve(THIS_DIR, '../contracts/hygiene-decision-golden.json');

function loadGoldenCases(): GoldenContractFile {
  return JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as GoldenContractFile;
}

describe('Cross-language SSOT Golden Contract (tests/contracts/hygiene-decision-golden.json)', () => {
  const golden = loadGoldenCases();

  it('has contractVersion 1 and covers all core scenarios', () => {
    expect(golden.contractVersion).toBe(1);
    expect(golden.cases.length).toBeGreaterThanOrEqual(8);
  });

  for (const testCase of golden.cases) {
    it(`matches golden contract case: ${testCase.id}`, () => {
      const report = evaluateSessionHygiene({
        sessionId: testCase.input.sessionId,
        ...(testCase.input.telemetry !== undefined ? { telemetry: testCase.input.telemetry } : {}),
        ...(testCase.input.isRunning !== undefined ? { isRunning: testCase.input.isRunning } : {}),
        ...(testCase.input.isHeadlessSurface !== undefined
          ? { isHeadlessSurface: testCase.input.isHeadlessSurface }
          : {}),
        ...(testCase.input.coldCacheAlertEnabled !== undefined
          ? { coldCacheAlertEnabled: testCase.input.coldCacheAlertEnabled }
          : {}),
        ...(testCase.input.nowMs !== undefined ? { nowMs: testCase.input.nowMs } : {}),
        ...(testCase.input.suppression !== undefined && testCase.input.suppression !== null
          ? { suppression: testCase.input.suppression }
          : {}),
      });

      expect(report).toEqual(testCase.expectedReport);
      expect(report.decision).toBeDefined();
      expect(report.decision?.surfaces.collapsedPill).toBe(false);
      expect(report.decision?.surfaces.runningCardStrip).toBe(false);

      if (testCase.input.isRunning === true) {
        expect(report.decision?.surfaces).toEqual({
          collapsedPill: false,
          completionPeek: false,
          runningCardStrip: false,
          settledCardCallout: false,
        });
      }

      if ((testCase.input.telemetry?.activeWindowImageCount ?? 0) === 0) {
        const serializedCopy = JSON.stringify({
          headline: report.headline,
          summary: report.summary,
          reasons: report.reasons,
          copy: report.decision?.copy,
        });
        expect(serializedCopy).not.toContain('图片');
      }
    });
  }

  it('maintains cross-surface consistency across evaluateSessionHygiene, WorkWave, and classifyHygieneTraceTier', () => {
    for (const testCase of golden.cases) {
      const report = testCase.expectedReport;
      const tier = report.decision?.guidanceTier;
      if (tier === undefined || report.decision?.primaryReasonCode === undefined) {
        continue;
      }

      const trace: ImmuneTraceRecord = {
        traceId: `trace-${testCase.id}`,
        timestamp: 1_735_000_000_000,
        sessionId: report.sessionId,
        agent: 'antigravity',
        ruleId: report.decision.primaryReasonCode,
        category: 'hygiene',
        mode: 'alert',
        evidence: {
          citedFactIds: [],
          summary: report.summary,
          guidanceTier: tier,
          metrics: {
            ...report.decision.evidence.metrics,
            reasonCodes: report.reasons.map((r) => r.code).join(','),
          },
          thresholds: report.decision.evidence.thresholds,
        },
        counterfactual: { status: 'pending' },
        userFeedback: 'none',
      };

      expect(classifyHygieneTraceTier(trace)).toBe(tier);
    }
  });
});

describe('Session Hygiene Property Invariants', () => {
  it('Invariant 1 (Compaction Effectiveness Monotonicity): healthy floor + healthy cache NEVER mutates to new_session across k=0..20', () => {
    for (const floorRatio of [0.03, 0.097, 0.15, 0.25, 0.35]) {
      for (const fillRatio of [0.30, 0.74, 0.85, 0.89, 0.94]) {
        const windowTokens = 512_000;
        const latestContextTokens = Math.round(fillRatio * windowTokens);
        const postCompactionFloorTokens = Math.round(floorRatio * windowTokens);

        for (let k = 0; k <= 20; k += 1) {
          const report = evaluateSessionHygiene({
            sessionId: `inv-mono-f${floorRatio}-u${fillRatio}-k${k}`,
            telemetry: {
              compactionCount: k,
              latestContextTokens,
              contextWindowTokens: windowTokens,
              ...(k >= 1
                ? {
                    postCompactionFloorTokens,
                    postCompactionFloorRatio: floorRatio,
                    turnCountAtLastCompaction: 10,
                  }
                : {}),
              recentCacheHitRatio: 0.95,
              prefixRetentionRatio: 0.95,
              trailingPrefixMissStreak: 0,
              activeWindowImageCount: 9,
              sessionAgeHours: 8,
              turnCount: 30,
              latencySampleCount: 12,
              earlyMedianLatencyMs: 3_000,
              recentMedianLatencyMs: 12_000,
              latencyDegradationRatio: 4.0,
              hasMemoryDriftAlert: false,
            },
          });

          expect(report.decision?.recommendedAction).not.toBe('new_session');
          expect(report.level).not.toBe('rollover_recommended');
          expect(report.decision?.surfaces.completionPeek).toBe(false);
        }
      }
    }
  });

  it('Invariant 2 (Running Silence & Continuity): running state silences ALL surfaces while preserving recommendedAction across running->settled', () => {
    const telemetryVariants: readonly SessionHygieneTelemetry[] = [
      {
        compactionCount: 0,
        latestContextTokens: 184_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 8,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      {
        compactionCount: 3,
        latestContextTokens: 170_000,
        contextWindowTokens: 200_000,
        postCompactionFloorTokens: 112_000,
        postCompactionFloorRatio: 0.56,
        sessionAgeHours: 2,
        turnCount: 20,
        turnCountAtLastCompaction: 12,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
      {
        compactionCount: 0,
        latestContextTokens: 150_000,
        contextWindowTokens: 200_000,
        sessionAgeHours: 1,
        turnCount: 6,
        latencySampleCount: 0,
        hasMemoryDriftAlert: true,
      },
      {
        compactionCount: 4,
        latestContextTokens: 379_926,
        contextWindowTokens: 512_000,
        postCompactionFloorTokens: 49_800,
        postCompactionFloorRatio: 0.0973,
        activeWindowImageCount: 9,
        sessionAgeHours: 4,
        turnCount: 38,
        turnCountAtLastCompaction: 28,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    ];

    for (const telemetry of telemetryVariants) {
      const runningReport = evaluateSessionHygiene({
        sessionId: 'inv-cont',
        telemetry,
        isRunning: true,
        coldCacheAlertEnabled: false,
      });
      const settledReport = evaluateSessionHygiene({
        sessionId: 'inv-cont',
        telemetry,
        isRunning: false,
        coldCacheAlertEnabled: false,
      });

      expect(runningReport.decision?.surfaces).toEqual({
        collapsedPill: false,
        completionPeek: false,
        runningCardStrip: false,
        settledCardCallout: false,
      });
      expect(runningReport.decision?.recommendedAction).toBe(
        settledReport.decision?.recommendedAction,
      );
      if (runningReport.decision?.recommendedAction !== 'none') {
        expect(runningReport.decision?.suppressedReason).toBe('running_silent');
      }
    }

    // Continuity across 80% -> 95% fill ratio: never disappears or flips to new_session at 90%
    for (const ratio of [0.85, 0.88, 0.90, 0.92, 0.95]) {
      const tokens = Math.round(ratio * 512_000);
      const report = evaluateSessionHygiene({
        sessionId: 'inv-fill-sweep',
        telemetry: {
          compactionCount: 4,
          latestContextTokens: tokens,
          contextWindowTokens: 512_000,
          postCompactionFloorTokens: 49_800,
          postCompactionFloorRatio: 0.0973,
          sessionAgeHours: 3,
          turnCount: 25,
          turnCountAtLastCompaction: 15,
          latencySampleCount: 0,
          hasMemoryDriftAlert: false,
        },
        isRunning: false,
      });
      expect(report.decision?.recommendedAction).toBe('compact');
      expect(report.decision?.surfaces.settledCardCallout).toBe(true);
      expect(report.decision?.surfaces.runningCardStrip).toBe(false);
    }
  });

  it('Invariant 3 (Collapsed Pill Permanently False & Effective Window >= Context): holds across all states and WorkWave integration', () => {
    const turn: TurnProjection = {
      id: 't1',
      turnIndex: 0,
      userPrompt: 'test',
      startedAt: 1_735_000_000_000,
      endedAt: 1_735_000_010_000,
      isRunning: false,
      dominantPhase: 'mutating',
      evidenceLevel: 'verified_pass',
      microSteps: [],
      episodeIds: ['ep1'],
      representativeEpisodeId: 'ep1',
      actionCount: 1,
      mutationCount: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      probeCount: 0,
      toolsUsed: {},
      touchedFiles: ['src/a.ts'],
      inspectedFiles: [],
      activeAlertCount: 0,
      contentHash: 'h1',
    };

    const workspaces = buildWorkspaceSummaries([
      {
        sessionId: 'inv-ws-1',
        agentType: 'claude-code',
        cwd: '/Users/dev/app',
        projectName: 'app',
        liveState: 'idle',
        lastActivityAt: 1_735_000_010_000,
        headline: 'done',
        projection: {
          sessionId: 'inv-ws-1',
          agentType: 'claude-code',
          cwd: '/Users/dev/app',
          lifecycleState: 'idle',
          health: 'healthy',
          currentTurnPrompt: 'test',
          episodes: [],
          turns: [turn],
          alerts: [],
          annotations: [],
          summary: {
            totalTurns: 1,
            totalFacts: 1,
            totalActions: 1,
            totalMutations: 1,
            totalVerifies: 1,
            verifyPassCount: 1,
            verifyFailCount: 0,
            probeCount: 0,
            errorCount: 0,
            compactionCount: 0,
            uniqueTouchedFiles: ['src/a.ts'],
            durationMs: 10_000,
            unverifiedMutationsRemaining: 0,
          },
          hygieneTelemetry: {
            compactionCount: 0,
            latestContextTokens: 250_000,
            model: 'claude-sonnet-4-6',
            sessionAgeHours: 1,
            turnCount: 1,
            latencySampleCount: 0,
            hasMemoryDriftAlert: true,
          },
          pendingL2Triggers: [],
        },
      },
    ]);

    const waveHygiene = workspaces[0]?.waves[0]?.sessionHygiene;
    expect(waveHygiene).toBeDefined();
    expect(waveHygiene?.contextWindowTokens).toBe(1_000_000);
    expect(waveHygiene?.decision?.effectiveWindowTokens).toBeGreaterThanOrEqual(250_000);
    expect(waveHygiene?.decision?.surfaces.collapsedPill).toBe(false);
    expect(waveHygiene?.decision?.surfaces.runningCardStrip).toBe(false);
  });
});
