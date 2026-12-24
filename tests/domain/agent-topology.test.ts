import { describe, expect, it } from 'vitest';

import {
  buildAgentTopologyTree,
  refreshTopologyFileConflicts,
  type TopologyNodeReconcileInput,
  type TopologyWorkerInput,
} from '../../src/domain/agent-topology.js';
import type {
  AgentTopologyNode,
  FileConflictDetail,
  SubagentActivity,
  SubagentReconciliationReport,
  TurnProjection,
} from '../../src/domain/types.js';

const BASE_TS = 1_735_000_000_000;

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '执行子任务',
    startedAt: BASE_TS,
    endedAt: BASE_TS + 30_000,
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

function makeWorker(overrides: Partial<TopologyWorkerInput> = {}): TopologyWorkerInput {
  return {
    sessionId: 'worker-1',
    agentType: 'claude',
    label: 'Worker 1',
    liveState: 'idle',
    isRunning: false,
    health: 'healthy',
    phase: 'mutating',
    startedAt: BASE_TS,
    endedAt: BASE_TS + 30_000,
    errorCount: 0,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/a.ts'],
    ...overrides,
  };
}

describe('buildAgentTopologyTree', () => {
  it('returns undefined for a single plain session with no subagents', () => {
    const tree = buildAgentTopologyTree({
      waveId: 'wave-single',
      nowMs: BASE_TS + 60_000,
      workers: [makeWorker({ sessionId: 'solo-1', label: 'Solo Session' })],
    });
    expect(tree).toBeUndefined();

    const emptyTree = buildAgentTopologyTree({
      waveId: 'wave-empty',
      nowMs: BASE_TS + 60_000,
      workers: [],
    });
    expect(emptyTree).toBeUndefined();
  });

  it('builds a 2-level orchestrator + 3 parallel workers tree with pre-order sorting and exact depths', () => {
    const nowMs = BASE_TS + 100_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-2-level',
      nowMs,
      orchestratorSessionId: 'orch-1',
      workers: [
        // Out of chronological order on purpose to verify sorting
        makeWorker({
          sessionId: 'w-b',
          role: 'worker',
          label: 'Track B',
          startedAt: BASE_TS + 2_000,
          endedAt: BASE_TS + 32_000,
        }),
        makeWorker({
          sessionId: 'w-a2',
          role: 'worker',
          label: 'Track A2',
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 21_000,
        }),
        makeWorker({
          sessionId: 'orch-1',
          role: 'orchestrator',
          agentType: 'antigravity',
          label: '主控调度',
          startedAt: BASE_TS,
          endedAt: undefined,
          isRunning: true,
          liveState: 'executing_tool',
          touchedFiles: [],
          verifyPassCount: 0,
        }),
        makeWorker({
          sessionId: 'w-a1',
          role: 'worker',
          label: 'Track A1',
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 11_000,
        }),
      ],
    });

    expect(tree).toBeDefined();
    expect(tree?.rootNodeId).toBe('orch-1');
    expect(tree?.summary.totalNodes).toBe(4);
    expect(tree?.summary.maxDepth).toBe(1);
    expect(tree?.summary.runningNodes).toBe(1);

    // Pre-order: orch-1 (0), then w-a1 (1000, 'w-a1' < 'w-a2'), w-a2 (1000), w-b (2000)
    expect(tree?.nodes.map((n) => [n.id, n.depth, n.parentId, n.kind])).toEqual([
      ['orch-1', 0, undefined, 'orchestrator'],
      ['w-a1', 1, 'orch-1', 'worker'],
      ['w-a2', 1, 'orch-1', 'worker'],
      ['w-b', 1, 'orch-1', 'worker'],
    ]);
  });

  it('builds a 3-level nested tree (orchestrator -> child -> grandchild) with maxDepth === 2', () => {
    const nowMs = BASE_TS + 120_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-3-level',
      nowMs,
      workers: [
        makeWorker({
          sessionId: 'grandchild-1',
          parentSessionId: 'child-1',
          label: 'Grandchild 1',
          startedAt: BASE_TS + 15_000,
          endedAt: BASE_TS + 95_000,
        }),
        makeWorker({
          sessionId: 'child-2',
          parentSessionId: 'orch',
          label: 'Child 2',
          startedAt: BASE_TS + 8_000,
          endedAt: BASE_TS + 28_000,
        }),
        makeWorker({
          sessionId: 'child-1',
          parentSessionId: 'orch',
          label: 'Child 1',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 100_000,
        }),
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Orchestrator',
          startedAt: BASE_TS,
          endedAt: BASE_TS + 110_000,
        }),
      ],
    });

    expect(tree).toBeDefined();
    expect(tree?.summary.maxDepth).toBe(2);
    expect(tree?.nodes.map((n) => [n.id, n.depth, n.parentId])).toEqual([
      ['orch', 0, undefined],
      ['child-1', 1, 'orch'],
      ['grandchild-1', 2, 'child-1'],
      ['child-2', 1, 'orch'],
    ]);
    expect(tree?.summary.criticalPathNodeIds).toEqual(['orch', 'child-1', 'grandchild-1']);
    expect(tree?.summary.criticalPathMs).toBe(110_000);
  });

  it('breaks parent cycles safely (A->B->A and self-parent A->A) without infinite recursion or dropped nodes', () => {
    const nowMs = BASE_TS + 50_000;

    // Case 1: Explicit orchestrator + 2-node mutual cycle + self-parent
    const cyclicWithOrch = buildAgentTopologyTree({
      waveId: 'wave-cycle-1',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Orch',
          startedAt: BASE_TS,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'node-a',
          parentSessionId: 'node-b',
          label: 'Node A',
          startedAt: BASE_TS + 1_000,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'node-b',
          parentSessionId: 'node-a',
          label: 'Node B',
          startedAt: BASE_TS + 2_000,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'node-self',
          parentSessionId: 'node-self',
          label: 'Self Parent',
          startedAt: BASE_TS + 3_000,
          endedAt: nowMs,
        }),
      ],
    });

    expect(cyclicWithOrch).toBeDefined();
    expect(cyclicWithOrch?.summary.totalNodes).toBe(4);
    const ids1 = new Set(cyclicWithOrch?.nodes.map((n) => n.id));
    expect(ids1).toEqual(new Set(['orch', 'node-a', 'node-b', 'node-self']));
    for (const node of cyclicWithOrch?.nodes ?? []) {
      expect(Number.isFinite(node.depth)).toBe(true);
      expect(node.parentId).not.toBe(node.id);
    }

    // Case 2: Pure 2-node cycle without orchestrator (A->B, B->A)
    const pureCycle = buildAgentTopologyTree({
      waveId: 'wave-cycle-2',
      nowMs,
      workers: [
        makeWorker({
          sessionId: 'a',
          parentSessionId: 'b',
          label: 'Peer A',
          startedAt: BASE_TS,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'b',
          parentSessionId: 'a',
          label: 'Peer B',
          startedAt: BASE_TS + 1_000,
          endedAt: nowMs,
        }),
      ],
    });

    expect(pureCycle).toBeDefined();
    expect(pureCycle?.rootNodeId).toBe('a');
    expect(pureCycle?.summary.totalNodes).toBe(2);
    expect(pureCycle?.nodes.map((n) => [n.id, n.depth, n.parentId])).toEqual([
      ['a', 0, undefined],
      ['b', 1, 'a'],
    ]);
  });

  it('deduplicates in-session subagents against real workers and filters bare 36-char UUID placeholders', () => {
    const nowMs = BASE_TS + 40_000;
    const subagents: SubagentActivity[] = [
      // 1. Matches worker by >=8 char prefix ID overlap (case-insensitive) -> drop
      {
        id: 'ABCDEF12',
        name: '并行子任务',
        taskSnippet: '已由真实会话承载',
        status: 'done',
        startedAt: BASE_TS + 1_000,
        endedAt: BASE_TS + 10_000,
      },
      // 2. Matches worker by non-generic exact label -> drop
      {
        id: 'sub-label-match',
        name: 'Track 1B Reconciler',
        taskSnippet: '核验逻辑',
        status: 'running',
        startedAt: BASE_TS + 2_000,
      },
      // 3. Bare 36-char UUID placeholder with empty taskSnippet -> filter out
      {
        id: 'sub-uuid-empty',
        name: '12345678-1234-4234-8234-1234567890ab',
        taskSnippet: '   ',
        status: 'done',
        startedAt: BASE_TS + 2_500,
      },
      // 4. Bare 36-char UUID placeholder where taskSnippet === name -> filter out
      {
        id: 'sub-uuid-dup',
        name: '87654321-1234-4234-8234-1234567890ab',
        taskSnippet: '87654321-1234-4234-8234-1234567890ab',
        status: 'done',
        startedAt: BASE_TS + 2_600,
      },
      // 5. Generic name that does NOT match any worker ID -> survives!
      {
        id: 'sub-generic-survives',
        name: '并行子任务',
        taskSnippet: '调研代码结构',
        status: 'done',
        startedAt: BASE_TS + 3_000,
        endedAt: BASE_TS + 12_000,
      },
      // 6. Distinct named subagent -> survives!
      {
        id: 'sub-unique',
        name: 'Schema Checker',
        taskSnippet: '检查类型定义',
        status: 'fail',
        startedAt: BASE_TS + 4_000,
        endedAt: BASE_TS + 14_000,
      },
    ];

    const tree = buildAgentTopologyTree({
      waveId: 'wave-dedup',
      nowMs,
      orchestratorSessionId: 'orch-main',
      workers: [
        makeWorker({
          sessionId: 'orch-main',
          role: 'orchestrator',
          label: '主控',
          startedAt: BASE_TS,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'abcdef12-9999-4000-8000-ffffffffffff',
          role: 'worker',
          label: 'Track 1A',
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 15_000,
        }),
        makeWorker({
          sessionId: 'worker-reconciler',
          role: 'worker',
          label: 'Track 1B Reconciler',
          startedAt: BASE_TS + 2_000,
          isRunning: true,
          endedAt: undefined,
          liveState: 'thinking',
        }),
      ],
      inSessionSubagents: subagents,
    });

    expect(tree).toBeDefined();
    expect(tree?.nodes.map((n) => [n.id, n.kind, n.status])).toEqual([
      ['orch-main', 'orchestrator', 'done'],
      ['abcdef12-9999-4000-8000-ffffffffffff', 'worker', 'done'],
      ['worker-reconciler', 'worker', 'running'],
      ['subagent:sub-generic-survives', 'in_session_subagent', 'done'],
      ['subagent:sub-unique', 'in_session_subagent', 'failed'],
    ]);
  });

  it('identifies critical path, stalled bottleneck (Priority 1), and slow-outlier bottleneck (Priority 2)', () => {
    // Priority 1: Stalled bottleneck beats slow siblings
    const now1 = BASE_TS + 250_000;
    const stalledTree = buildAgentTopologyTree({
      waveId: 'wave-stalled',
      nowMs: now1,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: '主控',
          startedAt: BASE_TS,
          endedAt: undefined,
          isRunning: true,
          liveState: 'executing_tool',
        }),
        makeWorker({
          sessionId: 'w-fast',
          label: 'Fast Worker',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 35_000,
        }),
        makeWorker({
          sessionId: 'w-slow-ok',
          label: 'Slow Benign Worker',
          startedAt: BASE_TS + 5_000,
          endedAt: undefined,
          isRunning: true,
          liveState: 'stalled',
          stalledActionability: 'wait_for_timeout',
        }),
        makeWorker({
          sessionId: 'w-stalled',
          label: 'Track 2B',
          startedAt: BASE_TS + 5_000,
          endedAt: undefined,
          isRunning: true,
          liveState: 'stalled',
          stalledActionability: 'action_required',
          turn: makeTurn({ currentStepStartedAt: BASE_TS + 50_000 }),
        }),
      ],
    });

    expect(stalledTree).toBeDefined();
    expect(stalledTree?.summary.stalledNodes).toBe(1);
    expect(stalledTree?.summary.bottleneckNodeId).toBe('w-stalled');
    expect(stalledTree?.summary.bottleneckSummary).toBe('Track 2B 拖慢整波（阻塞 3m 20s）');

    const stalledNode = stalledTree?.nodes.find((n) => n.id === 'w-stalled');
    const slowBenignNode = stalledTree?.nodes.find((n) => n.id === 'w-slow-ok');
    expect(stalledNode?.status).toBe('stalled');
    expect(stalledNode?.attribution.blockedMs).toBe(200_000);
    expect(stalledNode?.attribution.activeMs).toBe(45_000);
    expect(stalledNode?.attribution.isBottleneck).toBe(true);
    expect(stalledNode?.attribution.bottleneckReason).toBe('阻塞 3m 20s · 拖慢整波进度');

    expect(slowBenignNode?.status).toBe('slow');
    expect(slowBenignNode?.attribution.blockedMs).toBe(0);
    expect(slowBenignNode?.attribution.isBottleneck).toBe(false);

    // Priority 2: Slow outlier (>= 60s, >= 45% durationShare, >= 1.8x sibling median)
    const now2 = BASE_TS + 130_000;
    const outlierTree = buildAgentTopologyTree({
      waveId: 'wave-outlier',
      nowMs: now2,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: '主控',
          startedAt: BASE_TS,
          endedAt: BASE_TS + 130_000,
        }),
        makeWorker({
          sessionId: 'w-1',
          label: 'Branch 1',
          startedAt: BASE_TS + 10_000,
          endedAt: BASE_TS + 20_000, // 10s
        }),
        makeWorker({
          sessionId: 'w-2',
          label: 'Branch 2',
          startedAt: BASE_TS + 10_000,
          endedAt: BASE_TS + 30_000, // 20s (median = 20s)
        }),
        makeWorker({
          sessionId: 'w-outlier',
          label: 'Heavy Branch',
          startedAt: BASE_TS + 10_000,
          endedAt: BASE_TS + 110_000, // 100s -> 100 / 130 = 76.9% >= 45%, >= 1.8 * 20s
        }),
      ],
    });

    expect(outlierTree).toBeDefined();
    expect(outlierTree?.summary.criticalPathNodeIds).toEqual(['orch', 'w-outlier']);
    expect(outlierTree?.summary.criticalPathMs).toBe(130_000);
    expect(outlierTree?.summary.bottleneckNodeId).toBe('w-outlier');
    expect(outlierTree?.summary.bottleneckSummary).toBe('Heavy Branch 拖慢整波（耗时占比 77%）');

    const outlierNode = outlierTree?.nodes.find((n) => n.id === 'w-outlier');
    expect(outlierNode?.attribution.isCriticalPath).toBe(true);
    expect(outlierNode?.attribution.isBottleneck).toBe(true);
    expect(outlierNode?.attribution.durationShare).toBe(0.7692);
    expect(outlierNode?.attribution.bottleneckReason).toBe('耗时占比 77% · 明显慢于其他并行分支');
  });

  it('attributes tokens, estimatedCostUsd, contextFillRatio and shares, omitting when telemetry is absent', () => {
    const nowMs = BASE_TS + 60_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-telemetry',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Orch',
          startedAt: BASE_TS,
          endedAt: nowMs,
          turn: makeTurn({
            telemetry: {
              inputTokens: 100_000,
              outputTokens: 10_000,
              totalTokens: 110_000,
              llmCalls: 3,
              latestContextTokens: 80_000,
              latestModel: 'claude-sonnet-4', // $3/M in, $15/M out, 200k window
            },
          }),
        }),
        makeWorker({
          sessionId: 'w-claude',
          label: 'Claude Worker',
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 31_000,
          turn: makeTurn({
            telemetry: {
              inputTokens: 80_000,
              outputTokens: 10_000,
              totalTokens: 90_000,
              llmCalls: 2,
              latestContextTokens: 50_000,
              latestModel: 'claude-sonnet-4',
            },
          }),
        }),
        makeWorker({
          sessionId: 'w-no-telemetry',
          label: 'No Telemetry Worker',
          startedAt: BASE_TS + 2_000,
          endedAt: BASE_TS + 22_000,
          turn: makeTurn({ telemetry: undefined }),
        }),
      ],
    });

    expect(tree).toBeDefined();
    const orchNode = tree?.nodes.find((n) => n.id === 'orch');
    const claudeNode = tree?.nodes.find((n) => n.id === 'w-claude');
    const noTelNode = tree?.nodes.find((n) => n.id === 'w-no-telemetry');

    // Orch cost = (100_000 * 3 + 10_000 * 15) / 1_000_000 = 0.45
    // Claude worker cost = (80_000 * 3 + 10_000 * 15) / 1_000_000 = 0.39
    // Total tokens = 200_000, Total cost = 0.84
    expect(orchNode?.attribution.totalTokens).toBe(110_000);
    expect(orchNode?.attribution.tokenShare).toBe(0.55);
    expect(orchNode?.attribution.estimatedCostUsd).toBe(0.45);
    expect(orchNode?.attribution.costShare).toBe(0.5357);
    expect(orchNode?.attribution.contextFillRatio).toBe(0.4);

    expect(claudeNode?.attribution.totalTokens).toBe(90_000);
    expect(claudeNode?.attribution.tokenShare).toBe(0.45);
    expect(claudeNode?.attribution.estimatedCostUsd).toBe(0.39);
    expect(claudeNode?.attribution.costShare).toBe(0.4643);
    expect(claudeNode?.attribution.contextFillRatio).toBe(0.25);

    expect(noTelNode?.attribution.totalTokens).toBeUndefined();
    expect(noTelNode?.attribution.tokenShare).toBeUndefined();
    expect(noTelNode?.attribution.estimatedCostUsd).toBeUndefined();
    expect(noTelNode?.attribution.costShare).toBeUndefined();
    expect(noTelNode?.attribution.contextFillRatio).toBeUndefined();
  });

  it('maps file conflicts, runs injected reconcileNode & buildRemediationPrompt, and refreshes conflicts cleanly', () => {
    const nowMs = BASE_TS + 50_000;
    const initialConflicts: FileConflictDetail[] = [
      {
        filePath: 'src/shared.ts',
        fileName: 'shared.ts',
        sessionIds: ['w-1', 'w-2'],
        agentLabels: ['W1', 'W2'],
      },
    ];

    const reconcileNode = (ctx: TopologyNodeReconcileInput): SubagentReconciliationReport => {
      if (ctx.id === 'w-2') {
        return {
          verdict: 'unverified_claim',
          summary: '改 1 个 TS 文件 · 末次改动后 0 次校验',
          claimedCompleted: true,
          mutatedSourceFiles: ctx.touchedFiles.length,
          verifyPassCount: ctx.verifyPassCount,
          verifyFailCount: ctx.verifyFailCount,
        };
      }
      return {
        verdict: 'verified_pass',
        summary: '校验通过',
        claimedCompleted: true,
        mutatedSourceFiles: ctx.touchedFiles.length,
        verifyPassCount: ctx.verifyPassCount,
        verifyFailCount: ctx.verifyFailCount,
      };
    };

    const buildPrompt = (
      node: AgentTopologyNode,
      ctx?: { readonly waveTitle?: string },
    ): string | undefined => {
      const parts: string[] = [];
      if (node.conflictingFiles !== undefined && node.conflictingFiles.length > 0) {
        parts.push(`冲突:${node.conflictingFiles.join(',')}`);
      }
      if (node.reconciliation.verdict === 'unverified_claim') {
        parts.push(`未验真:${node.label}`);
      }
      if (parts.length === 0) {
        return undefined;
      }
      return `[${ctx?.waveTitle ?? 'wave'}] ${parts.join(' | ')}`;
    };

    const tree = buildAgentTopologyTree({
      waveId: 'wave-conflicts',
      waveTitle: 'M6 Build',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Orch',
          startedAt: BASE_TS,
          endedAt: nowMs,
          touchedFiles: [],
        }),
        makeWorker({
          sessionId: 'w-1',
          label: 'W1',
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 20_000,
          touchedFiles: ['src/shared.ts'],
        }),
        makeWorker({
          sessionId: 'w-2',
          label: 'W2',
          startedAt: BASE_TS + 2_000,
          endedAt: BASE_TS + 25_000,
          touchedFiles: ['src/shared.ts'],
          verifyPassCount: 0,
        }),
      ],
      fileConflicts: initialConflicts,
      reconcileNode,
      buildRemediationPrompt: buildPrompt,
    });

    expect(tree).toBeDefined();
    expect(tree?.summary.discrepancyNodes).toBe(1);
    expect(tree?.nodes.find((n) => n.id === 'orch')?.conflictingFiles).toBeUndefined();
    expect(tree?.nodes.find((n) => n.id === 'orch')?.remediationPrompt).toBeUndefined();
    expect(tree?.nodes.find((n) => n.id === 'w-1')?.conflictingFiles).toEqual(['src/shared.ts']);
    expect(tree?.nodes.find((n) => n.id === 'w-1')?.remediationPrompt).toBe(
      '[M6 Build] 冲突:src/shared.ts',
    );
    expect(tree?.nodes.find((n) => n.id === 'w-2')?.remediationPrompt).toBe(
      '[M6 Build] 冲突:src/shared.ts | 未验真:W2',
    );

    // Now refresh conflicts: w-1 no longer conflicts, w-2 conflicts on src/other.ts + src/alpha.ts
    const refreshed = refreshTopologyFileConflicts(
      tree!,
      [
        {
          filePath: 'src/other.ts',
          fileName: 'other.ts',
          sessionIds: ['w-2', 'orch'],
          agentLabels: ['W2', 'Orch'],
        },
        {
          filePath: 'src/alpha.ts',
          fileName: 'alpha.ts',
          sessionIds: ['w-2'],
          agentLabels: ['W2'],
        },
      ],
      buildPrompt,
      'M6 Refresh',
    );

    // Original tree remains untouched (pure)
    expect(tree?.nodes.find((n) => n.id === 'w-1')?.conflictingFiles).toEqual(['src/shared.ts']);

    // Refreshed tree reflects updated conflicts & prompts
    expect(refreshed.nodes.find((n) => n.id === 'w-1')?.conflictingFiles).toBeUndefined();
    expect(refreshed.nodes.find((n) => n.id === 'w-1')?.remediationPrompt).toBeUndefined();
    expect(refreshed.nodes.find((n) => n.id === 'w-2')?.conflictingFiles).toEqual([
      'src/alpha.ts',
      'src/other.ts',
    ]);
    expect(refreshed.nodes.find((n) => n.id === 'w-2')?.remediationPrompt).toBe(
      '[M6 Refresh] 冲突:src/alpha.ts,src/other.ts | 未验真:W2',
    );
    expect(refreshed.nodes.find((n) => n.id === 'orch')?.conflictingFiles).toEqual([
      'src/other.ts',
    ]);
  });

  it('supports peer parallel waves without an orchestrator and covers waiting_user/aborted/failed + default reconciliation', () => {
    const nowMs = BASE_TS + 100_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-peers',
      nowMs,
      workers: [
        makeWorker({
          sessionId: 'peer-1',
          label: 'Peer 1',
          liveState: 'waiting_user',
          isRunning: true,
          startedAt: BASE_TS,
          endedAt: undefined,
          touchedFiles: [],
          verifyPassCount: 0,
          turn: makeTurn({ currentStepStartedAt: BASE_TS + 60_000 }),
        }),
        makeWorker({
          sessionId: 'peer-2',
          label: 'Peer 2',
          liveState: 'aborted',
          isRunning: false,
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 25_000,
          touchedFiles: ['src/x.ts'],
          verifyPassCount: 0,
        }),
        makeWorker({
          sessionId: 'peer-3',
          label: 'Peer 3',
          liveState: 'idle',
          isRunning: false,
          health: 'alert',
          startedAt: BASE_TS + 10_000,
          endedAt: BASE_TS + 40_000,
          touchedFiles: [],
          verifyPassCount: 0,
          verifyFailCount: 1,
        }),
      ],
    });

    expect(tree).toBeDefined();
    expect(tree?.rootNodeId).toBe('peer-1');
    expect(tree?.summary.maxDepth).toBe(0);
    expect(tree?.summary.runningNodes).toBe(1);
    expect(tree?.nodes.map((n) => [n.id, n.depth, n.status, n.reconciliation.verdict])).toEqual([
      ['peer-1', 0, 'waiting_user', 'in_progress'],
      ['peer-2', 0, 'aborted', 'unknown'],
      ['peer-3', 0, 'failed', 'read_only'],
    ]);
    expect(tree?.nodes[0]?.attribution.blockedMs).toBe(40_000);
    expect(tree?.nodes[0]?.attribution.activeMs).toBe(60_000);
    expect(tree?.summary.criticalPathNodeIds).toEqual(['peer-1']);
    expect(tree?.summary.criticalPathMs).toBe(100_000);
  });

  it('disambiguates colliding sibling labels with shared long prefixes while preserving non-colliding siblings and fallback when no diff exists', () => {
    const nowMs = BASE_TS + 60_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-sibling-disambig',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Antigravity 主控',
          startedAt: BASE_TS,
          endedAt: nowMs,
          touchedFiles: [],
        }),
        makeWorker({
          sessionId: 'w-1',
          role: 'worker',
          label: 'Theme C · Silk Horizo',
          taskSnippet: 'Theme C · Silk Horizon · Track 1 · 顶栏滑块与交互细节',
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 20_000,
        }),
        makeWorker({
          sessionId: 'w-2',
          role: 'worker',
          label: 'Theme C · Silk Horizo',
          taskSnippet: 'Theme C · Silk Horizon · Track 2 · 外壳流光与动效',
          startedAt: BASE_TS + 2_000,
          endedAt: BASE_TS + 25_000,
        }),
        makeWorker({
          sessionId: 'w-3',
          role: 'worker',
          label: 'Theme C · Silk Horizo',
          taskSnippet: 'Theme C · Silk Horizon · Track 3 · 面板布局优化',
          startedAt: BASE_TS + 3_000,
          endedAt: BASE_TS + 30_000,
        }),
        makeWorker({
          sessionId: 'w-other',
          role: 'worker',
          label: '单元测试回归',
          taskSnippet: '运行全量 vitest 与 typecheck',
          startedAt: BASE_TS + 4_000,
          endedAt: BASE_TS + 35_000,
        }),
      ],
      inSessionSubagents: [
        {
          id: 'sub-1',
          name: 'Codebase Researcher',
          taskSnippet: '分析 prompt-cleaner.ts 截断逻辑',
          status: 'done',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 15_000,
        },
        {
          id: 'sub-2',
          name: 'Codebase Researcher',
          taskSnippet: '检查 agent-topology.ts 节点渲染',
          status: 'running',
          startedAt: BASE_TS + 6_000,
        },
      ],
    });

    expect(tree).toBeDefined();
    const labelOf = (id: string) => tree?.nodes.find((n) => n.id === id)?.label;

    expect(labelOf('w-1')).toContain('Track 1 · 顶栏滑块');
    expect(labelOf('w-2')).toContain('Track 2 · 外壳流光与动效');
    expect(labelOf('w-3')).toContain('Track 3 · 面板布局优化');
    expect(new Set([labelOf('w-1'), labelOf('w-2'), labelOf('w-3')]).size).toBe(3);
    for (const id of ['w-1', 'w-2', 'w-3']) {
      const lbl = labelOf(id) ?? '';
      expect(lbl.length).toBeLessThanOrEqual(40);
      expect(lbl).not.toContain('Horizo');
    }
    expect(labelOf('w-other')).toBe('单元测试回归');

    expect(labelOf('subagent:sub-1')).not.toBe(labelOf('subagent:sub-2'));
    expect(labelOf('subagent:sub-1')).toContain('prompt-cleaner.ts');
    expect(labelOf('subagent:sub-2')).toContain('agent-topology.ts');

    // When siblings have identical labels and no differentiating taskSnippet, preserve original labels.
    const noDiffTree = buildAgentTopologyTree({
      waveId: 'wave-no-diff',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: '主控',
          startedAt: BASE_TS,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'same-1',
          role: 'worker',
          label: 'Theme C · Silk Horizon',
          taskSnippet: 'Theme C · Silk Horizon',
          startedAt: BASE_TS + 1_000,
        }),
        makeWorker({
          sessionId: 'same-2',
          role: 'worker',
          label: 'Theme C · Silk Horizon',
          startedAt: BASE_TS + 2_000,
        }),
      ],
    });
    expect(noDiffTree?.nodes.find((n) => n.id === 'same-1')?.label).toBe('Theme C · Silk Horizon');
    expect(noDiffTree?.nodes.find((n) => n.id === 'same-2')?.label).toBe('Theme C · Silk Horizon');
  });

  it('preserves distinct Swarm roster labels and avoids dangling # splits when disambiguating colliding siblings', () => {
    const nowMs = BASE_TS + 60_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-swarm-distinct-labels',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'coordinator',
          startedAt: BASE_TS,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'w-core',
          role: 'worker',
          label: 'fix-settings-core',
          taskSnippet: [
            'You are an implementation worker in `/Users/dev/work/agentBuild`.',
            '',
            '## Context & References',
            'Read board message #4 (`read_board{seqs:[4]}`) for the full audit of A1 in `SettingsStore.swift`.',
            'Persist the toggle state across launches in 「设置 → 通用」.',
          ].join('\n'),
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 20_000,
        }),
        makeWorker({
          sessionId: 'w-llm',
          role: 'worker',
          label: 'fix-settings-llm',
          taskSnippet: [
            'You are an implementation worker in `/Users/dev/work/agentBuild`.',
            '',
            '## Context & References',
            'Read board message #4 (`read_board{seqs:[4]}`) for the full audit of B1 in `LlmSettingsView.swift`.',
            'Fix the inverted switch polarity in 「AI 模型与用途设置 → 单条经验复核与改写」.',
          ].join('\n'),
          startedAt: BASE_TS + 2_000,
          endedAt: BASE_TS + 25_000,
        }),
        makeWorker({
          sessionId: 'w-prose-a',
          role: 'worker',
          label: 'Antigravity Settings Core',
          taskSnippet: 'Persist toggle state in SettingsStore.swift.',
          startedAt: BASE_TS + 3_000,
          endedAt: BASE_TS + 26_000,
        }),
        makeWorker({
          sessionId: 'w-prose-b',
          role: 'worker',
          label: 'Antigravity Settings LLM',
          taskSnippet: 'Fix inverted switch polarity in LlmSettingsView.swift.',
          startedAt: BASE_TS + 4_000,
          endedAt: BASE_TS + 27_000,
        }),
      ],
    });

    const labelOf = (id: string) => tree?.nodes.find((n) => n.id === id)?.label;
    expect(labelOf('w-core')).toBe('fix-settings-core');
    expect(labelOf('w-llm')).toBe('fix-settings-llm');
    expect(labelOf('w-prose-a')).toBe('Antigravity Settings Core');
    expect(labelOf('w-prose-b')).toBe('Antigravity Settings LLM');

    // Duplicate explicit slug collides with itself (without pulling in a distinct slug),
    // and shared `#N` prefixes never split between `#` and the digits.
    const dupTree = buildAgentTopologyTree({
      waveId: 'wave-swarm-dup-and-hash',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'coordinator',
          startedAt: BASE_TS,
          endedAt: nowMs,
        }),
        makeWorker({
          sessionId: 'dup-1',
          role: 'worker',
          label: 'fix-settings-ui',
          taskSnippet: '修复面板对齐问题 issue #12 顶栏按钮居中',
          startedAt: BASE_TS + 1_000,
        }),
        makeWorker({
          sessionId: 'dup-2',
          role: 'worker',
          label: 'fix-settings-ui',
          taskSnippet: '修复面板对齐问题 issue #34 底部阴影裁剪',
          startedAt: BASE_TS + 2_000,
        }),
        makeWorker({
          sessionId: 'unique-slug',
          role: 'worker',
          label: 'fix-settings-llm',
          taskSnippet: '修复开关极性问题',
          startedAt: BASE_TS + 3_000,
        }),
      ],
    });

    const dupLabelOf = (id: string) => dupTree?.nodes.find((n) => n.id === id)?.label;
    expect(dupLabelOf('unique-slug')).toBe('fix-settings-llm');
    expect(dupLabelOf('dup-1')).toContain('issue #12');
    expect(dupLabelOf('dup-2')).toContain('issue #34');
    expect(dupLabelOf('dup-1')).not.toMatch(/(?:^|\s)12\b/u);
    expect(dupLabelOf('dup-2')).not.toMatch(/(?:^|\s)34\b/u);
  });

  it('does not flag a single stalled child (no parallel peers) as bottlenecking the wave', () => {
    const nowMs = BASE_TS + 240_000;
    const singleBranchTree = buildAgentTopologyTree({
      waveId: 'wave-single-stalled',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: '主控',
          startedAt: BASE_TS,
          endedAt: undefined,
          isRunning: true,
          liveState: 'executing_tool',
        }),
        makeWorker({
          sessionId: 'only-child',
          parentSessionId: 'orch',
          label: '唯一子任务',
          startedAt: BASE_TS + 5_000,
          endedAt: undefined,
          isRunning: true,
          liveState: 'stalled',
          stalledActionability: 'action_required',
          stalledDetail: '命令无输出',
          turn: makeTurn({ currentStepStartedAt: BASE_TS + 40_000 }),
        }),
      ],
    });

    expect(singleBranchTree).toBeDefined();
    expect(singleBranchTree?.summary.stalledNodes).toBe(1);
    expect(singleBranchTree?.summary.bottleneckNodeId).toBeUndefined();
    expect(singleBranchTree?.summary.bottleneckSummary).toBeUndefined();
    const onlyChild = singleBranchTree?.nodes.find((n) => n.id === 'only-child');
    expect(onlyChild?.attribution.isBottleneck).toBe(false);
    expect(onlyChild?.attribution.bottleneckReason).toBeUndefined();
    expect(onlyChild?.stalledDetail).toBe('命令无输出');

    // A 1-child -> 1-grandchild chain also has no parallel sibling peers.
    const chainTree = buildAgentTopologyTree({
      waveId: 'wave-chain-stalled',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: '主控',
          startedAt: BASE_TS,
          endedAt: undefined,
          isRunning: true,
          liveState: 'executing_tool',
        }),
        makeWorker({
          sessionId: 'child-1',
          parentSessionId: 'orch',
          label: 'Child 1',
          startedAt: BASE_TS + 2_000,
          endedAt: undefined,
          isRunning: true,
          liveState: 'executing_tool',
        }),
        makeWorker({
          sessionId: 'grandchild-1',
          parentSessionId: 'child-1',
          label: 'Grandchild 1',
          startedAt: BASE_TS + 5_000,
          endedAt: undefined,
          isRunning: true,
          liveState: 'stalled',
          stalledActionability: 'action_required',
        }),
      ],
    });
    expect(chainTree?.summary.bottleneckNodeId).toBeUndefined();
    expect(chainTree?.nodes.every((n) => !n.attribution.isBottleneck)).toBe(true);
  });

  it('computes durationShare strictly per direct sibling level without parent+grandchild double-counting', () => {
    const nowMs = BASE_TS + 120_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-sibling-share',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Orch',
          startedAt: BASE_TS,
          endedAt: BASE_TS + 110_000, // 110s
        }),
        makeWorker({
          sessionId: 'child-1',
          parentSessionId: 'orch',
          label: 'Child 1',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 100_000, // 95s
        }),
        makeWorker({
          sessionId: 'grandchild-1',
          parentSessionId: 'child-1',
          label: 'Grandchild 1',
          startedAt: BASE_TS + 10_000,
          endedAt: BASE_TS + 90_000, // 80s (must NOT inflate depth-1 denominator!)
        }),
        makeWorker({
          sessionId: 'child-2',
          parentSessionId: 'orch',
          label: 'Child 2',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 25_000, // 20s
        }),
      ],
    });

    expect(tree).toBeDefined();
    const shareOf = (id: string) => tree?.nodes.find((n) => n.id === id)?.attribution.durationShare;
    // Root uses waveSpanMs: 110s / 110s = 1
    expect(shareOf('orch')).toBe(1);
    // Depth-1 siblings share sum = 95s + 20s = 115s (NOT 95 + 20 + 80 = 195s!)
    expect(shareOf('child-1')).toBe(0.8261);
    expect(shareOf('child-2')).toBe(0.1739);
    // Sole depth-2 child under child-1 has 100% of its own sibling group
    expect(shareOf('grandchild-1')).toBe(1);

    // child-1 (95s, 82.6%, >= 1.8 * median 57.5s? no, 95 < 103.5) -> add child-3 (20s) to verify Priority 2 uses sibling share
    const outlierTree = buildAgentTopologyTree({
      waveId: 'wave-nested-outlier',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Orch',
          startedAt: BASE_TS,
          endedAt: BASE_TS + 110_000,
        }),
        makeWorker({
          sessionId: 'child-1',
          parentSessionId: 'orch',
          label: 'Heavy Child',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 100_000, // 95s
        }),
        makeWorker({
          sessionId: 'grandchild-1',
          parentSessionId: 'child-1',
          label: 'Grandchild 1',
          startedAt: BASE_TS + 10_000,
          endedAt: BASE_TS + 95_000, // 85s
        }),
        makeWorker({
          sessionId: 'grandchild-2',
          parentSessionId: 'child-1',
          label: 'Grandchild 2',
          startedAt: BASE_TS + 10_000,
          endedAt: BASE_TS + 90_000, // 80s
        }),
        makeWorker({
          sessionId: 'child-2',
          parentSessionId: 'orch',
          label: 'Fast Child 2',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 25_000, // 20s
        }),
        makeWorker({
          sessionId: 'child-3',
          parentSessionId: 'orch',
          label: 'Fast Child 3',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 25_000, // 20s
        }),
      ],
    });
    // Without fix, child-1 share would be 95 / (95+85+80+20+20) = 31.7% < 45% (missed!).
    // With sibling-level fix, child-1 share is 95 / (95+20+20) = 70.4% >= 45% and >= 1.8 * 20s.
    expect(outlierTree?.summary.bottleneckNodeId).toBe('child-1');
    expect(outlierTree?.nodes.find((n) => n.id === 'child-1')?.attribution.durationShare).toBe(
      0.7037,
    );
  });

  it('freezes node endedAt/elapsedMs/blockedMs and clears stale stalledDetail when waveEndedAt is set or node is terminal', () => {
    const waveEndedAt = BASE_TS + 60_000;
    const muchLaterNow = BASE_TS + 600_000;

    const tree = buildAgentTopologyTree({
      waveId: 'wave-settled',
      nowMs: muchLaterNow,
      waveEndedAt,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: '主控',
          startedAt: BASE_TS,
          endedAt: undefined,
          isRunning: true,
          liveState: 'executing_tool',
          stalledDetail: '陈旧运行态详情',
        }),
        makeWorker({
          sessionId: 'w-done',
          label: '已完成分支',
          startedAt: BASE_TS + 5_000,
          endedAt: BASE_TS + 35_000,
          stalledDetail: '终态不应保留',
        }),
        makeWorker({
          sessionId: 'w-unclosed',
          label: '未显式结束分支',
          startedAt: BASE_TS + 10_000,
          endedAt: undefined,
          isRunning: true,
          liveState: 'stalled',
          stalledDetail: '结算后应清除',
          turn: makeTurn({ currentStepStartedAt: BASE_TS + 20_000 }),
        }),
      ],
    });

    expect(tree).toBeDefined();
    const orch = tree?.nodes.find((n) => n.id === 'orch');
    const done = tree?.nodes.find((n) => n.id === 'w-done');
    const unclosed = tree?.nodes.find((n) => n.id === 'w-unclosed');

    expect(orch?.endedAt).toBe(waveEndedAt);
    expect(orch?.attribution.elapsedMs).toBe(60_000);
    expect(orch?.stalledDetail).toBeUndefined();

    expect(done?.endedAt).toBe(BASE_TS + 35_000);
    expect(done?.attribution.elapsedMs).toBe(30_000);
    expect(done?.stalledDetail).toBeUndefined();

    expect(unclosed?.endedAt).toBe(waveEndedAt);
    expect(unclosed?.attribution.elapsedMs).toBe(50_000);
    expect(unclosed?.attribution.blockedMs).toBe(40_000);
    expect(unclosed?.stalledDetail).toBeUndefined();
  });

  it('uses cache-aware tiered pricing for topology node estimatedCostUsd', () => {
    const nowMs = BASE_TS + 60_000;
    const tree = buildAgentTopologyTree({
      waveId: 'wave-cache-cost',
      nowMs,
      orchestratorSessionId: 'orch',
      workers: [
        makeWorker({
          sessionId: 'orch',
          role: 'orchestrator',
          label: 'Cached Worker',
          startedAt: BASE_TS,
          endedAt: nowMs,
          turn: makeTurn({
            telemetry: {
              inputTokens: 1_000_000,
              outputTokens: 10_000,
              totalTokens: 1_010_000,
              llmCalls: 5,
              latestModel: 'claude-opus-4-6', // $15/M in, $75/M out
              uncachedInputTokens: 100_000, // 80k base uncached + 20k cacheWrite
              cacheReadTokens: 900_000, // 90% cache hit
              cacheWriteTokens: 20_000,
            } as TurnProjection['telemetry'],
          }),
        }),
        makeWorker({
          sessionId: 'w-fallback',
          label: 'Fallback Worker',
          startedAt: BASE_TS + 1_000,
          endedAt: BASE_TS + 31_000,
          turn: makeTurn({
            telemetry: {
              inputTokens: 100_000,
              outputTokens: 10_000,
              totalTokens: 110_000,
              llmCalls: 1,
              latestModel: 'claude-opus-4-6',
            },
          }),
        }),
      ],
    });

    const cachedNode = tree?.nodes.find((n) => n.id === 'orch');
    const fallbackNode = tree?.nodes.find((n) => n.id === 'w-fallback');

    // Cached: (80k*1 + 20k*1.25 + 900k*0.1)*15/1e6 + 10k*75/1e6 = 195k*15/1e6 + 0.75 = 2.925 + 0.75 = 3.675
    // (Naive flat would have been 15 + 0.75 = 15.75 — >4x overcount!)
    expect(cachedNode?.attribution.estimatedCostUsd).toBe(3.675);
    // Fallback without cache fields: 100k*15/1e6 + 10k*75/1e6 = 2.25
    expect(fallbackNode?.attribution.estimatedCostUsd).toBe(2.25);
  });
});
