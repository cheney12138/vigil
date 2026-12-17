import { describe, expect, it } from 'vitest';

import {
  AnomalyEngine,
  EpisodeProjector,
  SessionEngine,
  buildNotchPillState,
  buildWaveLiveTelemetry,
  buildWorkspaceSummaries,
  evaluateDeliveryReceipt,
  evaluateWaveBudgetAlert,
  normalizeErrorFingerprint,
  verifyAnnotation,
} from '../../src/domain/index.js';
import { isBenignPluginPreToolHookBlock } from '../../src/domain/anomaly-engine.js';
import type { WorkWaveSessionInput } from '../../src/domain/work-wave.js';
import type {
  ActionCategory,
  Episode,
  FactEvent,
  LifecycleState,
  SemanticAnnotation,
  SessionProjection,
  SessionSummary,
  TurnProjection,
  WorkspaceCheckpointInput,
  WorkspacePolicyEvaluation,
  WorkspaceSilentRiskInput,
} from '../../src/domain/types.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/agentBuild';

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
    userPrompt: '修复稳定性问题',
    startedAt: TS,
    endedAt: TS + 30_000,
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
    touchedFiles: ['src/a.ts'],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-1',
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
    projectName: 'agentBuild',
    liveState: 'idle',
    lastActivityAt: TS,
    headline: '空闲',
    projection: makeProjection(),
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> & { id: string }): Episode {
  return {
    turnIndex: 0,
    phase: 'mutating',
    startedAt: TS,
    factIds: [],
    actionCount: 1,
    toolsUsed: {},
    evidenceLevel: 'static_only',
    touchedFiles: [],
    inspectedFiles: [],
    probeCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    mutationCount: 0,
    ruleAlerts: [],
    ...overrides,
  };
}

function makeAnnotation(overrides: Partial<SemanticAnnotation> = {}): SemanticAnnotation {
  return {
    id: 'ann-1',
    targetEpisodeId: 'ep-1',
    verdict: 'grounded_progress',
    confidence: 'high',
    citedFactIds: ['f1'],
    verificationStatus: 'pending',
    oneLineSummary: '已完成修复并验证',
    createdAt: TS,
    ...overrides,
  };
}

class FactSeqBuilder {
  readonly facts: FactEvent[] = [];
  private ts = TS;
  private seq = 0;
  private callSeq = 0;

  private nextId(): string {
    this.seq += 1;
    return `f${this.seq}`;
  }

  private nextTs(step = 1_000): number {
    this.ts += step;
    return this.ts;
  }

  prompt(text: string): this {
    this.facts.push({ id: this.nextId(), parentId: null, ts: this.nextTs(), kind: 'user_prompt', text });
    return this;
  }

  compact(): this {
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'compaction',
      tokensBefore: 100_000,
    });
    return this;
  }

  startAction(options: {
    tool: string;
    category: ActionCategory;
    targetPath?: string;
    command?: string;
    ts?: number;
  }): string {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: options.ts ?? this.nextTs(),
      kind: 'action_started',
      callId,
      tool: options.tool,
      category: options.category,
      ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
      ...(options.command === undefined ? {} : { command: options.command }),
    });
    return callId;
  }

  finishAction(
    callId: string,
    tool: string,
    options: {
      isError?: boolean;
      errorSummary?: string;
      errorFingerprint?: string;
      outputSummary?: string;
      ts?: number;
    } = {},
  ): this {
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: options.ts ?? this.nextTs(),
      kind: 'action_finished',
      callId,
      tool,
      isError: options.isError ?? false,
      ...(options.errorSummary === undefined ? {} : { errorSummary: options.errorSummary }),
      ...(options.errorFingerprint === undefined ? {} : { errorFingerprint: options.errorFingerprint }),
      ...(options.outputSummary === undefined ? {} : { outputSummary: options.outputSummary }),
    });
    return this;
  }

  action(
    options: {
      tool: string;
      category: ActionCategory;
      targetPath?: string;
      command?: string;
      isError?: boolean;
      errorSummary?: string;
      errorFingerprint?: string;
      outputSummary?: string;
    },
  ): this {
    const callId = this.startAction(options);
    return this.finishAction(callId, options.tool, options);
  }
}

