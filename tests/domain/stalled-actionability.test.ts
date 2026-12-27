import { afterEach, describe, expect, it, vi } from 'vitest';

import { LiveDaemon } from '../../src/app/live-daemon.js';
import {
  buildStalledCommandDiagnosis,
  classifyStalledActionability,
  evaluateCommandSlo,
  isBoundedTimeoutTool,
} from '../../src/domain/command-slo.js';
import { SessionEngine } from '../../src/domain/index.js';
import {
  extractWorkerRoleTitle,
  sanitizeWorkerDisplayTitle,
} from '../../src/domain/prompt-cleaner.js';
import type {
  Episode,
  FactEvent,
  SessionProjection,
  SessionSummary,
  StalledCommandDiagnosis,
  TurnProjection,
} from '../../src/domain/types.js';
import {
  buildWorkspaceSummaries,
  type WorkWaveSessionInput,
} from '../../src/domain/work-wave.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  ProcessProbePort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
  TraceRecorderPort,
} from '../../src/ports/index.js';

const TS = 1_736_000_000_000;
const CWD = '/Users/dev/stalled-actionability-proj';
const CLEANUP: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of CLEANUP.splice(0).reverse()) {
    await fn();
  }
});

class NoopIngestion implements LiveIngestionPort {
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    void onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop-diagnoser';

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `noop:${request.sessionId}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: TS,
    };
  }
}

class MockIpc implements IpcServerPort {
  readonly broadcasts: IpcServerMessage[] = [];
  handlers: IpcServerHandlers | null = null;

  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }
  async stop(): Promise<void> {
    this.handlers = null;
  }
  broadcast(message: IpcServerMessage): void {
    this.broadcasts.push(message);
  }
  getSubscriberCount(): number {
    return 1;
  }
}

class RecordingTrace implements TraceRecorderPort {
  readonly entries: Array<{ event: string; data: Readonly<Record<string, unknown>> | undefined }> =
    [];

  record(event: string, data?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ event, data });
  }
}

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
    userPrompt: '执行测试检查',
    startedAt: TS,
    endedAt: undefined,
    isRunning: true,
    dominantPhase: 'verifying',
    evidenceLevel: 'static_only',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 1,
    mutationCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    ...overrides,
  };
}

function makeProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  const sessionId = overrides.sessionId ?? 'sess-1';
  const ep: Episode = {
    id: 'ep-1',
    sessionId,
    phase: 'verifying',
    startedAt: TS,
    endedAt: undefined,
    actionCount: 1,
    mutationCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    errorCount: 0,
    factIds: ['f1'],
    evidenceLevel: 'static_only',
    summary: '执行检查',
    touchedFiles: [],
  };
  return {
    sessionId,
    cwd: CWD,
    agentType: overrides.agentType ?? 'antigravity',
    lifecycleState: overrides.lifecycleState ?? 'executing_tool',
    episodes: [ep],
    turns: [makeTurn()],
    summary: EMPTY_SUMMARY,
    ruleAlerts: [],
    annotations: [],
    health: 'healthy',
    ...overrides,
  };
}

function makeSession(overrides: Partial<WorkWaveSessionInput> = {}): WorkWaveSessionInput {
  const sessionId = overrides.sessionId ?? 'sess-1';
  const agentType = overrides.agentType ?? 'antigravity';
  return {
    sessionId,
    agentType,
    cwd: CWD,
    projectName: 'stalled-actionability-proj',
    isActive: true,
    liveState: 'executing_tool',
    lastActivityAt: TS + 5_000,
    headline: '',
    projection: makeProjection({ sessionId, agentType, ...overrides.projection }),
    ...overrides,
  };
}

describe('isBoundedTimeoutTool & classifyStalledActionability', () => {
  it('大小写不敏感识别自带硬超时熔断的托管工具', () => {
    expect(isBoundedTimeoutTool('mcp_agy-fast_fast_run_checks')).toBe(true);
    expect(isBoundedTimeoutTool('MCP_AGY_FAST_FAST_RUN_CHECKS')).toBe(true);
    expect(isBoundedTimeoutTool('fast_run_checks')).toBe(true);
    expect(isBoundedTimeoutTool('Run_Checks')).toBe(true);
    expect(isBoundedTimeoutTool('custom_mcp_run_checks')).toBe(true);

    expect(isBoundedTimeoutTool('run_command')).toBe(false);
    expect(isBoundedTimeoutTool('bash')).toBe(false);
    expect(isBoundedTimeoutTool('')).toBe(false);
    expect(isBoundedTimeoutTool(undefined)).toBe(false);
  });

  it('活跃进程或保护期内的 bounded timeout 工具分流为 wait_for_timeout，否则为 action_required', () => {
    const cleanEval = evaluateCommandSlo('git status', CWD);
    // 1. OS probe 确认仍在运行或活跃构建树 -> wait_for_timeout
    expect(
      classifyStalledActionability({
        toolName: 'bash',
        evaluation: cleanEval,
        elapsedMs: 120_000,
        probe: { verdict: 'active_build_tree' },
      }),
    ).toBe('wait_for_timeout');
    expect(
      classifyStalledActionability({
        toolName: 'run_command',
        evaluation: cleanEval,
        elapsedMs: 120_000,
        probe: { verdict: 'running' },
      }),
    ).toBe('wait_for_timeout');

    // 2. bounded timeout 工具、无反模式、未卡死且在硬超时保护期内 -> wait_for_timeout
    expect(
      classifyStalledActionability({
        toolName: 'mcp_agy-fast_fast_run_checks',
        evaluation: cleanEval,
        elapsedMs: 65_000,
        probe: { verdict: 'not_found' },
      }),
    ).toBe('wait_for_timeout');

    // 超出硬超时保护期 Math.max(180_000, effectiveTimeoutMs * 2) -> action_required
    expect(
      classifyStalledActionability({
        toolName: 'mcp_agy-fast_fast_run_checks',
        evaluation: cleanEval,
        elapsedMs: Math.max(180_000, cleanEval.effectiveTimeoutMs * 2),
        probe: { verdict: 'not_found' },
      }),
    ).toBe('action_required');

    // bounded timeout 工具但命中等输入/CPU空转 -> action_required
    expect(
      classifyStalledActionability({
        toolName: 'mcp_agy-fast_fast_run_checks',
        evaluation: cleanEval,
        elapsedMs: 65_000,
        probe: { verdict: 'waiting_io_or_input' },
      }),
    ).toBe('action_required');
    expect(
      classifyStalledActionability({
        toolName: 'mcp_agy-fast_fast_run_checks',
        evaluation: cleanEval,
        elapsedMs: 65_000,
        probe: { verdict: 'cpu_spin_runaway' },
      }),
    ).toBe('action_required');

    // bounded timeout 工具但含反模式 -> action_required
    const antiEval = evaluateCommandSlo('grep -rn foo .', CWD);
    expect(antiEval.antiPatterns.length).toBeGreaterThan(0);
    expect(
      classifyStalledActionability({
        toolName: 'mcp_agy-fast_fast_run_checks',
        evaluation: antiEval,
        elapsedMs: 65_000,
      }),
    ).toBe('action_required');

    // 普通 bash / run_command 无活跃进程 -> action_required
    expect(
      classifyStalledActionability({
        toolName: 'bash',
        evaluation: cleanEval,
        elapsedMs: 65_000,
        probe: { verdict: 'not_found' },
      }),
    ).toBe('action_required');

    // grep -r / find . 等反模式即使 OS probe 返回 running / active_build_tree，也绝不能降级为 wait_for_timeout
    expect(
      classifyStalledActionability({
        toolName: 'bash',
        evaluation: antiEval,
        elapsedMs: 30_000,
        probe: { verdict: 'running' },
      }),
    ).toBe('action_required');
    expect(
      classifyStalledActionability({
        toolName: 'bash',
        evaluation: evaluateCommandSlo('find . -name "*.ts"', CWD),
        elapsedMs: 30_000,
        probe: { verdict: 'active_build_tree' },
      }),
    ).toBe('action_required');
  });

  it('无硬超时的 run_command 在超过 hardCeilingMs 且遥测停滞或超过 10 分钟后升级为 action_required', () => {
    const testScriptEval = evaluateCommandSlo('bash test-all.sh', CWD);
    const hardCeilingMs =
      testScriptEval.hardCeilingMs ?? Math.max(180_000, testScriptEval.effectiveTimeoutMs * 3);

    expect(
      classifyStalledActionability({
        toolName: 'run_command',
        evaluation: testScriptEval,
        elapsedMs: Math.max(500_000, hardCeilingMs + 20_000),
        probe: {
          verdict: 'running',
          cpuPercent: 0.0,
          stdoutBytesDelta: 0,
          pidChurn: false,
        },
      }),
    ).toBe('action_required');

    expect(
      classifyStalledActionability({
        toolName: 'run_command',
        evaluation: testScriptEval,
        elapsedMs: Math.max(hardCeilingMs, 600_000) + 300_000,
        probe: { verdict: 'running' },
      }),
    ).toBe('action_required');

    expect(
      classifyStalledActionability({
        toolName: 'mcp_agy-fast_fast_run_checks',
        evaluation: testScriptEval,
        elapsedMs: 900_000,
        probe: { verdict: 'active_build_tree' },
      }),
    ).toBe('wait_for_timeout');
  });
});

describe('buildStalledCommandDiagnosis · 两档分流与宿主感知 actionHint', () => {
  const cleanEval = evaluateCommandSlo('git status', CWD);

  it('wait_for_timeout 替换兜底原因并给出暂无需介入提示', () => {
    const diag = buildStalledCommandDiagnosis({
      command: 'git status',
      evaluation: cleanEval,
      elapsedMs: 45_000,
      toolName: 'mcp_agy-fast_fast_run_checks',
      agentType: 'antigravity',
      isSubagent: true,
    });
    expect(diag.actionability).toBe('wait_for_timeout');
    expect(diag.diagnosisHeadline).toContain('工具会在超时后自动回收');
    expect(diag.diagnosisHeadline).not.toContain('超出该类命令预期耗时');
    expect(diag.actionHint).toBe('暂无需介入 · 等待工具超时自动回收，超 2 分钟仍无进展再处理');
  });

  it('无硬超时 run_command 处于 wait_for_timeout 时不谎称工具会自动回收', () => {
    const testEval = evaluateCommandSlo('npm test', CWD);
    const diag = buildStalledCommandDiagnosis({
      command: 'npm test',
      evaluation: testEval,
      elapsedMs: 120_000,
      toolName: 'run_command',
      agentType: 'antigravity',
      probe: { verdict: 'running' },
    });
    expect(diag.actionability).toBe('wait_for_timeout');
    expect(diag.diagnosisHeadline).not.toContain('工具会在超时后自动回收');
    expect(diag.diagnosisHeadline).toContain('进程仍在运行中，可继续观察或手动介入');
    expect(diag.actionHint).toBe('进程仍在运行中 · 如长时间无新输出请切回窗口检查');
  });

  it('action_required + IDE 宿主子任务给出面向主控的止损指引并清洗子任务名', () => {
    const diag = buildStalledCommandDiagnosis({
      command: 'git status',
      evaluation: cleanEval,
      elapsedMs: 90_000,
      toolName: 'run_command',
      agentType: 'antigravity',
      isSubagent: true,
      workerRoleTitle: '你是 Wave 2-3 (Video Frame Capture & Preview Polish Engineer)...',
    });
    expect(diag.actionability).toBe('action_required');
    expect(diag.actionHint).toBe('子任务疑似死挂 · 复制止损指令发给主控中止或重派');
    expect(diag.diagnosisHeadline).toContain('子任务「Wave 2-3」的 ');
    expect(diag.diagnosisHeadline).not.toContain('你是 ');
    expect(diag.diagnosisHeadline).not.toContain('(Video Fra');
    expect(diag.steeringPrompt).toContain('子任务「Wave 2-3」的');
    expect(diag.steeringPrompt).toContain('请中止该子任务或改用更轻量的分步方案重派');
  });

  it('action_required + IDE 宿主主会话给出切回宿主窗口提示', () => {
    for (const agentType of [
      'antigravity',
      'agy',
      'cursor',
      'windsurf',
      'workbuddy',
      'codebuddy',
    ]) {
      const diag = buildStalledCommandDiagnosis({
        command: 'git status',
        evaluation: cleanEval,
        elapsedMs: 90_000,
        toolName: 'run_command',
        agentType,
        isSubagent: false,
      });
      expect(diag.actionability).toBe('action_required');
      expect(diag.actionHint).toBe('疑似阻塞 · 切回宿主窗口停止该步，再粘纠偏');
    }
  });

  it('action_required + 终端 CLI 宿主给出切终端按 Esc 提示', () => {
    for (const agentType of ['pi', 'claude', 'codex']) {
      const diag = buildStalledCommandDiagnosis({
        command: 'git status',
        evaluation: cleanEval,
        elapsedMs: 90_000,
        toolName: 'bash',
        agentType,
        isSubagent: false,
      });
      expect(diag.actionability).toBe('action_required');
      expect(diag.actionHint).toBe('不会自动恢复 · 切终端按 Esc 中断，再粘纠偏');
    }
  });

  it('action_required + Multica / headless 无头宿主给出协作平台返工提示，并按 probe.blockingKind 渲染精细文案', () => {
    const scriptEval = evaluateCommandSlo('python3 scripts/fedo_prepare.py', CWD);

    const stdinDiag = buildStalledCommandDiagnosis({
      command: 'python3 scripts/fedo_prepare.py',
      evaluation: scriptEval,
      elapsedMs: 75_000,
      toolName: 'bash',
      agentType: 'claude',
      isHeadlessExternalTask: true,
      probe: { verdict: 'waiting_io_or_input', blockingKind: 'stdin_or_tty' },
    });
    expect(stdinDiag.actionHint).toBe('无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑');
    expect(stdinDiag.diagnosisHeadline).toContain('python3 fedo_prepare.py 已运行 1m 15s');
    expect(stdinDiag.diagnosisHeadline).toContain('进程阻塞在终端输入或交互确认（CPU 0%）');

    const synDiag = buildStalledCommandDiagnosis({
      command: 'python3 scripts/fedo_prepare.py',
      evaluation: scriptEval,
      elapsedMs: 75_000,
      agentType: 'headless-runner',
      probe: { verdict: 'waiting_io_or_input', blockingKind: 'network_syn_or_halfclose' },
    });
    expect(synDiag.actionHint).toBe('无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑');
    expect(synDiag.diagnosisHeadline).toContain('网络连接超时或半关闭僵死（CPU 0%）');

    const estDiag = buildStalledCommandDiagnosis({
      command: 'python3 scripts/fedo_prepare.py',
      evaluation: scriptEval,
      elapsedMs: 75_000,
      agentType: 'multica',
      probe: { verdict: 'waiting_io_or_input', blockingKind: 'network_established' },
    });
    expect(estDiag.diagnosisHeadline).toContain('远端接口长时间无响应（连接已建立但零推进）');

    const sleepDiag = buildStalledCommandDiagnosis({
      command: 'python3 scripts/fedo_prepare.py',
      evaluation: scriptEval,
      elapsedMs: 75_000,
      agentType: 'multica',
      probe: { verdict: 'waiting_io_or_input', blockingKind: 'disk_or_sleep' },
    });
    expect(sleepDiag.diagnosisHeadline).toContain('进程持续静默无进展（CPU 0%），疑似死锁或外部无响应');
  });
});

describe('sanitizeWorkerDisplayTitle & extractWorkerRoleTitle', () => {
  it('剥离指派口头禅并清理未闭合左括号与尾部孤立标点', () => {
    expect(
      sanitizeWorkerDisplayTitle(
        '你是 Wave 2-3 (Video Frame Capture & Preview Polish Engineer)...',
        24,
      ),
    ).toBe('Wave 2-3');
    expect(sanitizeWorkerDisplayTitle('Wave 2-3 (Video Fra', 24)).toBe('Wave 2-3');
    expect(sanitizeWorkerDisplayTitle('Wave 2-3 (视频抽帧)', 24)).toBe('Wave 2-3 (视频抽帧)');
    expect(sanitizeWorkerDisplayTitle('请你作为 Wave 1-2 (视频抽帧)', 24)).toBe(
      'Wave 1-2 (视频抽帧)',
    );
    expect(sanitizeWorkerDisplayTitle('你负责：修复卡住诊断:', 24)).toBe('修复卡住诊断');
    expect(sanitizeWorkerDisplayTitle('请负责 模块重构 【', 24)).toBe('模块重构');
    expect(sanitizeWorkerDisplayTitle('任务名 (', 24)).toBe('任务名');
    expect(sanitizeWorkerDisplayTitle('任务名 （', 24)).toBe('任务名');
    expect(sanitizeWorkerDisplayTitle('任务名 [', 24)).toBe('任务名');
    expect(sanitizeWorkerDisplayTitle('任务名 「', 24)).toBe('任务名');
  });

  it('extractWorkerRoleTitle 同步去掉指派前缀与未闭合括号碎片', () => {
    const role = extractWorkerRoleTitle(
      '你是 Wave 2-3 (Video Frame Capture & Preview Polish Engineer)，负责抽帧与预览打磨。',
    );
    expect(role).toBe('Wave 2-3');
    expect(role).not.toContain('你是');
    expect(role).not.toContain('(');
  });
});

describe('work-wave · 并行波次降噪与 stalledActionability 透传', () => {
  const baseDiagnosis: StalledCommandDiagnosis = {
    commandKey: 'npm test',
    tier: 'T3_build_test',
    elapsedMs: 65_000,
    effectiveTimeoutMs: 45_000,
    antiPatterns: [],
    diagnosisHeadline: 'npm test 已运行 1m 5s · 工具会在超时后自动回收',
    steeringPrompt: '请先说明进展',
    actionability: 'wait_for_timeout',
    actionHint: '暂无需介入 · 等待工具超时自动回收，超 2 分钟仍无进展再处理',
  };

  it('并行波次中有其他运行中成员且子任务为 wait_for_timeout 时：不向顶部推送大卡，主波次保持 healthy', () => {
    const orch = makeSession({
      sessionId: 'orch-1',
      liveState: 'thinking',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'orch-1',
        lifecycleState: 'thinking',
        turns: [makeTurn({ isRunning: true, endedAt: undefined })],
      }),
    });
    const waitingChild = makeSession({
      sessionId: 'child-wait',
      parentSessionId: 'orch-1',
      subagentType: '你是 Wave 2-3 (Video Frame Capture & Preview Polish Engineer)',
      liveState: 'stalled',
      lastActivityAt: TS + 5_000,
      stalledDiagnosis: baseDiagnosis,
      projection: makeProjection({
        sessionId: 'child-wait',
        lifecycleState: 'stalled',
        turns: [makeTurn({ isRunning: true, endedAt: undefined })],
      }),
    });

    const wave = buildWorkspaceSummaries([orch, waitingChild], { nowMs: TS + 70_000 })[0]!
      .waves[0]!;
    const childRow = wave.workers.find((w) => w.sessionId === 'child-wait');
    expect(childRow?.stalledActionability).toBe('wait_for_timeout');
    expect(wave.activeGuardrail).toBeUndefined();
    expect(wave.activeAlertBanner).toBeUndefined();
    expect(wave.health).toBe('healthy');
  });

  it('独立会话或波次只剩唯一一路 wait_for_timeout 时：降级为 amber + watch，不弹红框或横幅', () => {
    const solo = makeSession({
      sessionId: 'solo-wait',
      liveState: 'stalled',
      lastActivityAt: TS + 5_000,
      stalledDiagnosis: baseDiagnosis,
      projection: makeProjection({
        sessionId: 'solo-wait',
        lifecycleState: 'stalled',
        turns: [makeTurn({ isRunning: true, endedAt: undefined })],
      }),
    });

    const wave = buildWorkspaceSummaries([solo], { nowMs: TS + 70_000 })[0]!.waves[0]!;
    expect(wave.workers[0]?.stalledActionability).toBe('wait_for_timeout');
    expect(wave.activeGuardrail?.code).toBe('stalled');
    expect(wave.activeGuardrail?.severity).toBe('amber');
    expect(wave.activeGuardrail?.proactiveBanner).toBe(false);
    expect(wave.activeGuardrail?.actionHint).toBe(baseDiagnosis.actionHint);
    expect(wave.activeAlertBanner).toBeUndefined();
    expect(wave.health).toBe('watch');
  });

  it('子任务 action_required 真死挂时：保持 red + proactiveBanner + actionHint 且子任务名清理干净', () => {
    const orch = makeSession({
      sessionId: 'orch-2',
      liveState: 'thinking',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'orch-2',
        lifecycleState: 'thinking',
        turns: [makeTurn({ isRunning: true, endedAt: undefined })],
      }),
    });
    const stuckChild = makeSession({
      sessionId: 'child-stuck',
      parentSessionId: 'orch-2',
      subagentType: '你是 Wave 2-3 (Video Frame Capture & Preview Polish Engineer)',
      liveState: 'stalled',
      lastActivityAt: TS + 5_000,
      stalledDiagnosis: {
        ...baseDiagnosis,
        actionability: 'action_required',
        actionHint: '子任务疑似死挂 · 复制止损指令发给主控中止或重派',
        diagnosisHeadline: 'npm test 已运行 3m · 进程静默挂起（CPU 0%）',
      },
      projection: makeProjection({
        sessionId: 'child-stuck',
        lifecycleState: 'stalled',
        turns: [makeTurn({ isRunning: true, endedAt: undefined })],
      }),
    });

    const wave = buildWorkspaceSummaries([orch, stuckChild], { nowMs: TS + 185_000 })[0]!
      .waves[0]!;
    const childRow = wave.workers.find((w) => w.sessionId === 'child-stuck');
    expect(childRow?.stalledActionability).toBe('action_required');
    expect(wave.activeGuardrail?.severity).toBe('red');
    expect(wave.activeGuardrail?.proactiveBanner).toBe(true);
    expect(wave.activeGuardrail?.actionHint).toBe(
      '子任务疑似死挂 · 复制止损指令发给主控中止或重派',
    );
    expect(wave.activeGuardrail?.reason).toContain('子任务「Wave 2-3」');
    expect(wave.activeGuardrail?.reason).not.toContain('你是 ');
    expect(wave.activeGuardrail?.reason).not.toContain('(Video Fra');
    expect(wave.health).toBe('alert');
  });

  it('无 stalledDiagnosis 且无明确报错的静默子任务在有运行兄弟时降级为 amber', () => {
    const orch = makeSession({
      sessionId: 'orch-3',
      liveState: 'thinking',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'orch-3',
        lifecycleState: 'thinking',
        turns: [makeTurn({ isRunning: true, endedAt: undefined })],
      }),
    });
    const slowChild = makeSession({
      sessionId: 'child-slow',
      parentSessionId: 'orch-3',
      subagentType: '你是 Wave 2-3 (Video Frame Capture & Preview Polish Engineer)',
      liveState: 'stalled',
      lastActivityAt: TS + 5_000,
      projection: makeProjection({
        sessionId: 'child-slow',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            isRunning: true,
            endedAt: undefined,
            currentStepLabel: '正在运行 npm test',
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([orch, slowChild], { nowMs: TS + 95_000 })[0]!
      .waves[0]!;
    expect(wave.activeGuardrail?.code).toBe('stalled');
    expect(wave.activeGuardrail?.severity).toBe('amber');
    expect(wave.activeGuardrail?.proactiveBanner).toBe(false);
    expect(wave.activeGuardrail?.reason).toContain('子任务「Wave 2-3」');
    expect(wave.activeAlertBanner).toBeUndefined();
    expect(wave.health).toBe('watch');
  });
});

describe('LiveDaemon · evaluateCommandStall 两档分流与通知抑制', () => {
  function commandEvents(
    sessionId: string,
    agentType: string,
    tool: string,
    command: string,
    parentSessionId?: string,
  ): FactEvent[] {
    return [
      {
        kind: 'session_meta',
        id: `${sessionId}-m1`,
        parentId: null,
        ts: TS,
        sessionId,
        cwd: CWD,
        agentType,
        ...(parentSessionId === undefined ? {} : { parentSession: parentSessionId }),
      },
      {
        kind: 'user_prompt',
        id: `${sessionId}-u1`,
        parentId: `${sessionId}-m1`,
        ts: TS + 100,
        text: '运行检查',
      },
      {
        kind: 'action_started',
        id: `${sessionId}-a1`,
        parentId: `${sessionId}-u1`,
        ts: TS + 200,
        callId: `call-${sessionId}`,
        tool,
        category: 'verify',
        command,
      },
    ];
  }

  it('bounded timeout 工具进入 wait_for_timeout 时跳过 notifySessionStalled 并记录 trace actionability', async () => {
    let now = TS;
    const trace = new RecordingTrace();
    const probePort: ProcessProbePort = {
      probeCommand: async () => ({ verdict: 'active_build_tree' }),
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: probePort,
      traceRecorder: trace,
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const notifySpy = vi.spyOn(
      daemon as unknown as { notifySessionStalled: (r: unknown, s: string) => void },
      'notifySessionStalled',
    );

    daemon.handleBatch({
      sessionId: 'agy-wait-sub',
      agentType: 'antigravity',
      cwd: CWD,
      events: commandEvents(
        'agy-wait-sub',
        'antigravity',
        'mcp_agy-fast_fast_run_checks',
        'npm run typecheck',
        'agy-orch',
      ),
    });

    // 超过 effectiveTimeoutMs * 3 以绕过早期放行，直接进入诊断构建并落盘 wait_for_timeout
    now = TS + 1_300_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-wait-sub');
    expect(snap?.liveState).toBe('stalled');
    expect(snap?.stalledDiagnosis?.actionability).toBe('wait_for_timeout');
    expect(notifySpy).not.toHaveBeenCalled();

    const triggered = trace.entries.find((e) => e.event === 'stalled_triggered');
    expect(triggered?.data).toMatchObject({
      sessionId: 'agy-wait-sub',
      actionability: 'wait_for_timeout',
    });
  });

  it('真死挂 action_required 时传入宿主与子任务标记并正常触发 notifySessionStalled', async () => {
    let now = TS;
    const trace = new RecordingTrace();
    const probePort: ProcessProbePort = {
      probeCommand: async () => ({ verdict: 'waiting_io_or_input' }),
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: probePort,
      traceRecorder: trace,
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const notifySpy = vi.spyOn(
      daemon as unknown as { notifySessionStalled: (r: unknown, s: string) => void },
      'notifySessionStalled',
    );

    daemon.handleBatch({
      sessionId: 'agy-stuck-sub',
      agentType: 'antigravity',
      cwd: CWD,
      events: commandEvents(
        'agy-stuck-sub',
        'antigravity',
        'run_command',
        'git status',
        'agy-orch',
      ),
    });

    now = TS + 60_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-stuck-sub');
    expect(snap?.liveState).toBe('stalled');
    expect(snap?.stalledDiagnosis?.actionability).toBe('action_required');
    expect(snap?.stalledDiagnosis?.actionHint).toBe(
      '子任务疑似死挂 · 复制止损指令发给主控中止或重派',
    );
    expect(notifySpy).toHaveBeenCalledTimes(1);

    const triggered = trace.entries.find((e) => e.event === 'stalled_triggered');
    expect(triggered?.data).toMatchObject({
      sessionId: 'agy-stuck-sub',
      actionability: 'action_required',
    });
  });

  it('workbuddy 宿主使用 exec_command 卡住时走 command-slo 与图形宿主提示', async () => {
    let now = TS;
    const trace = new RecordingTrace();
    const probePort: ProcessProbePort = {
      probeCommand: async () => ({ verdict: 'waiting_io_or_input' }),
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: probePort,
      traceRecorder: trace,
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch({
      sessionId: 'wb-exec-1',
      agentType: 'workbuddy',
      cwd: CWD,
      events: commandEvents('wb-exec-1', 'workbuddy', 'exec_command', 'git status'),
    });

    now = TS + 60_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'wb-exec-1');
    expect(snap?.liveState).toBe('stalled');
    expect(snap?.stalledDiagnosis?.commandKey).toBe('git status');
    expect(snap?.stalledDiagnosis?.actionability).toBe('action_required');
    expect(snap?.stalledDiagnosis?.actionHint).toBe(
      '疑似阻塞 · 切回宿主窗口停止该步，再粘纠偏',
    );
  });
});
