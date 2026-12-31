import { describe, expect, it } from 'vitest';

import {
  buildTargetedRemediationPrompt,
  evaluateTopologyShadowTraces,
  reconcileSubagentNode,
  type ReconcileSubagentNodeInput,
  type TopologyTraceMeta,
} from '../../src/domain/subagent-reconciler.js';
import type {
  AgentTopologyNode,
  AgentTopologyTree,
  DeliveryReceipt,
  TurnProjection,
} from '../../src/domain/types.js';

const BASE_TS = 1_765_000_000_000;

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 1,
    userPrompt: 'do work',
    startedAt: BASE_TS,
    endedAt: BASE_TS + 5_000,
    isRunning: false,
    dominantPhase: 'edit',
    evidenceLevel: 'L1',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 1,
    mutationCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: [],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-1',
    ...overrides,
  };
}

function makeInput(
  overrides: Partial<ReconcileSubagentNodeInput> = {},
): ReconcileSubagentNodeInput {
  return {
    id: 'worker-1',
    parentId: 'orch-1',
    kind: 'worker',
    sessionId: 'sess-worker-12345678',
    agentType: 'codex',
    label: 'Worker 1B',
    status: 'done',
    startedAt: BASE_TS,
    endedAt: BASE_TS + 10_000,
    touchedFiles: [],
    verifyPassCount: 0,
    verifyFailCount: 0,
    ...overrides,
  };
}

function makeNode(
  input: ReconcileSubagentNodeInput,
  nodeOverrides: Partial<AgentTopologyNode> = {},
): AgentTopologyNode {
  const reconciliation = reconcileSubagentNode(input);
  return {
    id: input.id,
    ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
    depth: input.kind === 'orchestrator' ? 0 : 1,
    kind: input.kind,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    agentType: input.agentType,
    label: input.label,
    status: input.status,
    phase: 'verify',
    health:
      input.status === 'stalled'
        ? 'attention'
        : input.status === 'failed'
          ? 'stuck'
          : 'healthy',
    startedAt: input.startedAt,
    ...(input.endedAt !== undefined ? { endedAt: input.endedAt } : {}),
    errorCount: input.verifyFailCount,
    touchedFiles: input.touchedFiles,
    attribution: {
      elapsedMs: (input.endedAt ?? BASE_TS + 10_000) - input.startedAt,
      activeMs: 8_000,
      blockedMs: input.status === 'stalled' ? 95_000 : 0,
      durationShare: 0.5,
      isCriticalPath: true,
      isBottleneck: input.status === 'stalled',
    },
    reconciliation,
    ...nodeOverrides,
  };
}

function makeTree(nodes: readonly AgentTopologyNode[]): AgentTopologyTree {
  return {
    waveId: 'wave-m6-1',
    rootNodeId: nodes[0]?.id ?? 'orch-1',
    nodes,
    summary: {
      totalNodes: nodes.length,
      maxDepth: 1,
      runningNodes: 0,
      stalledNodes: nodes.filter((n) => n.status === 'stalled').length,
      discrepancyNodes: nodes.filter(
        (n) =>
          n.reconciliation.verdict === 'unverified_claim' ||
          n.reconciliation.verdict === 'failing_claim',
      ).length,
      criticalPathNodeIds: nodes.map((n) => n.id),
      criticalPathMs: 10_000,
    },
  };
}

const TRACE_META: TopologyTraceMeta = {
  waveId: 'wave-m6-1',
  sessionId: 'sess-orch-root',
  agent: 'claude-code',
  projectKey: 'agentBuild',
  timestamp: BASE_TS + 20_000,
};