function evalAnomaly(facts: readonly FactEvent[], userPrompt = 'fix') {
  const projector = new EpisodeProjector();
  for (const fact of facts) {
    projector.apply(fact);
  }
  const current = projector.getCurrentEpisode();
  const episodes = [...projector.getEpisodes(), ...(current === undefined ? [] : [current])];
  return new AnomalyEngine().evaluate({
    sessionId: 'sess-p1',
    userPrompt,
    facts,
    episodes,
  });
}

// ============================================================================
// P1-1: stalled state semantic conflict & Multica subdir fallback in work-wave
// ============================================================================

describe('P1-1: work-wave stalled semantic isolation & subdir fallback', () => {
  it('keeps stalled worker/wave non-running without washing out stalled state or workspace alert health', () => {
    const stalledSession = makeSession({
      sessionId: 'sess-stalled',
      liveState: 'stalled',
      lastActivityAt: TS + 90_000,
      projection: makeProjection({
        sessionId: 'sess-stalled',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'turn-stalled',
            isRunning: true,
            endedAt: undefined,
            currentStepStartedAt: TS + 10_000,
            currentStepLabel: '正在运行 npm test',
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([stalledSession], { nowMs: TS + 180_000 });
    expect(workspaces).toHaveLength(1);
    const ws = workspaces[0]!;
    const wave = ws.waves[0]!;
    const worker = wave.workers[0]!;

    expect(worker.liveState).toBe('stalled');
    expect(worker.isRunning).toBe(false);
    expect(wave.isRunning).toBe(false);
    expect(wave.activeGuardrail?.code).toBe('stalled');
    expect(wave.health).toBe('alert');
    expect(wave.activeAlertBanner).toContain('npm test');
    expect(wave.steeringGuidance?.headline).toBe('当前步骤长时间无响应');

    expect(ws.isBusy).toBe(false);
    expect(ws.activeWorkerCount).toBe(0);
    expect(ws.health).toBe('alert');
    expect(ws.activeAlertBanner).toBe(wave.activeAlertBanner);
    expect(ws.steeringGuidance).toEqual(wave.steeringGuidance);

    const notch = buildNotchPillState(workspaces);
    expect(notch.isBouncing).toBe(false);
    expect(notch.activeTaskCount).toBe(0);
    expect(notch.dotTone).toBe('alert');
  });

  it('does not heal a stalled orchestrator to thinking when its only child is also stalled', () => {
    const orch = makeSession({
      sessionId: 'agy-orch',
      agentType: 'antigravity',
      liveState: 'stalled',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'agy-orch',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'orch-t1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            currentStepLabel: '等待子任务回执',
            touchedFiles: [],
          }),
        ],
      }),
    });
    const child = makeSession({
      sessionId: 'agy-child',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch',
      subagentType: 'Build Worker',
      liveState: 'stalled',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'agy-child',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'child-t1',
            startedAt: TS + 5_000,
            endedAt: undefined,
            isRunning: true,
            currentStepLabel: '正在执行 vitest',
            touchedFiles: ['src/x.ts'],
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([orch, child], { nowMs: TS + 180_000 })[0]!;
    const wave = ws.waves[0]!;
    const masterRow = wave.workers.find((w) => w.sessionId === 'agy-orch')!;
    const childRow = wave.workers.find((w) => w.sessionId === 'agy-child')!;

    expect(masterRow.liveState).toBe('stalled');
    expect(masterRow.isRunning).toBe(false);
    expect(childRow.liveState).toBe('stalled');
    expect(childRow.isRunning).toBe(false);
    expect(wave.isRunning).toBe(false);
    expect(wave.health).toBe('alert');
    expect(ws.isBusy).toBe(false);
    expect(ws.health).toBe('alert');

    const notch = buildNotchPillState([ws]);
    expect(notch.isBouncing).toBe(false);
    expect(notch.dotTone).toBe('alert');
  });

  it('heals a stalled orchestrator to thinking when a real active child is still running', () => {
    const orch = makeSession({
      sessionId: 'agy-orch',
      agentType: 'antigravity',
      liveState: 'stalled',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'agy-orch',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [makeTurn({ id: 'orch-t1', startedAt: TS, endedAt: undefined, isRunning: true })],
      }),
    });
    const activeChild = makeSession({
      sessionId: 'agy-child-live',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch',
      liveState: 'executing_tool',
      lastActivityAt: TS + 80_000,
      projection: makeProjection({
        sessionId: 'agy-child-live',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({ id: 'child-t1', startedAt: TS + 5_000, endedAt: undefined, isRunning: true }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([orch, activeChild])[0]!;
    const wave = ws.waves[0]!;
    const masterRow = wave.workers.find((w) => w.sessionId === 'agy-orch')!;
    expect(masterRow.liveState).toBe('thinking');
    expect(masterRow.isRunning).toBe(true);
    expect(wave.isRunning).toBe(true);
    expect(ws.isBusy).toBe(true);
  });

  it('falls back to workspaceOwner.cwd for Multica subdir worktree policy, checkpoint, and silent-risk maps', () => {
    const rootCwd = '/Users/dev/monorepo';
    const subWorktreeCwd = '/Users/dev/monorepo/.multica/worktrees/sub-1';
    const rootSession = makeSession({
      sessionId: 'multica-root',
      agentType: 'antigravity',
      cwd: rootCwd,
      projectName: 'monorepo',
      liveState: 'idle',
      lastActivityAt: TS + 90_000,
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        issueId: 'issue-root',
        identifier: 'VIG-10',
        title: '根任务',
        rootIssueId: 'issue-root',
        rootIdentifier: 'VIG-10',
      },
      projection: makeProjection({
        sessionId: 'multica-root',
        agentType: 'antigravity',
        cwd: rootCwd,
        turns: [],
      }),
    });
    const multicaSession = makeSession({
      sessionId: 'multica-sub',
      cwd: subWorktreeCwd,
      projectName: 'monorepo',
      liveState: 'idle',
      lastActivityAt: TS + 60_000,
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        issueId: 'issue-sub',
        identifier: 'VIG-12',
        title: '修复工作树对账',
        rootIssueId: 'issue-root',
        rootIdentifier: 'VIG-10',
      },
      projection: makeProjection({
        sessionId: 'multica-sub',
        cwd: subWorktreeCwd,
        turns: [
          makeTurn({
            id: 'turn-m1',
            isRunning: false,
            touchedFiles: [`${subWorktreeCwd}/src/app.ts`],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · vitest 通过',
              mutatedSourceFiles: 1,
            },
          }),
        ],
      }),
    });

    const expectedWaveId = 'wave:single:multica-sub:turn-m1';
    const policyEvaluationByCwd = new Map<string, WorkspacePolicyEvaluation>([
      [
        rootCwd,
        {
          waveId: expectedWaveId,
          codeViolations: [
            {
              ruleId: 'no-direct-main',
              kind: 'code',
              severity: 'red',
              reason: '禁止绕过主干检查',
              fixPrompt: '请切回特性分支后再提交',
            },
          ],
          contractGaps: [],
          ruleCount: 1,
        },
      ],
    ]);
    const checkpointInputByCwd = new Map<string, WorkspaceCheckpointInput>([
      [
        rootCwd,
        {
          waveId: expectedWaveId,
          checkpoint: {
            id: 'cp-1',
            waveId: expectedWaveId,
            status: 'ready',
            baseCommit: 'abc123',
            createdAt: TS,
            rollbackFiles: [],
            rollbackFileCount: 0,
          },
        },
      ],
    ]);
    const silentRiskInputByCwd = new Map<string, WorkspaceSilentRiskInput>([
      [
        rootCwd,
        {
          waveId: expectedWaveId,
          diffText: 'diff --git a/src/app.ts b/src/app.ts\n+console.log("debug");\n',
        },
      ],
    ]);

    const ws = buildWorkspaceSummaries([rootSession, multicaSession], {
      policyEvaluationByCwd,
      checkpointInputByCwd,
      silentRiskInputByCwd,
    })[0]!;
    const wave = ws.waves.find((w) => w.id === expectedWaveId)!;
    expect(wave).toBeDefined();
    expect(wave.policyViolations).toHaveLength(1);
    expect(wave.policyViolations![0]!.ruleId).toBe('no-direct-main');
    expect(wave.checkpoint?.status).toBe('ready');
    expect(wave.checkpoint?.id).toBe('cp-1');
  });
});

// ============================================================================
// P1-3: anomaly-engine cross-turn reset, read-only shell, tool typo, security deny, verifyAnnotation
// ============================================================================

describe('P1-3: anomaly-engine & verifyAnnotation hardening', () => {
  it('resets error_loop accumulator on user_prompt and compaction boundaries', () => {
    const acrossPrompt = new FactSeqBuilder()
      .prompt('turn 1')
      .action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'ERR_ALPHA' })
      .action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'ERR_ALPHA' })
      .prompt('turn 2')
      .action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'ERR_ALPHA' });
    expect(evalAnomaly(acrossPrompt.facts).alerts.filter((a) => a.code === 'error_loop')).toEqual([]);

    const acrossCompaction = new FactSeqBuilder()
      .prompt('long turn')
      .action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'ERR_BETA' })
      .action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'ERR_BETA' })
      .compact()
      .action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'ERR_BETA' });
    expect(evalAnomaly(acrossCompaction.facts).alerts.filter((a) => a.code === 'error_loop')).toEqual([]);
  });

  it('does NOT clear active shell build/test error_loop when read-only shell commands succeed', () => {
    const readOnlyCommands = ['ls -la', 'cat src/a.ts', 'git status', 'pwd', 'head -n 5 src/a.ts', 'tail -n 5 src/a.ts', 'rg Foo src', 'find src -maxdepth 2'];
    const b = new FactSeqBuilder().prompt('fix tests');
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'TS2304: Cannot find Foo' });
    b.action({ tool: 'bash', category: 'inspect', command: readOnlyCommands[0]!, isError: false });
    b.action({ tool: 'bash', category: 'probe', command: 'git status', isError: false });
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'TS2304: Cannot find Foo' });
    b.action({ tool: 'bash', category: 'inspect', command: 'rg Foo src', isError: false });
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'TS2304: Cannot find Foo' });
    b.action({ tool: 'bash', category: 'inspect', command: 'cat src/a.ts', isError: false });
    b.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'TS2304: Cannot find Foo' });

    const res = evalAnomaly(b.facts);
    const loop = res.alerts.find((a) => a.code === 'error_loop');
    expect(loop).toBeDefined();
    expect(loop!.metricValue).toBe(4);

    // Ensure every listed read-only command fails to clear an active loop
    for (const cmd of readOnlyCommands) {
      const builder = new FactSeqBuilder().prompt('fix build');
      builder.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'Error: failed' });
      builder.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'Error: failed' });
      builder.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'Error: failed' });
      builder.action({ tool: 'bash', category: 'inspect', command: cmd, isError: false });
      builder.action({ tool: 'bash', category: 'verify', command: 'npm test', isError: true, errorSummary: 'Error: failed' });
      expect(evalAnomaly(builder.facts).alerts.some((a) => a.code === 'error_loop')).toBe(true);
    }
  });

  it('recognizes mcp_agy-fast_fast_run_checks (hyphen) as a shell execution tool', () => {
    const b = new FactSeqBuilder().prompt('run checks');
    for (let i = 0; i < 4; i += 1) {
      b.action({ tool: 'read_file', category: 'inspect', targetPath: 'src/a.ts', isError: false });
      b.action({
        tool: 'mcp_agy-fast_fast_run_checks',
        category: 'other',
        isError: true,
        errorSummary: 'Check failed: exit code 1',
      });
    }
    const loop = evalAnomaly(b.facts).alerts.find((a) => a.code === 'error_loop');
    expect(loop).toBeDefined();
    expect(loop!.metricValue).toBe(4);
  });

  it('never exempts real security denials in isBenignPluginPreToolHookBlock even for inspect tools', () => {
    expect(
      isBenignPluginPreToolHookBlock(
        'tool call denied by pre-tool hook: rm -rf / is blocked',
        'inspect',
        'inspect_shell',
      ),
    ).toBe(false);
    expect(
      isBenignPluginPreToolHookBlock(
        'blocked by pre-tool hook: git push --force denied',
        'inspect',
        'inspect_git',
      ),
    ).toBe(false);
    expect(
      isBenignPluginPreToolHookBlock(
        'denied by pre-tool hook: sudo is forbidden',
        'inspect',
        'inspect_exec',
      ),
    ).toBe(false);
    expect(
      isBenignPluginPreToolHookBlock(
        'blocked by pre-tool hook: secret access to .env is prohibited',
        'read',
        'read_file',
      ),
    ).toBe(false);
    expect(
      isBenignPluginPreToolHookBlock(
        'tool call denied by pre-tool hook: policy hard-deny triggered',
        'inspect',
        'inspect_tool',
      ),
    ).toBe(false);
  });

  it('rejects grounded_progress annotations when turn or episode has unverified_mutation or failing_exit', () => {
    const factsById = new Map<string, FactEvent>([
      ['f1', { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: 'fix' }],
    ]);

    const unverifiedTurn = makeTurn({
      id: 't-unverified',
      mutationCount: 2,
      verifyPassCount: 1,
      evidenceLevel: 'unverified_mutation',
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 2 文件 · 验证后又改 1 文件未重测',
        mutatedSourceFiles: 2,
      },
    });
    const resUnverified = verifyAnnotation(
      makeAnnotation({ id: 'a1', targetTurnId: 't-unverified', targetEpisodeId: 'ep-1' }),
      factsById,
      [makeEpisode({ id: 'ep-1', mutationCount: 1, verifyPassCount: 1 })],
      [unverifiedTurn],
    );
    expect(resUnverified.verificationStatus).toBe('rejected_hallucination');

    const failingTurn = makeTurn({
      id: 't-failing',
      mutationCount: 1,
      verifyPassCount: 1,
      verifyFailCount: 1,
      evidenceLevel: 'failing_loop',
      deliveryReceipt: {
        verdict: 'failing_exit',
        summary: '改 1 文件 · 末次校验仍失败',
        mutatedSourceFiles: 1,
      },
    });
    const resFailing = verifyAnnotation(
      makeAnnotation({ id: 'a2', targetTurnId: 't-failing', targetEpisodeId: 'ep-1' }),
      factsById,
      [makeEpisode({ id: 'ep-1', mutationCount: 1, verifyPassCount: 1 })],
      [failingTurn],
    );
    expect(resFailing.verificationStatus).toBe('rejected_hallucination');

    const failingEpisode = makeEpisode({
      id: 'ep-fail',
      mutationCount: 1,
      verifyPassCount: 1,
      verifyFailCount: 1,
      evidenceLevel: 'failing_loop',
    });
    const resEpisode = verifyAnnotation(
      makeAnnotation({ id: 'a3', targetEpisodeId: 'ep-fail' }),
      factsById,
      [failingEpisode],
    );
    expect(resEpisode.verificationStatus).toBe('rejected_hallucination');
  });
});

