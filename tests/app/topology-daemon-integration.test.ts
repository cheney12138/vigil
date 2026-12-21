import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { NoOpDiagnoserAdapter } from '../../src/adapters/diagnoser/noop-diagnoser.js';
import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import { main, parseArgs } from '../../src/app/cli.js';
import { ImmuneTraceCoordinator } from '../../src/app/daemon/immune-trace-coordinator.js';
import {
  runImmuneAuditCommand,
  runTopologySummaryCommand,
  type TopologySummaryReport,
} from '../../src/app/immune-cli.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import { buildDeterministicTraceId } from '../../src/domain/immune-trace.js';
import type {
  AgentTopologyNode,
  AgentTopologyTree,
  WorkWave,
  WorkspaceSummary,
} from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-topology-int-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeNode(overrides: Partial<AgentTopologyNode> & { readonly id: string }): AgentTopologyNode {
  return {
    depth: 1,
    kind: 'worker',
    agentType: 'codex',
    label: overrides.label ?? overrides.id,
    status: 'done',
    phase: 'verifying',
    health: 'ok',
    startedAt: 1_736_000_000_000,
    endedAt: 1_736_000_010_000,
    errorCount: 0,
    touchedFiles: ['src/worker.ts'],
    attribution: {
      elapsedMs: 10_000,
      activeMs: 10_000,
      blockedMs: 0,
      durationShare: 0.5,
      isCriticalPath: true,
      isBottleneck: false,
    },
    reconciliation: {
      verdict: 'verified_pass',
      summary: '已完成验真',
      claimedCompleted: true,
      mutatedSourceFiles: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      citedFactIds: ['fact-1'],
    },
    ...overrides,
  };
}

