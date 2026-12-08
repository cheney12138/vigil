import {
  probeEntriesForCommand,
  type PsProcessEntry,
} from '../../src/adapters/process-probe/index.js';
import {
  AnomalyEngine,
  SessionEngine,
  buildWorkspaceSummaries,
  evaluateSessionHygiene,
  evaluateStopAttribution,
} from '../../src/domain/index.js';
import type { WorkWaveSessionInput } from '../../src/domain/index.js';
import type {
  FactEvent,
  SessionDiskFootprint,
  SessionProjection,
  TurnProjection,
} from '../../src/domain/types.js';
import type { GoldenCase } from './golden-eval.js';

const BASE_TS = 1_736_000_000_000;
const DEMO_CWD = '/Users/dev/work/demo-repo';
const DEMO_PROJECT = 'demo-repo';
const MB = 1024 * 1024;

function runEngine(facts: readonly FactEvent[]): SessionProjection {
  const engine = new SessionEngine();
  engine.appendAll(facts);
  return engine.getProjection();
}

function toWaveSessionInput(
  projection: SessionProjection,
  overrides: Partial<WorkWaveSessionInput> = {},
): WorkWaveSessionInput {
  const latestTurn = projection.turns[projection.turns.length - 1];
  return {
    sessionId: projection.sessionId,
    agentType: projection.agentType,
    cwd: projection.cwd,
    projectName: DEMO_PROJECT,
    liveState: projection.lifecycleState,
    lastActivityAt: latestTurn?.endedAt ?? latestTurn?.startedAt ?? BASE_TS,
    headline: latestTurn?.assistantSummary ?? 'Idle',
    projection,
    ...overrides,
  };
}

function makeSyntheticTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: 'Implement feature',
    startedAt: BASE_TS,
    endedAt: BASE_TS + 30_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 4,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: ['src/feature.ts'],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-golden-turn',
    ...overrides,
  };
}

function makeSyntheticProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-synthetic',
    agentType: 'pi',
    cwd: DEMO_CWD,
    lifecycleState: 'idle',
    health: 'healthy',
    currentTurnPrompt: '',
    episodes: [],
    turns: [],
    alerts: [],
    annotations: [],
    summary: {
      totalTurns: 1,
      totalFacts: 4,
      totalActions: 4,
      totalMutations: 1,
      totalVerifies: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      probeCount: 0,
      errorCount: 0,
      compactionCount: 0,
      uniqueTouchedFiles: ['src/feature.ts'],
      durationMs: 30_000,
      unverifiedMutationsRemaining: 0,
    },
    pendingL2Triggers: [],
    ...overrides,
  };
}