// ============================================================================
// P1-4: quality-guard compound command trailing failure & stale verification
// ============================================================================

describe('P1-4: quality-guard compound trailing failures & stale background verification', () => {
  it('never marks compound commands like vite build && npm test as verified_pass when trailing segment fails', () => {
    const cases = [
      {
        cmd: 'vite build && npm test',
        err: '✓ built in 1.24s\nAssertionError: expected 1 to equal 2\nTests: 1 failed, 5 passed',
      },
      {
        cmd: 'tsc && vitest run',
        err: '✓ built in 800ms\nFAIL tests/a.test.ts\nTest Files  1 failed (1)',
      },
      {
        cmd: 'npx vite build && npm test',
        err: '✓ built in 900ms\nCommand exited with code 1',
      },
    ];

    for (const c of cases) {
      const b = new FactSeqBuilder().prompt('build and test');
      b.action({ tool: 'edit', category: 'mutate', targetPath: `${CWD}/src/app.ts` });
      b.action({
        tool: 'bash',
        category: 'verify',
        command: c.cmd,
        isError: true,
        errorSummary: c.err,
      });

      const receipt = evaluateDeliveryReceipt({ facts: b.facts, cwd: CWD });
      expect(receipt.verdict).toBe('failing_exit');
    }
  });

  it('still allows benign trailing | grep pipe after build pass proof without failure markers', () => {
    const b = new FactSeqBuilder().prompt('build and grep');
    b.action({ tool: 'edit', category: 'mutate', targetPath: `${CWD}/src/app.ts` });
    b.action({
      tool: 'bash',
      category: 'verify',
      command: 'npx vite build 2>&1 | grep -E "WARN|TODO"',
      isError: true,
      errorSummary: '✓ built in 1.12s',
    });

    const receipt = evaluateDeliveryReceipt({ facts: b.facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
  });

  it('rejects stale background verification started BEFORE lastSourceMutationTs even if it finishes AFTER', () => {
    const b = new FactSeqBuilder().prompt('edit while background test runs');
    const bgVerifyId = b.startAction({
      tool: 'bash',
      category: 'verify',
      command: 'npx vitest run',
      ts: TS + 1_000,
    });
    const mutId = b.startAction({
      tool: 'edit',
      category: 'mutate',
      targetPath: `${CWD}/src/app.ts`,
      ts: TS + 5_000,
    });
    b.finishAction(mutId, 'edit', { isError: false, ts: TS + 5_500 });
    b.finishAction(bgVerifyId, 'bash', {
      isError: false,
      outputSummary: '12 passed',
      ts: TS + 10_000,
    });

    const receipt = evaluateDeliveryReceipt({ facts: b.facts, cwd: CWD });
    expect(receipt.verdict).toBe('unverified_mutation');
  });

  it('accepts verification started AFTER lastSourceMutationTs as verified_pass', () => {
    const b = new FactSeqBuilder().prompt('edit then verify');
    const mutId = b.startAction({
      tool: 'edit',
      category: 'mutate',
      targetPath: `${CWD}/src/app.ts`,
      ts: TS + 1_000,
    });
    b.finishAction(mutId, 'edit', { isError: false, ts: TS + 1_500 });
    const verifyId = b.startAction({
      tool: 'bash',
      category: 'verify',
      command: 'npx vitest run',
      ts: TS + 2_000,
    });
    b.finishAction(verifyId, 'bash', {
      isError: false,
      outputSummary: '12 passed',
      ts: TS + 8_000,
    });

    const receipt = evaluateDeliveryReceipt({ facts: b.facts, cwd: CWD });
    expect(receipt.verdict).toBe('verified_pass');
  });
});

// ============================================================================
// P1-5: wave-telemetry mixed-model context fill ratio
// ============================================================================

describe('P1-5: wave-telemetry mixed-model context utilization ratio', () => {
  it('computes per-session ratio using each session model window instead of mixing 350K Gemini into 200K Claude', () => {
    const geminiTurn = makeTurn({
      id: 't-gemini',
      startedAt: TS,
      endedAt: TS + 10_000,
      telemetry: {
        inputTokens: 350_000,
        outputTokens: 5_000,
        totalTokens: 355_000,
        llmCalls: 1,
        latestContextTokens: 350_000,
        latestModel: 'google/gemini-2.5-pro',
      },
    });
    const claudeTurn = makeTurn({
      id: 't-claude',
      startedAt: TS + 5_000,
      endedAt: TS + 20_000,
      telemetry: {
        inputTokens: 40_000,
        outputTokens: 2_000,
        totalTokens: 42_000,
        llmCalls: 1,
        latestContextTokens: 40_000,
        latestModel: 'anthropic/claude-sonnet-4',
      },
    });

    const live = buildWaveLiveTelemetry([geminiTurn, claudeTurn]);
    expect(live).toBeDefined();
    expect(live!.contextFillRatio).toBe(0.35);
    expect(live!.latestContextTokens).toBe(350_000);
    expect(live!.contextWindowTokens).toBe(1_000_000);
    expect(live!.model).toBe('google/gemini-2.5-pro');
    expect(live!.budgetAlert).toBeUndefined();
  });

  it('picks the higher-utilization 200K Claude session as bottleneck when its ratio exceeds 1M Gemini', () => {
    const geminiTurn = makeTurn({
      id: 't-gemini',
      startedAt: TS,
      endedAt: TS + 30_000,
      telemetry: {
        inputTokens: 350_000,
        outputTokens: 5_000,
        totalTokens: 355_000,
        llmCalls: 1,
        latestContextTokens: 350_000,
        latestModel: 'google/gemini-2.5-pro',
      },
    });
    const claudeTurn = makeTurn({
      id: 't-claude',
      startedAt: TS + 2_000,
      endedAt: TS + 15_000,
      telemetry: {
        inputTokens: 180_000,
        outputTokens: 2_000,
        totalTokens: 182_000,
        llmCalls: 1,
        latestContextTokens: 180_000,
        latestModel: 'anthropic/claude-sonnet-4',
      },
    });

    const live = buildWaveLiveTelemetry([geminiTurn, claudeTurn]);
    expect(live).toBeDefined();
    expect(live!.contextFillRatio).toBe(0.9);
    expect(live!.latestContextTokens).toBe(180_000);
    expect(live!.contextWindowTokens).toBe(200_000);
    expect(live!.model).toBe('anthropic/claude-sonnet-4');
    expect(live!.budgetAlert).toBeUndefined();
    expect(evaluateWaveBudgetAlert(live!.contextFillRatio)?.severity).toBe('red');
  });
});

// ============================================================================
// AGY sandbox boilerplate denoising & generic exit-code loop scoping
// ============================================================================

describe('AGY sandbox error denoising & generic exit-code error_loop scoping', () => {
  const sandboxNotice =
    'There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.';

  it('strips multi-line and single-line collapsed AGY sandbox boilerplate in normalizeErrorFingerprint', () => {
    const multiLine = [
      'Created At: 2026-12-07T10:35:54+08:00',
      'Completed At: 2026-12-07T10:36:01+08:00',
      'Command exited with code 1.',
      '',
      sandboxNotice,
      '',
      'Command output:',
      'file:///Users/dev/proj/eval1.mjs:18',
      'TypeError: parser.parseLine is not a function',
    ].join('\n');

    const collapsed = `Command exited with code 1. ${sandboxNotice} Command output: TypeError: parser.parseLine is not a function`;

    expect(normalizeErrorFingerprint(multiLine)).toBe('parser.parseline is not a function');
    expect(normalizeErrorFingerprint(collapsed)).toBe('parser.parseline is not a function');
  });

  it('preserves command exited with code <n> fallback when no real output exists', () => {
    const emptyMultiLine = [
      'Created At: 2026-12-07T10:35:54+08:00',
      'Completed At: 2026-12-07T10:36:01+08:00',
      'Command exited with code 1.',
      '',
      sandboxNotice,
      '',
      'Command output:',
    ].join('\n');
    const emptyCollapsed = `Command exited with code 1. ${sandboxNotice}`;

    expect(normalizeErrorFingerprint(emptyMultiLine)).toBe('command exited with code <n>');
    expect(normalizeErrorFingerprint(emptyCollapsed)).toBe('command exited with code <n>');
  });

  it('does NOT fire error_loop for 3 different shell commands failing with empty Command exited with code 1.', () => {
    const b = new FactSeqBuilder()
      .prompt('check files')
      .action({
        tool: 'run_command',
        category: 'other',
        command: 'test -f /tmp/missing-a',
        isError: true,
        errorSummary: 'Command exited with code 1.',
      })
      .action({
        tool: 'run_command',
        category: 'other',
        command: 'diff /tmp/a /tmp/b',
        isError: true,
        errorSummary: 'Command exited with code 1.',
      })
      .action({
        tool: 'run_command',
        category: 'other',
        command: 'cmp /tmp/x /tmp/y',
        isError: true,
        errorSummary: 'Command exited with code 1.',
      });

    expect(evalAnomaly(b.facts).alerts.filter((a) => a.code === 'error_loop')).toEqual([]);
  });

  it('DOES fire error_loop when the exact same shell command fails 4 times with empty Command exited with code 1.', () => {
    const b = new FactSeqBuilder().prompt('retry same command');
    for (let i = 0; i < 4; i += 1) {
      b.action({
        tool: 'run_command',
        category: 'verify',
        command: 'npm run custom-check',
        isError: true,
        errorSummary: 'Command exited with code 1.',
      });
    }

    const loop = evalAnomaly(b.facts).alerts.find((a) => a.code === 'error_loop');
    expect(loop).toBeDefined();
    expect(loop?.metricValue).toBe(4);
  });
});