function makeTopologyWorkspace(
  nodes: readonly AgentTopologyNode[],
  options: { readonly waveId?: string; readonly projectName?: string } = {},
): WorkspaceSummary {
  const waveId = options.waveId ?? 'wave:parallel:demo:1';
  const topology: AgentTopologyTree = {
    waveId,
    rootNodeId: 'root-orch',
    nodes,
    summary: {
      totalNodes: nodes.length,
      maxDepth: 1,
      runningNodes: nodes.filter((n) => n.status === 'running').length,
      stalledNodes: nodes.filter((n) => n.status === 'stalled').length,
      discrepancyNodes: nodes.filter(
        (n) =>
          n.reconciliation.verdict === 'unverified_claim' ||
          n.reconciliation.verdict === 'failing_claim',
      ).length,
      criticalPathNodeIds: nodes.map((n) => n.id),
      criticalPathMs: 25_000,
    },
  };

  const wave: WorkWave = {
    id: waveId,
    mode: 'parallel_wave',
    title: '多代理并行修复',
    summary: '主控协调 2 个子代理',
    userPrompt: '并行修改并验真',
    agentTypes: ['antigravity', 'codex'],
    orchestratorAgentType: 'antigravity',
    startedAt: 1_736_000_000_000,
    endedAt: 1_736_000_030_000,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: nodes.length,
    health: 'alert',
    evidenceLevel: 'unverified_mutation',
    actionCount: 8,
    mutationCount: 2,
    verifyPassCount: 0,
    verifyFailCount: 0,
    touchedFiles: ['src/auth.ts', 'src/worker.ts'],
    inspectedFiles: [],
    primarySessionId: 'sess-orch-1',
    dominantPhase: 'mutating',
    microSteps: [],
    workers: [],
    topology,
  };

  return {
    id: 'ws:demo-topology',
    projectName: options.projectName ?? 'agentBuild',
    cwd: '/workspace/agentBuild',
    agentTypes: ['antigravity', 'codex'],
    primarySessionId: 'sess-orch-1',
    isBusy: false,
    activeWorkerCount: 0,
    totalSessionCount: 3,
    health: 'alert',
    lastActivityAt: 1_736_000_030_000,
    headline: '多代理并行修复',
    waves: [wave],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('topology-daemon-integration', () => {
  it('records unverified_claim and silent_stall traces and back-fills node.reconciliation.traceId', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = 1_736_000_050_000;
    const coordinator = new ImmuneTraceCoordinator({ store, now: () => nowMs });

    const orchNode = makeNode({
      id: 'root-orch',
      depth: 0,
      kind: 'orchestrator',
      agentType: 'antigravity',
      label: '主控 Agent',
      reconciliation: {
        verdict: 'unverified_claim',
        summary: '主控不触发子代理规则',
        claimedCompleted: true,
        mutatedSourceFiles: 1,
        verifyPassCount: 0,
        verifyFailCount: 0,
      },
    });
    const unverifiedWorker = makeNode({
      id: 'worker-unverified',
      parentId: 'root-orch',
      label: 'Codex #1',
      touchedFiles: ['src/auth.ts'],
      reconciliation: {
        verdict: 'unverified_claim',
        summary: '声称完成但修改了 1 个源码文件且未跑测试',
        claimedCompleted: true,
        mutatedSourceFiles: 1,
        verifyPassCount: 0,
        verifyFailCount: 0,
        citedFactIds: ['f-edit-1'],
      },
    });
    const stalledWorker = makeNode({
      id: 'worker-stalled',
      parentId: 'root-orch',
      label: 'Claude #2',
      status: 'stalled',
      health: 'alert',
      touchedFiles: ['src/db.ts'],
      attribution: {
        elapsedMs: 45_000,
        activeMs: 5_000,
        blockedMs: 40_000,
        durationShare: 0.78,
        isCriticalPath: true,
        isBottleneck: true,
        bottleneckReason: '长时间阻塞',
      },
      reconciliation: {
        verdict: 'in_progress',
        summary: '等待工具返回',
        claimedCompleted: false,
        mutatedSourceFiles: 1,
        verifyPassCount: 0,
        verifyFailCount: 0,
        citedFactIds: ['f-stall-1'],
      },
    });
    // Node triggering BOTH unverified_claim and silent_stall should prefer unverified_claim traceId
    const dualWorker = makeNode({
      id: 'worker-dual',
      parentId: 'root-orch',
      label: 'Worker Dual',
      status: 'stalled',
      health: 'alert',
      touchedFiles: ['src/dual.ts'],
      attribution: {
        elapsedMs: 30_000,
        activeMs: 2_000,
        blockedMs: 28_000,
        durationShare: 0.65,
        isCriticalPath: true,
        isBottleneck: true,
      },
      reconciliation: {
        verdict: 'failing_claim',
        summary: '宣称完成但最后一次校验失败',
        claimedCompleted: true,
        mutatedSourceFiles: 1,
        verifyPassCount: 0,
        verifyFailCount: 1,
        citedFactIds: ['f-dual-1'],
      },
    });

    const workspace = makeTopologyWorkspace([orchNode, unverifiedWorker, stalledWorker, dualWorker]);
    const decorated = coordinator.decorateWorkspacesWithTopologyTraces([workspace]);

    const expectedUnverifiedId = buildDeterministicTraceId([
      'shadow_subagent_unverified_claim',
      'wave:parallel:demo:1',
      'worker-unverified',
      'unverified_claim',
    ]);
    const expectedStallId = buildDeterministicTraceId([
      'shadow_subagent_silent_stall',
      'wave:parallel:demo:1',
      'worker-stalled',
    ]);
    const expectedDualClaimId = buildDeterministicTraceId([
      'shadow_subagent_unverified_claim',
      'wave:parallel:demo:1',
      'worker-dual',
      'failing_claim',
    ]);
    const expectedDualStallId = buildDeterministicTraceId([
      'shadow_subagent_silent_stall',
      'wave:parallel:demo:1',
      'worker-dual',
    ]);

    const outNodes = decorated[0]!.waves[0]!.topology!.nodes;
    expect(outNodes[0]!.reconciliation.traceId).toBeUndefined();
    expect(outNodes[1]!.reconciliation.traceId).toBe(expectedUnverifiedId);
    expect(outNodes[2]!.reconciliation.traceId).toBe(expectedStallId);
    expect(outNodes[3]!.reconciliation.traceId).toBe(expectedDualClaimId);

    // Input workspace was not mutated
    expect(workspace.waves[0]!.topology!.nodes[1]!.reconciliation.traceId).toBeUndefined();

    // All 4 traces (1 unverified + 1 stall + 2 from dual) are persisted in SQLite
    const allStored = store.listRecent({ limit: 50 });
    expect(allStored).toHaveLength(4);
    expect(store.getById(expectedUnverifiedId)?.ruleId).toBe('shadow_subagent_unverified_claim');
    expect(store.getById(expectedStallId)?.ruleId).toBe('shadow_subagent_silent_stall');
    expect(store.getById(expectedDualClaimId)?.ruleId).toBe('shadow_subagent_unverified_claim');
    expect(store.getById(expectedDualStallId)?.ruleId).toBe('shadow_subagent_silent_stall');
  });

  it('is idempotent across repeated decorateWorkspacesWithTopologyTraces broadcasts', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const recordSpy = vi.spyOn(store, 'record');
    const coordinator = new ImmuneTraceCoordinator({ store, now: () => 1_736_000_050_000 });

    const unverifiedWorker = makeNode({
      id: 'worker-1',
      reconciliation: {
        verdict: 'unverified_claim',
        summary: '未验真',
        claimedCompleted: true,
        mutatedSourceFiles: 1,
        verifyPassCount: 0,
        verifyFailCount: 0,
      },
    });
    const freshSnapshot1 = makeTopologyWorkspace([unverifiedWorker]);
    const freshSnapshot2 = makeTopologyWorkspace([unverifiedWorker]);

    const first = coordinator.decorateWorkspacesWithTopologyTraces([freshSnapshot1]);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    const traceId = first[0]!.waves[0]!.topology!.nodes[0]!.reconciliation.traceId;
    expect(traceId).toBeDefined();

    // Re-running on already-decorated workspace preserves reference and avoids DB write
    const secondSame = coordinator.decorateWorkspacesWithTopologyTraces(first);
    expect(secondSame).toBe(first);
    expect(recordSpy).toHaveBeenCalledTimes(1);

    // Re-running on a fresh re-projected workspace still back-fills traceId without hammering SQLite
    const secondFresh = coordinator.decorateWorkspacesWithTopologyTraces([freshSnapshot2]);
    expect(secondFresh[0]!.waves[0]!.topology!.nodes[0]!.reconciliation.traceId).toBe(traceId);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(store.listRecent({ limit: 50 })).toHaveLength(1);
  });

  it('produces 0 DB writes and preserves object identity for read-only or healthy waves', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const recordSpy = vi.spyOn(store, 'record');
    const coordinator = new ImmuneTraceCoordinator({ store, now: () => 1_736_000_050_000 });

    const healthyWorker = makeNode({
      id: 'worker-ok',
      status: 'done',
      reconciliation: {
        verdict: 'verified_pass',
        summary: '已验真通过',
        claimedCompleted: true,
        mutatedSourceFiles: 1,
        verifyPassCount: 1,
        verifyFailCount: 0,
      },
    });
    const readOnlyWorker = makeNode({
      id: 'worker-ro',
      status: 'done',
      touchedFiles: [],
      reconciliation: {
        verdict: 'read_only',
        summary: '只读子代理',
        claimedCompleted: true,
        mutatedSourceFiles: 0,
        verifyPassCount: 0,
        verifyFailCount: 0,
      },
    });

    const healthyWs = makeTopologyWorkspace([healthyWorker, readOnlyWorker]);
    const noTopologyWs: WorkspaceSummary = {
      ...healthyWs,
      id: 'ws:no-topo',
      waves: [
        {
          ...healthyWs.waves[0]!,
          topology: undefined,
        },
      ],
    };

    const inputs = [healthyWs, noTopologyWs] as const;
    const output = coordinator.decorateWorkspacesWithTopologyTraces(inputs);

    expect(output).toBe(inputs);
    expect(recordSpy).not.toHaveBeenCalled();
    expect(store.listRecent({ limit: 50 })).toHaveLength(0);
  });

  it('integrates with getTrace, submitFeedback, getAuditSummary, and immune-audit', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = 1_736_000_050_000;
    const coordinator = new ImmuneTraceCoordinator({ store, now: () => nowMs });

    const unverifiedWorker = makeNode({
      id: 'worker-fp',
      reconciliation: {
        verdict: 'unverified_claim',
        summary: '缺少局部测试',
        claimedCompleted: true,
        mutatedSourceFiles: 1,
        verifyPassCount: 0,
        verifyFailCount: 0,
      },
    });
    const stalledWorker = makeNode({
      id: 'worker-stall',
      status: 'stalled',
      attribution: {
        elapsedMs: 60_000,
        activeMs: 5_000,
        blockedMs: 55_000,
        durationShare: 0.9,
        isCriticalPath: true,
        isBottleneck: true,
      },
      reconciliation: {
        verdict: 'in_progress',
        summary: '卡死等待输入',
        claimedCompleted: false,
        mutatedSourceFiles: 0,
        verifyPassCount: 0,
        verifyFailCount: 0,
      },
    });

    const decorated = coordinator.decorateWorkspacesWithTopologyTraces([
      makeTopologyWorkspace([unverifiedWorker, stalledWorker]),
    ]);
    const unverifiedTraceId = decorated[0]!.waves[0]!.topology!.nodes[0]!.reconciliation.traceId!;
    const stallTraceId = decorated[0]!.waves[0]!.topology!.nodes[1]!.reconciliation.traceId!;

    const retrieved = coordinator.getTrace(unverifiedTraceId);
    expect(retrieved?.traceId).toBe(unverifiedTraceId);
    expect(retrieved?.ruleId).toBe('shadow_subagent_unverified_claim');

    const fbResult = coordinator.submitFeedback(
      unverifiedTraceId,
      'false_positive',
      '主控已在后续统一验证',
    );
    expect(fbResult.ok).toBe(true);

    const summary = coordinator.getAuditSummary(7);
    expect(summary.totalTraces).toBe(2);
    const claimStats = summary.rules.find((r) => r.ruleId === 'shadow_subagent_unverified_claim');
    const stallStats = summary.rules.find((r) => r.ruleId === 'shadow_subagent_silent_stall');
    expect(claimStats?.totalHits).toBe(1);
    expect(claimStats?.falsePositiveFeedback).toBe(1);
    expect(stallStats?.totalHits).toBe(1);

    let auditJson = '';
    const auditCode = runImmuneAuditCommand({
      dbPath,
      sinceDays: 7,
      nowMs,
      json: true,
      stdout: {
        write(chunk: string) {
          auditJson += chunk;
        },
      },
    });
    expect(auditCode).toBe(0);
    const auditParsed = JSON.parse(auditJson) as {
      totalTraces: number;
      rules: Array<{ ruleId: string; falsePositiveFeedback: number }>;
    };
    expect(auditParsed.totalTraces).toBe(2);
    expect(
      auditParsed.rules.find((r) => r.ruleId === 'shadow_subagent_unverified_claim')
        ?.falsePositiveFeedback,
    ).toBe(1);
    expect(coordinator.getTrace(stallTraceId)?.ruleId).toBe('shadow_subagent_silent_stall');
  });

  it('runs runTopologySummaryCommand in empty and populated text/--json modes', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const nowMs = 1_736_500_000_000;

    // 1. Empty state (text + json)
    let emptyText = '';
    expect(
      runTopologySummaryCommand({
        dbPath,
        sinceDays: 7,
        now: () => nowMs,
        stdout: (line) => {
          emptyText += line;
        },
      }),
    ).toBe(0);
    expect(emptyText).toContain('近 7 天多代理拓扑核验摘要');
    expect(emptyText).toContain('暂无');

    let emptyJson = '';
    expect(
      runTopologySummaryCommand({
        dbPath,
        sinceDays: 7,
        json: true,
        now: () => nowMs,
        stdout: (line) => {
          emptyJson += line;
        },
      }),
    ).toBe(0);
    const parsedEmpty = JSON.parse(emptyJson) as TopologySummaryReport;
    expect(parsedEmpty.totalTopologyTraces).toBe(0);
    expect(parsedEmpty.unverifiedClaimCount).toBe(0);
    expect(parsedEmpty.silentStallCount).toBe(0);
    expect(parsedEmpty.rules).toHaveLength(0);
    expect(parsedEmpty.recentTraces).toHaveLength(0);

    // 2. Populated state with both topology rules + unrelated rule (should be filtered out)
    const store = createImmuneTraceStore({ dbPath });
    store.record({
      traceId: 'it_topo_claim_1',
      timestamp: nowMs - 10_000,
      sessionId: 'sess-1',
      waveId: 'wave-1',
      agent: 'antigravity',
      projectKey: 'agentBuild',
      ruleId: 'shadow_subagent_unverified_claim',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f1'],
        summary: 'Codex #1 声称完成但未验证 src/a.ts',
        affectedFiles: ['src/a.ts'],
      },
      counterfactual: { status: 'confirmed_waste', extraWastedMs: 5000 },
      userFeedback: 'helpful',
    });
    store.record({
      traceId: 'it_topo_stall_1',
      timestamp: nowMs - 5_000,
      sessionId: 'sess-1',
      waveId: 'wave-1',
      agent: 'antigravity',
      projectKey: 'agentBuild',
      ruleId: 'shadow_subagent_silent_stall',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f2'],
        summary: 'Claude #2 阻塞 45s，成为本波短板',
        affectedFiles: ['src/b.ts'],
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });
    store.record({
      traceId: 'it_unrelated_loop_1',
      timestamp: nowMs - 1_000,
      sessionId: 'sess-2',
      agent: 'pi',
      projectKey: 'agentBuild',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: [],
        summary: 'unrelated loop trace',
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });

    let textOut = '';
    expect(
      runTopologySummaryCommand({
        dbPath,
        sinceDays: 7,
        now: () => nowMs,
        stdout: (line) => {
          textOut += line;
        },
      }),
    ).toBe(0);
    expect(textOut).toContain('近 7 天多代理拓扑核验摘要');
    expect(textOut).toContain('[it_topo_claim_1]');
    expect(textOut).toContain('[it_topo_stall_1]');
    expect(textOut).toContain('agentBuild');
    expect(textOut).toContain('Codex #1 声称完成但未验证 src/a.ts');
    expect(textOut).toContain('Claude #2 阻塞 45s，成为本波短板');
    expect(textOut).toContain('vigil immune-trace <traceId>');
    expect(textOut).toContain('vigil golden export <traceId>');
    expect(textOut).not.toContain('it_unrelated_loop_1');

    let jsonOut = '';
    expect(
      runTopologySummaryCommand({
        dbPath,
        sinceDays: 7,
        json: true,
        now: () => nowMs,
        stdout: (line) => {
          jsonOut += line;
        },
      }),
    ).toBe(0);
    const parsed = JSON.parse(jsonOut) as TopologySummaryReport;
    expect(parsed.sinceDays).toBe(7);
    expect(parsed.totalTopologyTraces).toBe(2);
    expect(parsed.unverifiedClaimCount).toBe(1);
    expect(parsed.silentStallCount).toBe(1);
    expect(parsed.rules).toHaveLength(2);
    expect(parsed.recentTraces).toHaveLength(2);
    expect(parsed.recentTraces[0]!.traceId).toBe('it_topo_stall_1');
    expect(parsed.recentTraces[1]!.traceId).toBe('it_topo_claim_1');
    expect(parsed.recentTraces[1]!.affectedFiles).toEqual(['src/a.ts']);
  });

  it('parses topology CLI flags and rejects unexpected positional arguments', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');

    const basic = parseArgs(['topology']);
    expect(basic.command).toBe('topology');
    expect(basic.json).toBe(false);
    expect(basic.sinceDays).toBeUndefined();

    const withFlags = parseArgs(['topology', '--since-days', '14', '--json', '--db', dbPath]);
    expect(withFlags.command).toBe('topology');
    expect(withFlags.sinceDays).toBe(14);
    expect(withFlags.json).toBe(true);
    expect(withFlags.dbPath).toBe(dbPath);

    expect(() => parseArgs(['topology', 'unexpected-arg'])).toThrow(/topology 不接受位置参数/);

    // Smoke check through main()
    expect(await main(['topology', '--since-days', '14', '--json', '--db', dbPath])).toBe(0);
    expect(await main(['topology', 'unexpected-arg'])).toBe(1);
  });
});