export const GOLDEN_CASES: readonly GoldenCase[] = [
  // 1. Subagent 503 auto-retry recovered cleanly -> no false stopAttribution
  {
    id: 'subagent-503-auto-retry-recovered',
    title: 'Subagent transient HTTP 503 recovered 4s later produces no stopAttribution',
    category: 'stop_attribution',
    run: () => {
      const projection = runEngine([
        {
          id: 'g1-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-01',
          agentType: 'antigravity',
          cwd: DEMO_CWD,
        },
        {
          id: 'g1-prompt',
          parentId: 'g1-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: 'Run module verification and report back to coordinator',
        },
        {
          id: 'g1-send-start',
          parentId: 'g1-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g1-send',
          tool: 'send_message',
          category: 'other',
        },
        {
          id: 'g1-send-end',
          parentId: 'g1-send-start',
          ts: BASE_TS + 2_500,
          kind: 'action_finished',
          callId: 'call-g1-send',
          tool: 'send_message',
          isError: false,
        },
        {
          id: 'g1-err-503',
          parentId: 'g1-send-end',
          ts: BASE_TS + 4_000,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'API error (attempt 1): HTTP 503',
          model: 'gemini-3-flash',
        },
        {
          id: 'g1-recover',
          parentId: 'g1-err-503',
          ts: BASE_TS + 8_000,
          kind: 'assistant_note',
          text: 'PLANNER_RESPONSE: Verification passed and report delivered.',
          hasThinking: false,
          stopReason: 'stop',
          model: 'gemini-3-flash',
          outputTokens: 32,
          totalTokens: 18_500,
        },
      ]);

      const turn = projection.turns[0];
      return {
        stopAttributionKind: turn?.stopAttribution?.kind ?? null,
        health: projection.health,
      };
    },
    expect: {
      stopAttributionKind: null,
      health: 'healthy',
    },
  },

  // 2. Orchestrated wave where child worker errored, master settled with verified_pass
  {
    id: 'orchestrated-child-error-master-settled',
    title: 'Orchestrated wave ignores child llm_api_error when orchestrator settles with verified_pass',
    category: 'stop_attribution',
    run: () => {
      const orchProjection = runEngine([
        {
          id: 'g2-m-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-02-orch',
          agentType: 'antigravity',
          cwd: DEMO_CWD,
        },
        {
          id: 'g2-m-prompt',
          parentId: 'g2-m-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: 'Coordinate worker refactor and verify test suite',
        },
        {
          id: 'g2-m-sub-start',
          parentId: 'g2-m-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g2-sub',
          tool: 'invoke_subagent',
          category: 'other',
          subagentName: 'worker-a',
        },
        {
          id: 'g2-m-sub-end',
          parentId: 'g2-m-sub-start',
          ts: BASE_TS + 45_000,
          kind: 'action_finished',
          callId: 'call-g2-sub',
          tool: 'invoke_subagent',
          isError: false,
        },
        {
          id: 'g2-m-test-start',
          parentId: 'g2-m-sub-end',
          ts: BASE_TS + 46_000,
          kind: 'action_started',
          callId: 'call-g2-test',
          tool: 'run_command',
          category: 'verify',
          command: 'npx vitest run',
        },
        {
          id: 'g2-m-test-end',
          parentId: 'g2-m-test-start',
          ts: BASE_TS + 52_000,
          kind: 'action_finished',
          callId: 'call-g2-test',
          tool: 'run_command',
          isError: false,
        },
        {
          id: 'g2-m-done',
          parentId: 'g2-m-test-end',
          ts: BASE_TS + 55_000,
          kind: 'assistant_note',
          text: 'All changes verified cleanly with vitest.',
          hasThinking: false,
          stopReason: 'stop',
          model: 'gemini-3-pro',
          outputTokens: 48,
          totalTokens: 90_000,
        },
      ]);

      const childProjection = runEngine([
        {
          id: 'g2-c-meta',
          parentId: null,
          ts: BASE_TS + 3_000,
          kind: 'session_meta',
          sessionId: 'sess-golden-02-child',
          agentType: 'pi',
          cwd: DEMO_CWD,
        },
        {
          id: 'g2-c-prompt',
          parentId: 'g2-c-meta',
          ts: BASE_TS + 3_100,
          kind: 'user_prompt',
          text: 'Refactor helper module',
        },
        {
          id: 'g2-c-edit-start',
          parentId: 'g2-c-prompt',
          ts: BASE_TS + 4_000,
          kind: 'action_started',
          callId: 'call-g2-c-edit',
          tool: 'edit',
          category: 'mutate',
          targetPath: 'src/helper.ts',
        },
        {
          id: 'g2-c-edit-end',
          parentId: 'g2-c-edit-start',
          ts: BASE_TS + 5_000,
          kind: 'action_finished',
          callId: 'call-g2-c-edit',
          tool: 'edit',
          isError: false,
        },
        {
          id: 'g2-c-err',
          parentId: 'g2-c-edit-end',
          ts: BASE_TS + 20_000,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'HTTP 503 Service Unavailable',
          model: 'gemini-3-flash',
        },
      ]);

      const workspaces = buildWorkspaceSummaries([
        toWaveSessionInput(orchProjection),
        toWaveSessionInput(childProjection, { parentSessionId: 'sess-golden-02-orch' }),
      ]);
      const wave = workspaces[0]?.waves[0];

      return {
        waveMode: wave?.mode,
        stopAttributionKind: wave?.stopAttribution?.kind ?? null,
        health: wave?.health,
      };
    },
    expect: {
      waveMode: 'parallel_wave',
      stopAttributionKind: null,
      health: 'healthy',
    },
  },

  // 3. Orchestrated wave where orchestrator itself hit mid-turn 503
  {
    id: 'orchestrated-master-midturn-503',
    title: 'Orchestrated wave surfaces red retryable llm_api_error when orchestrator hits mid-turn 503',
    category: 'stop_attribution',
    run: () => {
      const orchProjection = runEngine([
        {
          id: 'g3-m-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-03-orch',
          agentType: 'antigravity',
          cwd: DEMO_CWD,
        },
        {
          id: 'g3-m-prompt',
          parentId: 'g3-m-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: 'Orchestrate release prep across packages',
        },
        {
          id: 'g3-m-edit-start',
          parentId: 'g3-m-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g3-edit',
          tool: 'edit_file',
          category: 'mutate',
          targetPath: 'src/release.ts',
        },
        {
          id: 'g3-m-edit-end',
          parentId: 'g3-m-edit-start',
          ts: BASE_TS + 3_000,
          kind: 'action_finished',
          callId: 'call-g3-edit',
          tool: 'edit_file',
          isError: false,
        },
        {
          id: 'g3-m-err',
          parentId: 'g3-m-edit-end',
          ts: BASE_TS + 30_000,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'HTTP 503 Upstream unavailable',
          model: 'gemini-3-pro',
        },
      ]);

      const childProjection = runEngine([
        {
          id: 'g3-c-meta',
          parentId: null,
          ts: BASE_TS + 2_500,
          kind: 'session_meta',
          sessionId: 'sess-golden-03-child',
          agentType: 'pi',
          cwd: DEMO_CWD,
        },
        {
          id: 'g3-c-prompt',
          parentId: 'g3-c-meta',
          ts: BASE_TS + 2_600,
          kind: 'user_prompt',
          text: 'Check workspace status',
        },
        {
          id: 'g3-c-read-start',
          parentId: 'g3-c-prompt',
          ts: BASE_TS + 3_000,
          kind: 'action_started',
          callId: 'call-g3-c-read',
          tool: 'read',
          category: 'inspect',
          targetPath: 'package.json',
        },
        {
          id: 'g3-c-read-end',
          parentId: 'g3-c-read-start',
          ts: BASE_TS + 3_500,
          kind: 'action_finished',
          callId: 'call-g3-c-read',
          tool: 'read',
          isError: false,
        },
        {
          id: 'g3-c-done',
          parentId: 'g3-c-read-end',
          ts: BASE_TS + 5_000,
          kind: 'assistant_note',
          text: 'Checked package.json.',
          hasThinking: false,
          stopReason: 'stop',
        },
      ]);

      const workspaces = buildWorkspaceSummaries([
        toWaveSessionInput(orchProjection),
        toWaveSessionInput(childProjection, { parentSessionId: 'sess-golden-03-orch' }),
      ]);
      const wave = workspaces[0]?.waves[0];

      return {
        waveMode: wave?.mode,
        stopAttributionKind: wave?.stopAttribution?.kind ?? null,
        stopAttributionSeverity: wave?.stopAttribution?.severity,
        retryable: wave?.stopAttribution?.retryable,
        health: wave?.health,
      };
    },
    expect: {
      waveMode: 'parallel_wave',
      stopAttributionKind: 'llm_api_error',
      stopAttributionSeverity: 'red',
      retryable: true,
      health: 'alert',
    },
  },

  // 4. Tail 503 after verified_pass -> amber, completedBeforeStop: true, retryable: false, watch
  {
    id: 'tail-503-after-verified-pass',
    title: 'Tail 503 after edit + passing vitest downgrades to amber completedBeforeStop with watch health',
    category: 'stop_attribution',
    run: () => {
      const projection = runEngine([
        {
          id: 'g4-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-04',
          agentType: 'pi',
          cwd: DEMO_CWD,
        },
        {
          id: 'g4-prompt',
          parentId: 'g4-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: 'Fix parser edge case and run tests',
        },
        {
          id: 'g4-edit-start',
          parentId: 'g4-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g4-edit',
          tool: 'edit',
          category: 'mutate',
          targetPath: 'src/parser.ts',
        },
        {
          id: 'g4-edit-end',
          parentId: 'g4-edit-start',
          ts: BASE_TS + 3_000,
          kind: 'action_finished',
          callId: 'call-g4-edit',
          tool: 'edit',
          isError: false,
        },
        {
          id: 'g4-test-start',
          parentId: 'g4-edit-end',
          ts: BASE_TS + 4_000,
          kind: 'action_started',
          callId: 'call-g4-test',
          tool: 'bash',
          category: 'verify',
          command: 'npx vitest run tests/parser.test.ts',
        },
        {
          id: 'g4-test-end',
          parentId: 'g4-test-start',
          ts: BASE_TS + 8_000,
          kind: 'action_finished',
          callId: 'call-g4-test',
          tool: 'bash',
          isError: false,
        },
        {
          id: 'g4-tail-503',
          parentId: 'g4-test-end',
          ts: BASE_TS + 10_000,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'HTTP 503 Service Unavailable',
          model: 'claude-sonnet-4',
        },
      ]);

      const workspaces = buildWorkspaceSummaries([toWaveSessionInput(projection)]);
      const wave = workspaces[0]?.waves[0];

      return {
        stopAttributionKind: wave?.stopAttribution?.kind ?? null,
        stopAttributionSeverity: wave?.stopAttribution?.severity,
        completedBeforeStop: Boolean(wave?.stopAttribution?.completedBeforeStop),
        retryable: wave?.stopAttribution?.retryable,
        health: wave?.health,
      };
    },
    expect: {
      stopAttributionKind: 'llm_api_error',
      stopAttributionSeverity: 'amber',
      completedBeforeStop: true,
      retryable: false,
      health: 'watch',
    },
  },

  // 5. Tail 503 after mcak release 0.1.3 -> amber, completedBeforeStop: true, irreversibleCommand recorded
  {
    id: 'tail-503-after-mcak-release',
    title: 'Tail 503 after successful mcak release 0.1.3 captures irreversibleCommand and stays non-retryable',
    category: 'stop_attribution',
    run: () => {
      const projection = runEngine([
        {
          id: 'g5-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-05',
          agentType: 'pi',
          cwd: DEMO_CWD,
        },
        {
          id: 'g5-prompt',
          parentId: 'g5-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: 'Package release 0.1.3',
        },
        {
          id: 'g5-rel-start',
          parentId: 'g5-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g5-rel',
          tool: 'bash',
          category: 'other',
          command: 'mcak release 0.1.3',
        },
        {
          id: 'g5-rel-end',
          parentId: 'g5-rel-start',
          ts: BASE_TS + 20_000,
          kind: 'action_finished',
          callId: 'call-g5-rel',
          tool: 'bash',
          isError: false,
        },
        {
          id: 'g5-tail-503',
          parentId: 'g5-rel-end',
          ts: BASE_TS + 22_000,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'HTTP 503 Service Unavailable',
          model: 'claude-sonnet-4',
        },
      ]);

      const attr = projection.turns[0]?.stopAttribution;
      return {
        stopAttributionKind: attr?.kind ?? null,
        stopAttributionSeverity: attr?.severity,
        completedBeforeStop: Boolean(attr?.completedBeforeStop),
        retryable: attr?.retryable,
        irreversibleCommand: attr?.irreversibleCommand,
      };
    },
    expect: {
      stopAttributionKind: 'llm_api_error',
      stopAttributionSeverity: 'amber',
      completedBeforeStop: true,
      retryable: false,
      irreversibleCommandIncludes: 'mcak release 0.1.3',
    },
  },

  // 6. Tail 503 after dry-run or failed push -> stays red, retryable: true, completedBeforeStop: false
  {
    id: 'tail-503-after-dry-run-or-failed-push',
    title: '503 after git push --dry-run (exit 0) and failed git push (exit 1) stays red and retryable',
    category: 'stop_attribution',
    run: () => {
      const facts: FactEvent[] = [
        {
          id: 'g6-prompt',
          parentId: null,
          ts: BASE_TS,
          kind: 'user_prompt',
          text: 'Verify dry-run push and push main',
        },
        {
          id: 'g6-dry-start',
          parentId: 'g6-prompt',
          ts: BASE_TS + 1_000,
          kind: 'action_started',
          callId: 'call-g6-dry',
          tool: 'bash',
          category: 'other',
          command: 'git push --dry-run origin main',
        },
        {
          id: 'g6-dry-end',
          parentId: 'g6-dry-start',
          ts: BASE_TS + 2_000,
          kind: 'action_finished',
          callId: 'call-g6-dry',
          tool: 'bash',
          isError: false,
        },
        {
          id: 'g6-push-start',
          parentId: 'g6-dry-end',
          ts: BASE_TS + 3_000,
          kind: 'action_started',
          callId: 'call-g6-push',
          tool: 'bash',
          category: 'other',
          command: 'git push origin main',
        },
        {
          id: 'g6-push-end',
          parentId: 'g6-push-start',
          ts: BASE_TS + 4_000,
          kind: 'action_finished',
          callId: 'call-g6-push',
          tool: 'bash',
          isError: true,
          errorSummary: 'failed to push some refs',
        },
        {
          id: 'g6-err-503',
          parentId: 'g6-push-end',
          ts: BASE_TS + 6_000,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'HTTP 503 Service Unavailable',
          model: 'claude-sonnet-4',
        },
      ];

      const attr = evaluateStopAttribution({ facts, isRunning: false });
      return {
        stopAttributionKind: attr?.kind ?? null,
        stopAttributionSeverity: attr?.severity,
        retryable: attr?.retryable,
        completedBeforeStop: Boolean(attr?.completedBeforeStop),
      };
    },
    expect: {
      stopAttributionKind: 'llm_api_error',
      stopAttributionSeverity: 'red',
      retryable: true,
      completedBeforeStop: false,
    },
  },

  // 7. Mid-turn 503 after unverified edit -> red, retryable: true
  {
    id: 'midturn-503-unverified',
    title: 'Mid-turn 503 after editing source without running tests stays red and retryable',
    category: 'stop_attribution',
    run: () => {
      const projection = runEngine([
        {
          id: 'g7-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-07',
          agentType: 'pi',
          cwd: DEMO_CWD,
        },
        {
          id: 'g7-prompt',
          parentId: 'g7-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: 'Update retry backoff',
        },
        {
          id: 'g7-edit-start',
          parentId: 'g7-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g7-edit',
          tool: 'edit',
          category: 'mutate',
          targetPath: 'src/retry.ts',
        },
        {
          id: 'g7-edit-end',
          parentId: 'g7-edit-start',
          ts: BASE_TS + 3_000,
          kind: 'action_finished',
          callId: 'call-g7-edit',
          tool: 'edit',
          isError: false,
        },
        {
          id: 'g7-err-503',
          parentId: 'g7-edit-end',
          ts: BASE_TS + 5_000,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'HTTP 503 Service Unavailable',
          model: 'gemini-3-flash',
        },
      ]);

      const attr = projection.turns[0]?.stopAttribution;
      return {
        stopAttributionKind: attr?.kind ?? null,
        stopAttributionSeverity: attr?.severity,
        retryable: attr?.retryable,
      };
    },
    expect: {
      stopAttributionKind: 'llm_api_error',
      stopAttributionSeverity: 'red',
      retryable: true,
    },
  },

  // 8. Long idle gap between turns -> independent single_turn waves, NO bogus parallel_wave merge
  {
    id: 'long-idle-gap-no-bogus-parallel-merge',
    title: 'Multi-turn session resuming after 3h idle gap is not merged with unrelated older session',
    category: 'wave_clustering',
    run: () => {
      const t1145 = BASE_TS;
      const t1150 = t1145 + 5 * 60 * 1000;
      const t1458 = t1145 + 193 * 60 * 1000;

      const sessionA = toWaveSessionInput(
        makeSyntheticProjection({
          sessionId: 'sess-golden-08-a',
          lifecycleState: 'thinking',
          turns: [
            makeSyntheticTurn({
              id: 't-a1',
              turnIndex: 0,
              userPrompt: 'Audit caching layer',
              startedAt: t1145,
              endedAt: t1145 + 90_000,
              isRunning: false,
            }),
            makeSyntheticTurn({
              id: 't-a2',
              turnIndex: 1,
              userPrompt: 'Continue caching optimization after lunch',
              startedAt: t1458,
              endedAt: undefined,
              isRunning: true,
            }),
          ],
        }),
        {
          liveState: 'thinking',
          lastActivityAt: t1458 + 20_000,
        },
      );

      const sessionB = toWaveSessionInput(
        makeSyntheticProjection({
          sessionId: 'sess-golden-08-b',
          lifecycleState: 'idle',
          turns: [
            makeSyntheticTurn({
              id: 't-b1',
              turnIndex: 0,
              userPrompt: 'Inspect build config',
              startedAt: t1150,
              endedAt: t1150 + 60_000,
              isRunning: false,
            }),
          ],
        }),
        {
          liveState: 'idle',
          lastActivityAt: t1150 + 60_000,
        },
      );

      const workspaces = buildWorkspaceSummaries([sessionA, sessionB]);
      const waves = workspaces[0]?.waves ?? [];
      const hasParallel = waves.some((w) => w.mode === 'parallel_wave');

      return {
        waveCount: waves.length,
        waveMode: hasParallel ? 'parallel_wave' : (waves[0]?.mode ?? 'single_turn'),
      };
    },
    expect: {
      waveCount: 3,
      waveMode: 'single_turn',
    },
  },

  // 9. Pi skill XML prompt with truncated tail -> cleaned title without <skill / </skill>
  {
    id: 'pi-skill-xml-prompt-cleaned',
    title: 'Pi prompt starting with <skill name="rkm"> and truncated XML tail cleans cleanly',
    category: 'wave_clustering',
    run: () => {
      const projection = runEngine([
        {
          id: 'g9-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-09',
          agentType: 'pi',
          cwd: DEMO_CWD,
        },
        {
          id: 'g9-prompt',
          parentId: 'g9-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: '<skill name="rkm" location="/Users/dev/.config/skills/rkm/SKILL.md">\n# RKM Documentation Skill\nRead or sync docs...\n<truncated_without_closing_tag',
        },
        {
          id: 'g9-read-start',
          parentId: 'g9-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g9-read',
          tool: 'read',
          category: 'inspect',
          targetPath: 'README.md',
        },
        {
          id: 'g9-read-end',
          parentId: 'g9-read-start',
          ts: BASE_TS + 2_500,
          kind: 'action_finished',
          callId: 'call-g9-read',
          tool: 'read',
          isError: false,
        },
        {
          id: 'g9-done',
          parentId: 'g9-read-end',
          ts: BASE_TS + 4_000,
          kind: 'assistant_note',
          text: 'Reviewed README documentation.',
          hasThinking: false,
          stopReason: 'stop',
        },
      ]);

      const workspaces = buildWorkspaceSummaries([toWaveSessionInput(projection)]);
      const wave = workspaces[0]?.waves[0];
      const displayTitle =
        wave !== undefined && wave.title.trim().length > 0 ? wave.title : (wave?.userPrompt ?? '');

      return {
        title: displayTitle,
        waveMode: wave?.mode,
      };
    },
    expect: {
      waveMode: 'single_turn',
      titleContains: ['rkm'],
      titleNotContains: ['<skill', '</skill>'],
    },
  },

  // 10. Orchestrator at 45% (230K/512K) + subagent at 82% (164K/200K) -> no watermark hijack
  {
    id: 'subagent-high-context-no-watermark-hijack',
    title: 'Orchestrated wave uses orchestrator context fill (45%) and resists child watermark hijack (82%)',
    category: 'telemetry_hygiene',
    run: () => {
      const orchProjection = runEngine([
        {
          id: 'g10-m-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-golden-10-orch',
          agentType: 'antigravity',
          cwd: DEMO_CWD,
        },
        {
          id: 'g10-m-prompt',
          parentId: 'g10-m-meta',
          ts: BASE_TS + 1_000,
          kind: 'user_prompt',
          text: 'Delegate log analysis to subagent',
        },
        {
          id: 'g10-m-sub-start',
          parentId: 'g10-m-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          callId: 'call-g10-sub',
          tool: 'invoke_subagent',
          category: 'other',
          subagentName: 'analyzer',
        },
        {
          id: 'g10-m-sub-end',
          parentId: 'g10-m-sub-start',
          ts: BASE_TS + 40_000,
          kind: 'action_finished',
          callId: 'call-g10-sub',
          tool: 'invoke_subagent',
          isError: false,
        },
        {
          id: 'g10-m-note',
          parentId: 'g10-m-sub-end',
          ts: BASE_TS + 42_000,
          kind: 'assistant_note',
          text: 'Synthesized findings.',
          hasThinking: false,
          stopReason: 'stop',
          model: 'gemini-3-pro',
          modelContextWindow: 512_000,
          outputTokens: 1_000,
          totalTokens: 231_000,
        },
      ]);

      const childProjection = runEngine([
        {
          id: 'g10-c-meta',
          parentId: null,
          ts: BASE_TS + 3_000,
          kind: 'session_meta',
          sessionId: 'sess-golden-10-child',
          agentType: 'pi',
          cwd: DEMO_CWD,
        },
        {
          id: 'g10-c-prompt',
          parentId: 'g10-c-meta',
          ts: BASE_TS + 3_100,
          kind: 'user_prompt',
          text: 'Scan large fixture',
        },
        {
          id: 'g10-c-read-start',
          parentId: 'g10-c-prompt',
          ts: BASE_TS + 4_000,
          kind: 'action_started',
          callId: 'call-g10-c-read',
          tool: 'read',
          category: 'inspect',
          targetPath: 'src/large.ts',
        },
        {
          id: 'g10-c-read-end',
          parentId: 'g10-c-read-start',
          ts: BASE_TS + 5_000,
          kind: 'action_finished',
          callId: 'call-g10-c-read',
          tool: 'read',
          isError: false,
        },
        {
          id: 'g10-c-note',
          parentId: 'g10-c-read-end',
          ts: BASE_TS + 35_000,
          kind: 'assistant_note',
          text: 'Completed scan.',
          hasThinking: false,
          stopReason: 'stop',
          model: 'claude-sonnet-4',
          modelContextWindow: 200_000,
          outputTokens: 1_000,
          totalTokens: 165_000,
        },
      ]);

      const workspaces = buildWorkspaceSummaries([
        toWaveSessionInput(orchProjection),
        toWaveSessionInput(childProjection, { parentSessionId: 'sess-golden-10-orch' }),
      ]);
      const wave = workspaces[0]?.waves[0];

      return {
        waveMode: wave?.mode,
        contextFillRatio: wave?.liveTelemetry?.contextFillRatio,
      };
    },
    expect: {
      waveMode: 'parallel_wave',
      contextFillRatioMin: 0.4,
      contextFillRatioMax: 0.5,
    },
  },

  // 11. Active build subtree (mcak release / xcodebuild / swiftc) -> active_build_tree
  {
    id: 'active-build-tree-not-stalled',
    title: 'Active mcak release + xcodebuild + swiftc process subtree resolves as active_build_tree',
    category: 'stalled_probe',
    run: () => {
      const entries: PsProcessEntry[] = [
        {
          pid: 4100,
          ppid: 1,
          cpuPercent: 0.0,
          state: 'S',
          command: '/bin/bash /opt/homebrew/bin/mcak release 0.1.3',
        },
        {
          pid: 4101,
          ppid: 4100,
          cpuPercent: 18.4,
          state: 'R',
          command: 'xcodebuild -project Vigil.xcodeproj -scheme Vigil build',
        },
        {
          pid: 4102,
          ppid: 4101,
          cpuPercent: 74.2,
          state: 'R',
          command: 'swiftc -module-name Vigil -O Sources/App.swift',
        },
      ];

      const probe = probeEntriesForCommand(entries, {
        command: 'mcak release 0.1.3',
        commandKey: 'mcak release',
        cwd: DEMO_CWD,
      });

      return {
        probeVerdict: probe.verdict,
      };
    },
    expect: {
      probeVerdict: 'active_build_tree',
    },
  },

  // 12. Hung command sleeping at 0.0% CPU in S state -> waiting_io_or_input
  {
    id: 'hung-command-waiting-io-detected',
    title: 'Sleeping curl command at 0.0% CPU in S state detects waiting_io_or_input',
    category: 'stalled_probe',
    run: () => {
      const entries: PsProcessEntry[] = [
        {
          pid: 5201,
          ppid: 1,
          cpuPercent: 0.0,
          state: 'S',
          command: 'curl https://example.com',
        },
      ];

      const probe = probeEntriesForCommand(entries, {
        command: 'curl https://example.com',
        commandKey: 'curl',
        cwd: DEMO_CWD,
      });

      return {
        probeVerdict: probe.verdict,
      };
    },
    expect: {
      probeVerdict: 'waiting_io_or_input',
    },
  },

  // 13. 3 parallel read/edit calls dispatched before first error observed -> 0 FP error_loop
  {
    id: 'parallel-tool-error-batch-single-attempt',
    title: 'Three parallel read_file/edit_file errors from one batch count as 1 attempt (no false error_loop)',
    category: 'error_loop',
    run: () => {
      const facts: FactEvent[] = [
        {
          id: 'g13-prompt',
          parentId: null,
          ts: BASE_TS,
          kind: 'user_prompt',
          text: 'Inspect and update three config files in parallel',
        },
        {
          id: 'g13-s1',
          parentId: 'g13-prompt',
          ts: BASE_TS + 100,
          kind: 'action_started',
          callId: 'c1',
          tool: 'read_file',
          category: 'inspect',
          targetPath: 'src/a.ts',
        },
        {
          id: 'g13-s2',
          parentId: 'g13-prompt',
          ts: BASE_TS + 101,
          kind: 'action_started',
          callId: 'c2',
          tool: 'read_file',
          category: 'inspect',
          targetPath: 'src/b.ts',
        },
        {
          id: 'g13-s3',
          parentId: 'g13-prompt',
          ts: BASE_TS + 102,
          kind: 'action_started',
          callId: 'c3',
          tool: 'edit_file',
          category: 'mutate',
          targetPath: 'src/c.ts',
        },
        {
          id: 'g13-e1',
          parentId: 'g13-s1',
          ts: BASE_TS + 500,
          kind: 'action_finished',
          callId: 'c1',
          tool: 'read_file',
          isError: true,
          errorSummary: 'ENOENT: no such file or directory, open src/a.ts',
        },
        {
          id: 'g13-e2',
          parentId: 'g13-s2',
          ts: BASE_TS + 501,
          kind: 'action_finished',
          callId: 'c2',
          tool: 'read_file',
          isError: true,
          errorSummary: 'ENOENT: no such file or directory, open src/b.ts',
        },
        {
          id: 'g13-e3',
          parentId: 'g13-s3',
          ts: BASE_TS + 502,
          kind: 'action_finished',
          callId: 'c3',
          tool: 'edit_file',
          isError: true,
          errorSummary: 'ENOENT: no such file or directory, open src/c.ts',
        },
      ];

      const engine = new AnomalyEngine();
      const result = engine.evaluate({
        sessionId: 'sess-golden-13',
        userPrompt: 'Inspect and update three config files in parallel',
        facts,
        episodes: [
          {
            id: 'ep-g13',
            turnIndex: 0,
            phase: 'exploring',
            startedAt: BASE_TS + 100,
            endedAt: BASE_TS + 502,
            actionCount: 3,
            toolsUsed: { read_file: 2, edit_file: 1 },
            mutationCount: 1,
            verifyPassCount: 0,
            verifyFailCount: 0,
            probeCount: 0,
            touchedFiles: [],
            inspectedFiles: ['src/a.ts', 'src/b.ts'],
            factIds: facts.map((f) => f.id),
            evidenceLevel: 'unverified_mutation',
            ruleAlerts: [],
          },
        ],
      });

      const hasErrorLoop = result.alerts.some((alert) => alert.code === 'error_loop');
      return { hasErrorLoop };
    },
    expect: {
      hasErrorLoop: false,
    },
  },

  // 14. Hygiene V4 high compaction count with clean 9.5% floor -> watch (NOT rollover_recommended)
  {
    id: 'hygiene-v4-high-compaction-clean-floor',
    title: 'High compaction (12x, 170 turns) with clean 9.5% floor and 98.6% cache stays at watch',
    category: 'telemetry_hygiene',
    run: () => {
      const footprint: SessionDiskFootprint = {
        sessionFileBytes: 28 * MB,
        artifactDirBytes: 3 * MB,
        tempFileCount: 0,
        tempFileBytes: 0,
        totalBytes: 31 * MB,
        inspectPath: '/Users/dev/.agent/sessions/sess-golden-14.jsonl',
        trashablePaths: [],
        measuredAt: BASE_TS,
      };

      const report = evaluateSessionHygiene({
        sessionId: 'sess-golden-14',
        telemetry: {
          compactionCount: 12,
          turnCount: 170,
          contextWindowTokens: 512_000,
          latestContextTokens: 48_640,
          contextFillRatio: 0.095,
          postCompactionFloorTokens: 48_640,
          postCompactionFloorRatio: 0.095,
          recentCacheHitRatio: 0.986,
          recentUncachedTokens: 4_200,
          cacheMissStreak: 0,
          activeWindowImageCount: 1,
          sessionAgeHours: 8.5,
          latencySampleCount: 12,
          earlyMedianLatencyMs: 2_500,
          recentMedianLatencyMs: 3_150,
          latencyDegradationRatio: 1.26,
          hasMemoryDriftAlert: false,
          model: 'gemini-3-pro',
        },
        footprint,
      });

      return {
        hygieneLevel: report.level,
      };
    },
    expect: {
      hygieneLevel: 'watch',
    },
  },
];