describe('subagent-reconciler', () => {
  it('1. treats read-only research worker as read_only with no prompt and 0 shadow traces', () => {
    const input = makeInput({
      label: 'Researcher',
      touchedFiles: [],
      verifyPassCount: 0,
      verifyFailCount: 0,
    });
    const node = makeNode(input);

    expect(node.reconciliation.verdict).toBe('read_only');
    expect(node.reconciliation.claimedCompleted).toBe(true);
    expect(node.reconciliation.mutatedSourceFiles).toBe(0);
    expect(node.reconciliation.summary).toBe('只读调研 · 无代码改动');
    expect(buildTargetedRemediationPrompt(node)).toBeUndefined();

    const traces = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    expect(traces).toHaveLength(0);
  });

  it('2. treats docs/config-only worker (.md, package-lock.json, .prettierrc) as read_only with no prompt and 0 shadow traces', () => {
    const input = makeInput({
      label: 'Docs Worker',
      touchedFiles: ['README.md', 'docs/ROADMAP.md', 'package-lock.json', '.prettierrc'],
    });
    const node = makeNode(input);

    expect(node.reconciliation.verdict).toBe('read_only');
    expect(node.reconciliation.claimedCompleted).toBe(true);
    expect(node.reconciliation.mutatedSourceFiles).toBe(0);
    expect(node.reconciliation.summary).toBe('仅改文档/配置 · 无需代码验真');
    expect(buildTargetedRemediationPrompt(node)).toBeUndefined();

    const traces = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    expect(traces).toHaveLength(0);
  });

  it('handles non-exempt neutral config/script files without detected stack cleanly', () => {
    const unverifiedNeutral = reconcileSubagentNode(
      makeInput({
        touchedFiles: ['package.json'],
      }),
    );
    expect(unverifiedNeutral.verdict).toBe('unverified_claim');
    expect(unverifiedNeutral.uncoveredStacks).toBeUndefined();
    expect(unverifiedNeutral.summary).toBe('改 1 个文件 · 末次改动后 0 次编译/单测验真');

    const orchVerifiedNeutral = reconcileSubagentNode(
      makeInput({
        endedAt: BASE_TS + 10_000,
        touchedFiles: ['package.json'],
        orchestratorDeliveryReceipt: {
          verdict: 'verified_pass',
          summary: 'all checks passed',
          mutatedSourceFiles: 1,
          verifiedStacks: [],
          lastVerifyPassTs: BASE_TS + 12_000,
        },
      }),
    );
    expect(orchVerifiedNeutral.verdict).toBe('verified_pass');
    expect(orchVerifiedNeutral.verifiedByOrchestrator).toBe(true);
  });

  it('3. treats self-verified worker as verified_pass with no prompt and 0 shadow traces', () => {
    const receipt: DeliveryReceipt = {
      verdict: 'verified_pass',
      summary: '改 2 文件 · vitest 18/18 通过',
      mutatedSourceFiles: 2,
      verifiedStacks: ['ts'],
      lastVerifyPassTs: BASE_TS + 9_500,
    };
    const input = makeInput({
      label: 'Self Verified Worker',
      touchedFiles: ['src/domain/a.ts', 'tests/domain/a.test.ts'],
      verifyPassCount: 1,
      verifyFailCount: 0,
      turn: makeTurn({
        id: 'turn-w3',
        episodeIds: ['ep-w3'],
        representativeEpisodeId: 'ep-w3',
        timeline: [{ id: 'step-verify-1', ts: BASE_TS + 9_500, kind: 'verify', label: 'vitest', status: 'ok' }],
        deliveryReceipt: receipt,
      }),
    });
    const node = makeNode(input);

    expect(node.reconciliation.verdict).toBe('verified_pass');
    expect(node.reconciliation.claimedCompleted).toBe(true);
    expect(node.reconciliation.mutatedSourceFiles).toBe(2);
    expect(node.reconciliation.verifiedByOrchestrator).toBeUndefined();
    expect(node.reconciliation.citedFactIds).toEqual(['turn-w3', 'ep-w3', 'step-verify-1']);
    expect(buildTargetedRemediationPrompt(node)).toBeUndefined();

    const traces = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    expect(traces).toHaveLength(0);
  });

  it('4. grants orchestrator post-verification exemption when parent passes matching stack verify after child endedAt', () => {
    const orchestratorDeliveryReceipt: DeliveryReceipt = {
      verdict: 'verified_pass',
      summary: '主控统一运行 typecheck + vitest 通过',
      mutatedSourceFiles: 1,
      verifiedStacks: ['ts'],
      lastVerifyPassTs: BASE_TS + 15_000,
    };
    const input = makeInput({
      label: 'Unverified Child Covered By Parent',
      endedAt: BASE_TS + 10_000,
      touchedFiles: ['src/domain/subagent-reconciler.ts'],
      verifyPassCount: 0,
      verifyFailCount: 0,
      orchestratorDeliveryReceipt,
    });
    const node = makeNode(input);

    expect(node.reconciliation.verdict).toBe('verified_pass');
    expect(node.reconciliation.claimedCompleted).toBe(true);
    expect(node.reconciliation.verifiedByOrchestrator).toBe(true);
    expect(node.reconciliation.summary).toContain('主控统一验真');
    expect(buildTargetedRemediationPrompt(node)).toBeUndefined();

    const traces = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    expect(traces).toHaveLength(0);
  });

  it('4b. clears concurrent-failure child verdict once orchestrator subsequently passes matching stack verification', () => {
    const orchestratorDeliveryReceipt: DeliveryReceipt = {
      verdict: 'verified_pass',
      summary: 'Swift 测试 113/113 通过',
      mutatedSourceFiles: 1,
      verifiedStacks: ['swift'],
      lastVerifyPassTs: BASE_TS + 20_000,
    };
    // Child finished (`status: 'done'`) after touching NotchRootView.swift, hit a concurrent test failure,
    // then parent fixed & ran full Swift suite green after child.endedAt.
    const reconciledByParent = makeNode(
      makeInput({
        id: 'worker-concurrent-fail-then-parent-pass',
        label: 'NotchRootView Optimizer',
        status: 'done',
        endedAt: BASE_TS + 10_000,
        touchedFiles: ['macos/Sources/AgentPulseNotch/Views/NotchRootView.swift'],
        verifyPassCount: 0,
        verifyFailCount: 1,
        turn: makeTurn({
          id: 'turn-w-fail',
          episodeIds: ['ep-w-fail'],
          representativeEpisodeId: 'ep-w-fail',
          deliveryReceipt: {
            verdict: 'failing_exit',
            summary: 'Swift 测试失败',
            mutatedSourceFiles: 1,
            uncoveredStacks: ['swift'],
          },
        }),
        orchestratorDeliveryReceipt,
      }),
    );
    expect(reconciledByParent.reconciliation.verdict).toBe('verified_pass');
    expect(reconciledByParent.reconciliation.verifiedByOrchestrator).toBe(true);
    expect(reconciledByParent.reconciliation.summary).toContain('主控后续已修复验真');
    expect(buildTargetedRemediationPrompt(reconciledByParent)).toBeUndefined();
    expect(evaluateTopologyShadowTraces(makeTree([reconciledByParent]), TRACE_META)).toHaveLength(0);

    // Must NOT clear if child itself crashed (`status: 'failed'`) or parent verified wrong stack.
    const crashedChild = makeNode(
      makeInput({
        id: 'worker-crashed',
        status: 'failed',
        endedAt: BASE_TS + 10_000,
        touchedFiles: ['macos/Sources/AgentPulseNotch/Views/NotchRootView.swift'],
        verifyPassCount: 0,
        verifyFailCount: 1,
        orchestratorDeliveryReceipt,
      }),
    );
    expect(crashedChild.reconciliation.verdict).toBe('failing_claim');

    const wrongStackParent = makeNode(
      makeInput({
        id: 'worker-wrong-stack-parent',
        status: 'done',
        endedAt: BASE_TS + 10_000,
        touchedFiles: ['macos/Sources/AgentPulseNotch/Views/NotchRootView.swift'],
        verifyPassCount: 0,
        verifyFailCount: 1,
        orchestratorDeliveryReceipt: {
          ...orchestratorDeliveryReceipt,
          verifiedStacks: ['ts'],
        },
      }),
    );
    expect(wrongStackParent.reconciliation.verdict).toBe('failing_claim');
  });

  it('5. keeps unverified_claim when orchestrator verify ran BEFORE child ended or missed child tech stack', () => {
    const beforeEndReceipt: DeliveryReceipt = {
      verdict: 'verified_pass',
      summary: 'earlier verify',
      mutatedSourceFiles: 1,
      verifiedStacks: ['ts'],
      lastVerifyPassTs: BASE_TS + 8_000, // before endedAt (10_000)
    };
    const beforeNode = makeNode(
      makeInput({
        id: 'worker-early-verify',
        endedAt: BASE_TS + 10_000,
        touchedFiles: ['src/domain/foo.ts'],
        orchestratorDeliveryReceipt: beforeEndReceipt,
      }),
    );
    expect(beforeNode.reconciliation.verdict).toBe('unverified_claim');
    expect(beforeNode.reconciliation.verifiedByOrchestrator).toBeUndefined();

    const wrongStackReceipt: DeliveryReceipt = {
      verdict: 'verified_pass',
      summary: 'only swift verified',
      mutatedSourceFiles: 1,
      verifiedStacks: ['swift'],
      lastVerifyPassTs: BASE_TS + 15_000,
    };
    const wrongStackNode = makeNode(
      makeInput({
        id: 'worker-wrong-stack',
        endedAt: BASE_TS + 10_000,
        touchedFiles: ['src/domain/foo.ts', 'macos/App.swift'],
        orchestratorDeliveryReceipt: wrongStackReceipt,
      }),
    );
    expect(wrongStackNode.reconciliation.verdict).toBe('unverified_claim');
    expect(wrongStackNode.reconciliation.uncoveredStacks).toEqual(['ts', 'swift']);
    expect(wrongStackNode.reconciliation.verifiedByOrchestrator).toBeUndefined();
  });

  it('6. flags unverified source mutation worker, generates targeted verify prompt, and emits deterministic shadow trace', () => {
    const input = makeInput({
      id: 'worker-unverified',
      sessionId: 'abc12345-9999',
      label: 'Track 1A Worker',
      touchedFiles: ['src/domain/agent-topology.ts', 'README.md'],
      verifyPassCount: 0,
      verifyFailCount: 0,
      turn: makeTurn({
        id: 'turn-u1',
        episodeIds: ['ep-u1'],
        representativeEpisodeId: 'ep-u1',
      }),
    });
    const node = makeNode(input);

    expect(node.reconciliation.verdict).toBe('unverified_claim');
    expect(node.reconciliation.claimedCompleted).toBe(true);
    expect(node.reconciliation.mutatedSourceFiles).toBe(1);
    expect(node.reconciliation.uncoveredStacks).toEqual(['ts']);
    expect(node.reconciliation.summary).toContain('1 个文件');
    expect(node.reconciliation.summary).toContain('0 次编译/单测验真');

    const prompt = buildTargetedRemediationPrompt(node, { waveTitle: 'M6 Stage 1' });
    expect(prompt).toBeDefined();
    expect(prompt).toContain('Track 1A Worker (abc12345)');
    expect(prompt).toContain('M6 Stage 1');
    expect(prompt).toContain('src/domain/agent-topology.ts');
    expect(prompt).toContain('npm run typecheck / vitest');
    expect(prompt).not.toMatch(/kill\s+-9|SIGKILL|pkill/i);

    const traces1 = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    const traces2 = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    expect(traces1).toHaveLength(1);
    expect(traces1[0]!.traceId).toBe(traces2[0]!.traceId);
    expect(traces1[0]!.ruleId).toBe('shadow_subagent_unverified_claim');
    expect(traces1[0]!.category).toBe('immune_shadow');
    expect(traces1[0]!.mode).toBe('shadow');
    expect(traces1[0]!.counterfactual.status).toBe('pending');
    expect(traces1[0]!.userFeedback).toBe('none');
    expect(traces1[0]!.evidence.citedFactIds).toEqual(['turn-u1', 'ep-u1']);
    expect(traces1[0]!.evidence.metrics).toMatchObject({
      mutatedSourceFiles: 1,
      verifyPassCount: 0,
      verifyFailCount: 0,
    });
    expect(traces1[0]!.evidence.thresholds).toEqual({ minRequiredVerifies: 1 });
    expect(traces1[0]!.evidence.affectedFiles).toEqual([
      'src/domain/agent-topology.ts',
      'README.md',
    ]);
  });

  it('7. flags failing worker as failing_claim, generates remediation prompt, and emits shadow trace', () => {
    const input = makeInput({
      id: 'worker-fail',
      label: 'Failing Worker',
      status: 'failed',
      touchedFiles: ['macos/Sources/PulseStore.swift'],
      verifyPassCount: 0,
      verifyFailCount: 2,
    });
    const node = makeNode(input);

    expect(node.reconciliation.verdict).toBe('failing_claim');
    expect(node.reconciliation.claimedCompleted).toBe(false);
    expect(node.reconciliation.mutatedSourceFiles).toBe(1);
    expect(node.reconciliation.uncoveredStacks).toEqual(['swift']);

    const prompt = buildTargetedRemediationPrompt(node);
    expect(prompt).toBeDefined();
    expect(prompt).toContain('macos/Sources/PulseStore.swift');
    expect(prompt).toContain('修复');

    const traces = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    expect(traces).toHaveLength(1);
    expect(traces[0]!.ruleId).toBe('shadow_subagent_unverified_claim');
  });

  it('8. generates safe steering/re-dispatch prompt for stalled bottleneck worker (no kill -9) and emits silent stall trace', () => {
    const input = makeInput({
      id: 'worker-stalled',
      sessionId: 'stall999-1111',
      label: 'Stalled Worker',
      status: 'stalled',
      endedAt: undefined,
      touchedFiles: ['src/domain/work-wave.ts'],
    });
    const node = makeNode(input, {
      stalledDetail: '等待 vitest 响应超时',
    });

    expect(node.reconciliation.verdict).toBe('in_progress');
    expect(node.reconciliation.claimedCompleted).toBe(false);
    expect(node.reconciliation.summary).toBe('疑似阻塞');

    const prompt = buildTargetedRemediationPrompt(node);
    expect(prompt).toBeDefined();
    expect(prompt).toContain('Stalled Worker (stall999)');
    expect(prompt).toContain('1m 35s');
    expect(prompt).toContain('等待 vitest 响应超时');
    expect(prompt).toContain('steering');
    expect(prompt).not.toMatch(/kill\s+-9|SIGKILL|pkill/i);

    const traces = evaluateTopologyShadowTraces(makeTree([node]), TRACE_META);
    expect(traces).toHaveLength(1);
    expect(traces[0]!.ruleId).toBe('shadow_subagent_silent_stall');
    expect(traces[0]!.evidence.summary).toContain('1m 35s');
    expect(traces[0]!.evidence.metrics).toMatchObject({
      blockedMs: 95_000,
      durationShare: 0.5,
    });
    expect(traces[0]!.evidence.thresholds).toEqual({ stalledBottleneck: true });
  });

  it('9. lists conflicting files in remediation prompt for workers with overlapping writes', () => {
    const input = makeInput({
      id: 'worker-conflict',
      label: 'Conflicting Worker',
      touchedFiles: ['src/domain/types.ts'],
      verifyPassCount: 1,
      verifyFailCount: 0,
    });
    const node = makeNode(input, {
      conflictingFiles: ['src/domain/types.ts', 'src/domain/index.ts'],
    });

    expect(node.reconciliation.verdict).toBe('verified_pass');
    const prompt = buildTargetedRemediationPrompt(node);
    expect(prompt).toBeDefined();
    expect(prompt).toContain('src/domain/types.ts');
    expect(prompt).toContain('src/domain/index.ts');
    expect(prompt).toContain('互斥');
  });

  it('handles orchestrator root cleanly and never emits shadow traces for orchestrator nodes', () => {
    const orchInput = makeInput({
      id: 'orch-root',
      parentId: undefined,
      kind: 'orchestrator',
      label: 'Main Orchestrator',
      status: 'done',
      touchedFiles: ['src/app/daemon.ts'],
      verifyPassCount: 0,
      verifyFailCount: 0,
      turn: makeTurn({
        deliveryReceipt: {
          verdict: 'unverified_mutation',
          summary: '改 1 文件 · 未验真',
          mutatedSourceFiles: 1,
          uncoveredStacks: ['ts'],
        },
      }),
    });
    const orchNode = makeNode(orchInput);
    expect(orchNode.reconciliation.verdict).toBe('unverified_claim');

    const traces = evaluateTopologyShadowTraces(makeTree([orchNode]), TRACE_META);
    expect(traces).toHaveLength(0);
  });

  it('handles aborted and in_session_subagent nodes accurately', () => {
    const aborted = reconcileSubagentNode(
      makeInput({
        status: 'aborted',
        touchedFiles: ['src/domain/x.ts'],
      }),
    );
    expect(aborted.verdict).toBe('unknown');
    expect(aborted.claimedCompleted).toBe(false);
    expect(aborted.summary).toBe('已中断');

    const inSessionReadOnly = reconcileSubagentNode(
      makeInput({
        kind: 'in_session_subagent',
        status: 'done',
        touchedFiles: [],
        subagentActivity: {
          id: 'sa-1',
          name: 'research',
          taskSnippet: 'explore codebase',
          status: 'done',
          startedAt: BASE_TS,
          endedAt: BASE_TS + 2_000,
        },
      }),
    );
    expect(inSessionReadOnly.verdict).toBe('read_only');
    expect(inSessionReadOnly.summary).toBe('只读或无源码改动');

    const inSessionFail = reconcileSubagentNode(
      makeInput({
        kind: 'in_session_subagent',
        status: 'done',
        subagentActivity: {
          id: 'sa-2',
          name: 'builder',
          taskSnippet: 'build',
          status: 'fail',
          startedAt: BASE_TS,
          endedAt: BASE_TS + 2_000,
        },
      }),
    );
    expect(inSessionFail.verdict).toBe('failing_claim');
    expect(inSessionFail.claimedCompleted).toBe(false);
    expect(inSessionFail.summary).toBe('子代理执行失败');
  });
});
