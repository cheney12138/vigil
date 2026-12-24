import { describe, expect, it } from 'vitest';

import {
  buildWorkspaceSummaries,
  type WorkWaveSessionInput,
} from '../../src/domain/index.js';
import type {
  DeliveryReceipt,
  SessionProjection,
  SessionSummary,
  SubagentActivity,
  TurnProjection,
} from '../../src/domain/types.js';

const TS = 1_736_200_000_000;
const CWD = '/Users/dev/work/topology-repo';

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

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '执行子任务',
    startedAt: TS,
    endedAt: TS + 30_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 5,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: ['src/module.ts'],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-topo-1',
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

function makeSession(overrides: Partial<WorkWaveSessionInput> = {}): WorkWaveSessionInput {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    projectName: 'topology-repo',
    liveState: 'idle',
    lastActivityAt: TS + 30_000,
    headline: '空闲',
    projection: makeProjection(),
    ...overrides,
  };
}

describe('WorkWave topology integration (M6 Stage 2 Track 2A)', () => {
  it('keeps wave.topology undefined for a single plain session with no subagents', () => {
    const turn = makeTurn({ userPrompt: '修复单文件构建问题' });
    const session = makeSession({
      sessionId: 'sess-plain',
      projection: makeProjection({
        sessionId: 'sess-plain',
        turns: [turn],
      }),
    });

    const workspaces = buildWorkspaceSummaries([session], { nowMs: TS + 40_000 });
    expect(workspaces).toHaveLength(1);
    const wave = workspaces[0]!.waves[0]!;
    expect(wave.mode).toBe('single_turn');
    expect(wave.topology).toBeUndefined();
    expect(wave.workers[0]?.parentSessionId).toBeUndefined();
  });

  it('builds a 2-level orchestrated wave topology, marks stalled bottleneck, and generates remediationPrompt', () => {
    const nowMs = TS + 200_000;
    const orch = makeSession({
      sessionId: 'orch-1',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: TS + 190_000,
      projection: makeProjection({
        sessionId: 'orch-1',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'turn-orch',
            userPrompt: '并行推进三个核心子任务',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            dominantPhase: 'exploring',
            evidenceLevel: 'static_only',
            mutationCount: 0,
            verifyPassCount: 0,
            touchedFiles: [],
          }),
        ],
      }),
    });

    const w1 = makeSession({
      sessionId: 'worker-1',
      parentSessionId: 'orch-1',
      liveState: 'idle',
      lastActivityAt: TS + 35_000,
      projection: makeProjection({
        sessionId: 'worker-1',
        turns: [
          makeTurn({
            id: 'turn-w1',
            userPrompt: '实现 parser 模块',
            startedAt: TS + 2_000,
            endedAt: TS + 35_000,
            touchedFiles: ['src/parser.ts'],
          }),
        ],
      }),
    });

    const w2Stalled = makeSession({
      sessionId: 'worker-2-stalled',
      parentSessionId: 'orch-1',
      liveState: 'stalled',
      lastActivityAt: TS + 15_000,
      stalledDiagnosis: {
        commandKey: 'npx vitest run tests/slow.test.ts',
        tier: 'T3_build_test',
        elapsedMs: 185_000,
        effectiveTimeoutMs: 45_000,
        antiPatterns: [],
        actionability: 'action_required',
        diagnosisHeadline: '单测子进程无输出超过 3 分钟',
        steeringPrompt: '检查 tests/slow.test.ts 是否存在未关闭句柄或死循环。',
      },
      projection: makeProjection({
        sessionId: 'worker-2-stalled',
        lifecycleState: 'stalled',
        health: 'alert',
        turns: [
          makeTurn({
            id: 'turn-w2',
            userPrompt: '运行 slow 集成测试',
            startedAt: TS + 2_000,
            endedAt: undefined,
            isRunning: true,
            dominantPhase: 'verifying',
            evidenceLevel: 'static_only',
            verifyPassCount: 0,
            touchedFiles: ['src/slow.ts'],
            currentStepStartedAt: TS + 15_000,
            currentStepLabel: '运行 slow 集成测试',
          }),
        ],
      }),
    });

    const w3 = makeSession({
      sessionId: 'worker-3',
      parentSessionId: 'orch-1',
      liveState: 'idle',
      lastActivityAt: TS + 45_000,
      projection: makeProjection({
        sessionId: 'worker-3',
        turns: [
          makeTurn({
            id: 'turn-w3',
            userPrompt: '实现 formatter 模块',
            startedAt: TS + 3_000,
            endedAt: TS + 45_000,
            touchedFiles: ['src/formatter.ts'],
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([orch, w1, w2Stalled, w3], { nowMs });
    const wave = workspaces[0]!.waves[0]!;
    expect(wave.topology).toBeDefined();

    const topology = wave.topology!;
    expect(topology.rootNodeId).toBe('orch-1');
    expect(topology.summary.totalNodes).toBe(4);
    expect(topology.summary.maxDepth).toBe(1);
    expect(topology.summary.bottleneckNodeId).toBe('worker-2-stalled');

    const childWorkers = wave.workers.slice(1);
    expect(childWorkers.every((w) => w.parentSessionId === 'orch-1')).toBe(true);

    const orchNode = topology.nodes.find((node) => node.id === 'orch-1')!;
    const stalledNode = topology.nodes.find((node) => node.id === 'worker-2-stalled')!;
    expect(orchNode.depth).toBe(0);
    expect(orchNode.kind).toBe('orchestrator');
    expect(stalledNode.depth).toBe(1);
    expect(stalledNode.status).toBe('stalled');
    expect(stalledNode.attribution.isBottleneck).toBe(true);
    expect(stalledNode.attribution.isCriticalPath).toBe(true);
    expect(stalledNode.remediationPrompt).toBeDefined();
    expect(stalledNode.remediationPrompt!.length).toBeGreaterThan(0);
  });

  it('builds a 3-level nested subagent wave with maxDepth === 2 and pre-order parent-child grouping', () => {
    const orch = makeSession({
      sessionId: 'orch-3lvl',
      agentType: 'antigravity',
      lastActivityAt: TS + 90_000,
      projection: makeProjection({
        sessionId: 'orch-3lvl',
        agentType: 'antigravity',
        turns: [
          makeTurn({
            id: 'turn-orch-3lvl',
            userPrompt: '多层嵌套派发重构',
            startedAt: TS,
            endedAt: TS + 90_000,
            mutationCount: 0,
            verifyPassCount: 1,
            touchedFiles: [],
          }),
        ],
      }),
    });

    const childA = makeSession({
      sessionId: 'child-a',
      parentSessionId: 'orch-3lvl',
      lastActivityAt: TS + 70_000,
      projection: makeProjection({
        sessionId: 'child-a',
        turns: [
          makeTurn({
            id: 'turn-child-a',
            userPrompt: '负责前端重构',
            startedAt: TS + 5_000,
            endedAt: TS + 70_000,
            touchedFiles: ['src/ui.ts'],
          }),
        ],
      }),
    });

    const grandchild = makeSession({
      sessionId: 'grandchild-a1',
      parentSessionId: 'child-a',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'grandchild-a1',
        turns: [
          makeTurn({
            id: 'turn-grandchild-a1',
            userPrompt: '拆分按钮子组件',
            startedAt: TS + 10_000,
            endedAt: TS + 60_000,
            touchedFiles: ['src/button.ts'],
          }),
        ],
      }),
    });

    const childB = makeSession({
      sessionId: 'child-b',
      parentSessionId: 'orch-3lvl',
      lastActivityAt: TS + 55_000,
      projection: makeProjection({
        sessionId: 'child-b',
        turns: [
          makeTurn({
            id: 'turn-child-b',
            userPrompt: '负责接口联调',
            startedAt: TS + 6_000,
            endedAt: TS + 55_000,
            touchedFiles: ['src/api.ts'],
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([orch, childA, grandchild, childB], {
      nowMs: TS + 95_000,
    });
    const topology = workspaces[0]!.waves[0]!.topology!;

    expect(topology.summary.totalNodes).toBe(4);
    expect(topology.summary.maxDepth).toBe(2);
    // Pre-order: child-a (startedAt +5s) must immediately precede its grandchild-a1 (+10s) before child-b (+6s)
    expect(topology.nodes.map((node) => node.id)).toEqual([
      'orch-3lvl',
      'child-a',
      'grandchild-a1',
      'child-b',
    ]);
    const gcNode = topology.nodes[2]!;
    expect(gcNode.parentId).toBe('child-a');
    expect(gcNode.depth).toBe(2);
  });

  it('reconciles unverified_claim without master verify and switches to verified_pass when master post-verifies TS', () => {
    const buildScenario = (orchReceipt: DeliveryReceipt) => {
      const orch = makeSession({
        sessionId: 'orch-rec',
        agentType: 'antigravity',
        lastActivityAt: TS + 80_000,
        projection: makeProjection({
          sessionId: 'orch-rec',
          agentType: 'antigravity',
          turns: [
            makeTurn({
              id: 'turn-orch-rec',
              userPrompt: '改造领域模块并汇总验收',
              startedAt: TS,
              endedAt: TS + 80_000,
              mutationCount: 0,
              verifyPassCount: orchReceipt.verdict === 'verified_pass' ? 1 : 0,
              touchedFiles: [],
              deliveryReceipt: orchReceipt,
            }),
          ],
        }),
      });

      const worker = makeSession({
        sessionId: 'worker-rec',
        parentSessionId: 'orch-rec',
        lastActivityAt: TS + 50_000,
        projection: makeProjection({
          sessionId: 'worker-rec',
          turns: [
            makeTurn({
              id: 'turn-worker-rec',
              userPrompt: '修改 src/domain/feature.ts',
              startedAt: TS + 5_000,
              endedAt: TS + 50_000,
              evidenceLevel: 'unverified',
              mutationCount: 1,
              verifyPassCount: 0,
              verifyFailCount: 0,
              touchedFiles: ['src/domain/feature.ts'],
            }),
          ],
        }),
      });

      return buildWorkspaceSummaries([orch, worker], { nowMs: TS + 85_000 })[0]!.waves[0]!.topology!;
    };

    const unverifiedTree = buildScenario({
      verdict: 'read_only',
      summary: '只读调度',
      mutatedSourceFiles: 0,
    });
    const unverifiedWorker = unverifiedTree.nodes.find((n) => n.id === 'worker-rec')!;
    expect(unverifiedWorker.reconciliation.verdict).toBe('unverified_claim');
    expect(unverifiedWorker.reconciliation.verifiedByOrchestrator).toBeUndefined();
    expect(unverifiedTree.summary.discrepancyNodes).toBe(1);

    const masterVerifiedTree = buildScenario({
      verdict: 'verified_pass',
      summary: 'TypeScript 编译单测通过',
      mutatedSourceFiles: 0,
      verifiedStacks: ['ts'],
      lastVerifyPassTs: TS + 75_000,
    });
    const verifiedWorker = masterVerifiedTree.nodes.find((n) => n.id === 'worker-rec')!;
    expect(verifiedWorker.reconciliation.verdict).toBe('verified_pass');
    expect(verifiedWorker.reconciliation.verifiedByOrchestrator).toBe(true);
    expect(masterVerifiedTree.summary.discrepancyNodes).toBe(0);
  });

  it('propagates workspace file conflicts onto topology nodes and refreshes remediationPrompt', () => {
    const nowMs = TS + 60_000;
    const orch = makeSession({
      sessionId: 'orch-conf',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: nowMs,
      projection: makeProjection({
        sessionId: 'orch-conf',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'turn-orch-conf',
            userPrompt: '并行修改共享文件',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            mutationCount: 0,
            verifyPassCount: 0,
            touchedFiles: [],
          }),
        ],
      }),
    });

    const wA = makeSession({
      sessionId: 'worker-conf-a',
      parentSessionId: 'orch-conf',
      liveState: 'executing_tool',
      lastActivityAt: nowMs,
      projection: makeProjection({
        sessionId: 'worker-conf-a',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-conf-a',
            userPrompt: '更新 shared.ts 类型',
            startedAt: TS + 2_000,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: ['src/shared.ts'],
          }),
        ],
      }),
    });

    const wB = makeSession({
      sessionId: 'worker-conf-b',
      parentSessionId: 'orch-conf',
      liveState: 'executing_tool',
      lastActivityAt: nowMs,
      projection: makeProjection({
        sessionId: 'worker-conf-b',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-conf-b',
            userPrompt: '修改 shared.ts 逻辑',
            startedAt: TS + 3_000,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: ['src/shared.ts'],
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([orch, wA, wB], { nowMs });
    const wave = workspaces[0]!.waves[0]!;
    expect(wave.fileConflicts?.length).toBeGreaterThan(0);

    const topology = wave.topology!;
    const nodeA = topology.nodes.find((n) => n.id === 'worker-conf-a')!;
    const nodeB = topology.nodes.find((n) => n.id === 'worker-conf-b')!;
    expect(nodeA.conflictingFiles).toEqual(['src/shared.ts']);
    expect(nodeB.conflictingFiles).toEqual(['src/shared.ts']);
    expect(nodeA.remediationPrompt).toContain('src/shared.ts');
    expect(nodeB.remediationPrompt).toContain('src/shared.ts');
  });

  it('builds topology for single session with in-session SubagentActivity and deduplicates overlapping child workers', () => {
    const subagentsSingle: SubagentActivity[] = [
      {
        id: 'sub-scout',
        name: 'scout',
        taskSnippet: '扫描项目依赖',
        status: 'done',
        startedAt: TS + 2_000,
        endedAt: TS + 15_000,
      },
      {
        id: 'sub-reviewer',
        name: 'reviewer',
        taskSnippet: '审查边界条件',
        status: 'done',
        startedAt: TS + 16_000,
        endedAt: TS + 28_000,
      },
    ];

    const singleWithSubagents = makeSession({
      sessionId: 'sess-in-sub',
      projection: makeProjection({
        sessionId: 'sess-in-sub',
        turns: [
          makeTurn({
            id: 'turn-in-sub',
            userPrompt: '主会话内派发 scout 与 reviewer',
            subagents: subagentsSingle,
          }),
        ],
      }),
    });

    const singleWave = buildWorkspaceSummaries([singleWithSubagents], { nowMs: TS + 40_000 })[0]!
      .waves[0]!;
    expect(singleWave.topology).toBeDefined();
    expect(singleWave.topology!.summary.totalNodes).toBe(3);
    expect(singleWave.topology!.nodes.map((n) => n.id)).toEqual([
      'sess-in-sub',
      'subagent:sub-scout',
      'subagent:sub-reviewer',
    ]);

    // Orchestrated wave: overlapping SubagentActivity (matching child sessionId) is deduplicated
    const orchWithOverlap = makeSession({
      sessionId: 'orch-dedup',
      agentType: 'antigravity',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'orch-dedup',
        agentType: 'antigravity',
        turns: [
          makeTurn({
            id: 'turn-orch-dedup',
            userPrompt: '派发真实子会话并携带重叠 subagent 活动',
            startedAt: TS,
            endedAt: TS + 50_000,
            mutationCount: 0,
            verifyPassCount: 1,
            touchedFiles: [],
            subagents: [
              {
                id: 'child-real-1234',
                name: 'worker-alpha',
                taskSnippet: '实现核心逻辑',
                status: 'done',
                startedAt: TS + 3_000,
                endedAt: TS + 30_000,
              },
              {
                id: 'in-session-only',
                name: 'extra-audit',
                taskSnippet: '额外安全审计',
                status: 'done',
                startedAt: TS + 31_000,
                endedAt: TS + 45_000,
              },
            ],
          }),
        ],
      }),
    });

    const realChild = makeSession({
      sessionId: 'child-real-1234',
      parentSessionId: 'orch-dedup',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'child-real-1234',
        turns: [
          makeTurn({
            id: 'turn-real-child',
            userPrompt: '实现核心逻辑',
            startedAt: TS + 3_000,
            endedAt: TS + 30_000,
            touchedFiles: ['src/core.ts'],
          }),
        ],
      }),
    });

    const dedupWave = buildWorkspaceSummaries([orchWithOverlap, realChild], {
      nowMs: TS + 55_000,
    })[0]!.waves[0]!;
    const dedupIds = dedupWave.topology!.nodes.map((n) => n.id);
    expect(dedupIds).toEqual(['orch-dedup', 'child-real-1234', 'subagent:in-session-only']);
  });

  it('passes waveEndedAt to freeze topology durations when an orchestrated wave settles', () => {
    const orch = makeSession({
      sessionId: 'orch-settled',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'orch-settled',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-orch-settled',
            userPrompt: '结算波次冻结验证',
            startedAt: TS,
            endedAt: TS + 60_000,
            isRunning: false,
            mutationCount: 0,
            verifyPassCount: 1,
            touchedFiles: [],
            subagents: [
              {
                id: 'sub-unclosed',
                name: 'research',
                taskSnippet: '调研任务',
                status: 'done',
                startedAt: TS + 10_000,
                endedAt: undefined,
              },
            ],
          }),
        ],
      }),
    });

    const child = makeSession({
      sessionId: 'child-settled',
      parentSessionId: 'orch-settled',
      liveState: 'idle',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'child-settled',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-child-settled',
            userPrompt: '已完成子任务',
            startedAt: TS + 5_000,
            endedAt: TS + 40_000,
            isRunning: false,
          }),
        ],
      }),
    });

    // Advance nowMs far into the future: settled wave topology must stay frozen at TS + 60_000.
    const wave = buildWorkspaceSummaries([orch, child], { nowMs: TS + 600_000 })[0]!.waves[0]!;
    expect(wave.isRunning).toBe(false);
    expect(wave.endedAt).toBe(TS + 60_000);
    const subNode = wave.topology!.nodes.find((n) => n.id === 'subagent:sub-unclosed')!;
    expect(subNode.endedAt).toBe(TS + 60_000);
    expect(subNode.attribution.elapsedMs).toBe(50_000);
  });
});