describe('LiveDaemon — Pi parentSession file path resolution', () => {
  function createTestDaemon(homeDir: string): {
    readonly daemon: LiveDaemon;
    readonly emitBatch: (batch: LiveFactsBatch) => void;
    readonly messages: IpcServerMessage[];
  } {
    let onBatchCb: ((batch: LiveFactsBatch) => void) | undefined;
    const ingestion: LiveIngestionPort = {
      async start(onBatch) {
        onBatchCb = onBatch;
      },
      async stop() {
        onBatchCb = undefined;
      },
    };
    const messages: IpcServerMessage[] = [];
    const ipc: IpcServerPort = {
      socketPath: join(homeDir, 'test.sock'),
      async start(_handlers: IpcServerHandlers) {},
      broadcast(msg) {
        messages.push(msg);
      },
      async stop() {},
    };
    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoOpDiagnoserAdapter(),
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot: join(homeDir, '.vigil'),
      runtimeStateStore: null,
      hygieneSnoozeStore: null,
      codexAppServerBridge: null,
      broadcastDebounceMs: 0,
      enableCommandSlo: false,
      onLog: () => undefined,
    });
    return {
      daemon,
      emitBatch: (batch) => {
        if (onBatchCb !== undefined) {
          onBatchCb(batch);
        } else {
          daemon.handleBatch(batch);
        }
      },
      messages,
    };
  }

  function makePiBatch(options: {
    readonly sessionId: string;
    readonly sourcePath: string;
    readonly parentSession?: string;
    readonly subagentType?: string;
    readonly ts?: number;
  }): LiveFactsBatch {
    const ts = options.ts ?? 1_736_000_000_000;
    return {
      sessionId: options.sessionId,
      agentType: 'pi',
      cwd: '/work/proj',
      sourcePath: options.sourcePath,
      reset: true,
      warnings: [],
      events: [
        {
          kind: 'session_meta',
          id: `${options.sessionId}:meta`,
          parentId: null,
          ts,
          sessionId: options.sessionId,
          agentType: 'pi',
          cwd: '/work/proj',
          ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
          ...(options.subagentType === undefined ? {} : { subagentType: options.subagentType }),
        },
        {
          kind: 'user_prompt',
          id: `${options.sessionId}:u1`,
          parentId: `${options.sessionId}:meta`,
          ts: ts + 1,
          text: 'execute task',
        },
      ],
    };
  }

  it('resolves .jsonl file-path parentSession to parent UUID when parent arrives first', async () => {
    const dir = makeTempDir();
    const { daemon, emitBatch, messages } = createTestDaemon(dir);
    await daemon.start();
    try {
      const parentUuid = '11111111-1111-4111-8111-111111111111';
      const childUuid = '22222222-2222-4222-8222-222222222222';
      const parentPath = join(dir, '.multica', 'pi-sessions', '20261215T071431.475816000.jsonl');
      const childPath = join(dir, '.multica', 'pi-sessions', 'run-0', 'session.jsonl');

      emitBatch(makePiBatch({ sessionId: parentUuid, sourcePath: parentPath }));
      emitBatch(
        makePiBatch({
          sessionId: childUuid,
          sourcePath: childPath,
          parentSession: parentPath,
          subagentType: 'reviewer',
        }),
      );

      const childSnapshot = daemon.getSnapshots().find((s) => s.sessionId === childUuid);
      expect(childSnapshot?.parentSessionId).toBe(parentUuid);

      const childUpdates = messages.filter(
        (m): m is Extract<IpcServerMessage, { type: 'session_update' }> =>
          m.type === 'session_update' && m.session.sessionId === childUuid,
      );
      expect(childUpdates.at(-1)?.session.parentSessionId).toBe(parentUuid);
    } finally {
      await daemon.stop();
    }
  });

  it('upgrades child snapshot parentSessionId from path to parent UUID when child arrives first', async () => {
    const dir = makeTempDir();
    const { daemon, emitBatch, messages } = createTestDaemon(dir);
    await daemon.start();
    try {
      const parentUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const childUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const parentPath = join(dir, '.multica', 'pi-sessions', '20261215T071431.475816000.jsonl');
      const parentUnnormalizedPath = join(
        dir,
        '.multica',
        'pi-sessions',
        '.',
        '20261215T071431.475816000.jsonl',
      );
      const childPath = join(dir, '.multica', 'pi-sessions', 'run-0', 'session.jsonl');

      // 1. Child arrives before parent -> keeps raw path so isSubagent stays true while waiting
      emitBatch(
        makePiBatch({
          sessionId: childUuid,
          sourcePath: childPath,
          parentSession: parentUnnormalizedPath,
          subagentType: 'implementer',
        }),
      );
      const beforeParent = daemon.getSnapshots().find((s) => s.sessionId === childUuid);
      expect(beforeParent?.parentSessionId).toBe(parentUnnormalizedPath);

      // 2. Parent arrives later -> reconciles pending child link to parent's UUID and broadcasts update
      emitBatch(makePiBatch({ sessionId: parentUuid, sourcePath: parentPath }));

      const afterParent = daemon.getSnapshots().find((s) => s.sessionId === childUuid);
      expect(afterParent?.parentSessionId).toBe(parentUuid);

      const childUpdates = messages.filter(
        (m): m is Extract<IpcServerMessage, { type: 'session_update' }> =>
          m.type === 'session_update' && m.session.sessionId === childUuid,
      );
      expect(childUpdates.length).toBeGreaterThanOrEqual(2);
      expect(childUpdates.at(-1)?.session.parentSessionId).toBe(parentUuid);
    } finally {
      await daemon.stop();
    }
  });
});
