import { describe, expect, it } from 'vitest';

import {
  buildStalledCommandDiagnosis,
  computeBaselineReliability,
  evaluateCommandLivenessSeverity,
  evaluateCommandSlo,
  isValidCommandBaselineKey,
  makeScopedCommandBaselineKey,
  normalizeCommandCwdKey,
  normalizeCommandProjectKey,
} from '../../src/domain/command-slo.js';
import type {
  CommandBaselineStats,
  Episode,
  SessionProjection,
  SessionSummary,
  StalledCommandDiagnosis,
  TurnProjection,
} from '../../src/domain/types.js';
import {
  buildWorkspaceSummaries,
  type WorkWaveSessionInput,
} from '../../src/domain/work-wave.js';

const TS = 1_736_000_000_000;
const CWD_A = '/Users/dev/project-alpha';
const CWD_B = '/Users/dev/project-beta';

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
    userPrompt: '运行脚本检查',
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
    summary: '运行脚本检查',
    touchedFiles: [],
  };
  return {
    sessionId,
    cwd: CWD_A,
    agentType: 'antigravity',
    lifecycleState: 'executing_tool',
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
  return {
    sessionId,
    agentType: 'antigravity',
    cwd: CWD_A,
    projectName: 'project-alpha',
    isActive: true,
    liveState: 'executing_tool',
    lastActivityAt: TS + 5_000,
    headline: '',
    projection: makeProjection({ sessionId, ...overrides.projection }),
    ...overrides,
  };
}

describe('Invariant 1: subcommand-aware script & build-tool bucketing', () => {
  it('splits direct and interpreter script subcommands and promotes heavy actions to T3_build_test', () => {
    const status = evaluateCommandSlo('./plugin-cli.mjs status', CWD_A);
    expect(status.commandKey).toBe('script:plugin-cli.mjs:status');
    expect(status.tier).toBe('T2_script_net');
    expect(isValidCommandBaselineKey(status.commandKey)).toBe(true);

    const build = evaluateCommandSlo('/opt/tools/plugin-cli.mjs build --release', CWD_A);
    expect(build.commandKey).toBe('script:plugin-cli.mjs:build');
    expect(build.tier).toBe('T3_build_test');
    expect(isValidCommandBaselineKey(build.commandKey)).toBe(true);

    const verifyFull = evaluateCommandSlo('node scripts/verify.mjs --full', CWD_A);
    expect(verifyFull.commandKey).toBe('script:verify.mjs:--full');
    expect(verifyFull.tier).toBe('T2_script_net');
    expect(isValidCommandBaselineKey(verifyFull.commandKey)).toBe(true);

    const verifyFlag = evaluateCommandSlo('node scripts/tool.mjs --verify', CWD_A);
    expect(verifyFlag.commandKey).toBe('script:tool.mjs:--verify');
    expect(verifyFlag.tier).toBe('T3_build_test');

    const help = evaluateCommandSlo('node scripts/plugin-cli.mjs --help', CWD_A);
    expect(help.commandKey).toBe('script:plugin-cli.mjs:--help');
    expect(help.tier).toBe('T0_instant');

    const watch = evaluateCommandSlo('./plugin-cli.mjs --watch', CWD_A);
    expect(watch.commandKey).toBe('script:plugin-cli.mjs:--watch');
    expect(watch.tier).toBe('T4_daemon_wait');
    expect(watch.exempt).toBe(true);
  });

  it('exempts long-polling / wait scripts as T4_daemon_wait even after positional args', () => {
    const flowWait = evaluateCommandSlo(
      'python3 .pi/skills/ai-sdlc-flow/scripts/flow_read.py TRA-2165 --new --wait 8 --done /tmp/exitfile',
      CWD_A,
    );
    expect(flowWait.commandKey).toBe('script:flow_read.py:--wait');
    expect(flowWait.tier).toBe('T4_daemon_wait');
    expect(flowWait.exempt).toBe(true);
    expect(isValidCommandBaselineKey(flowWait.commandKey)).toBe(true);

    const flowWaitEq = evaluateCommandSlo(
      'python3 flow_read.py TRA-2165 --new --wait=8',
      CWD_A,
    );
    expect(flowWaitEq.commandKey).toBe('script:flow_read.py:--wait');
    expect(flowWaitEq.tier).toBe('T4_daemon_wait');
    expect(flowWaitEq.exempt).toBe(true);

    const flowUntil = evaluateCommandSlo(
      './flow_read.py TRA-2165 --until "test -f /tmp/done"',
      CWD_A,
    );
    expect(flowUntil.commandKey).toBe('script:flow_read.py:--until');
    expect(flowUntil.tier).toBe('T4_daemon_wait');
    expect(flowUntil.exempt).toBe(true);

    const pollScript = evaluateCommandSlo('node scripts/check.mjs job-42 --poll 30', CWD_A);
    expect(pollScript.commandKey).toBe('script:check.mjs:--poll');
    expect(pollScript.tier).toBe('T4_daemon_wait');
    expect(pollScript.exempt).toBe(true);

    const followScript = evaluateCommandSlo('python3 scripts/logs.py app --follow', CWD_A);
    expect(followScript.commandKey).toBe('script:logs.py:--follow');
    expect(followScript.tier).toBe('T4_daemon_wait');
    expect(followScript.exempt).toBe(true);

    const uvWait = evaluateCommandSlo('uv run flow_read.py TRA-2165 --new --wait 8', CWD_A);
    expect(uvWait.commandKey).toBe('script:flow_read.py:--wait');
    expect(uvWait.tier).toBe('T4_daemon_wait');
    expect(uvWait.exempt).toBe(true);

    const waitZero = evaluateCommandSlo('python3 flow_read.py TRA-2165 --new --wait 0', CWD_A);
    expect(waitZero.tier).toBe('T2_script_net');
    expect(waitZero.exempt).toBe(false);

    const nonWait = evaluateCommandSlo('python3 flow_read.py TRA-2165 --full', CWD_A);
    expect(nonWait.tier).toBe('T2_script_net');
    expect(nonWait.exempt).toBe(false);

    // Exempt polling script never triggers hard_stuck_red even at 5m zero-CPU sleep
    const severity = evaluateCommandLivenessSeverity({
      slo: flowWait,
      elapsedMs: 300_000,
      probe: {
        matched: true,
        cpuPercent: 0,
        verdict: 'waiting_io_or_input',
        blockingKind: 'disk_or_sleep',
      },
      sensitivity: 'strict_deadlock_only',
    });
    expect(severity).toBe('healthy');
  });

  it('ignores file paths and numeric/hex tokens when extracting script subcommand', () => {
    expect(evaluateCommandSlo('node scripts/parse.mjs data.json', CWD_A).commandKey).toBe(
      'script:parse.mjs',
    );
    expect(evaluateCommandSlo('node scripts/parse.mjs ./foo/bar', CWD_A).commandKey).toBe(
      'script:parse.mjs',
    );
    expect(evaluateCommandSlo('node scripts/parse.mjs 123456', CWD_A).commandKey).toBe(
      'script:parse.mjs',
    );
    expect(evaluateCommandSlo('node scripts/parse.mjs deadbeef', CWD_A).commandKey).toBe(
      'script:parse.mjs',
    );
  });

  it('buckets scoped swift test, mvn test/package, and npm run flags separately while preserving tiers', () => {
    const swiftFiltered = evaluateCommandSlo('swift test --filter FooTests', CWD_A);
    expect(swiftFiltered.commandKey).toBe('swift test:filtered');
    expect(swiftFiltered.tier).toBe('T3_build_test');
    expect(isValidCommandBaselineKey(swiftFiltered.commandKey)).toBe(true);

    const swiftFull = evaluateCommandSlo('swift test', CWD_A);
    expect(swiftFull.commandKey).toBe('swift test');
    expect(swiftFull.tier).toBe('T3_build_test');

    const mvnScoped = evaluateCommandSlo('mvn test -pl core', CWD_A);
    expect(mvnScoped.commandKey).toBe('mvn test:scoped');
    expect(mvnScoped.tier).toBe('T3_build_test');
    expect(isValidCommandBaselineKey(mvnScoped.commandKey)).toBe(true);

    const mvnPkgScoped = evaluateCommandSlo('mvn package --projects app', CWD_A);
    expect(mvnPkgScoped.commandKey).toBe('mvn package:scoped');
    expect(mvnPkgScoped.tier).toBe('T3_build_test');

    const npmAll = evaluateCommandSlo('npm run check -- --all', CWD_A);
    expect(npmAll.commandKey).toBe('npm run check:--all');
    expect(npmAll.tier).toBe('T2_script_net');
    expect(isValidCommandBaselineKey(npmAll.commandKey)).toBe(true);

    const pnpmBuildFilter = evaluateCommandSlo('pnpm run build --filter @pkg/core', CWD_A);
    expect(pnpmBuildFilter.commandKey).toBe('pnpm run build:--filter');
    expect(pnpmBuildFilter.tier).toBe('T3_build_test');
  });
});

describe('Invariant 2 & 3: project-scoped baselines, no family fallback, high-variance silence', () => {
  it('normalizes cwd and project keys cleanly', () => {
    expect(normalizeCommandCwdKey('  C:\\work\\Vigil\\  ')).toBe('C:/work/Vigil');
    expect(normalizeCommandCwdKey('/')).toBe('/');
    expect(normalizeCommandProjectKey('/Users/dev/AgentBuild/')).toBe('agentbuild');
    expect(normalizeCommandProjectKey('AgentBuild')).toBe('agentbuild');
    expect(makeScopedCommandBaselineKey('agentbuild', 'script:plugin-cli.mjs:build')).toBe(
      'agentbuild::script:plugin-cli.mjs:build',
    );
  });

  it('never leaks cross-project, unscoped, or familyKey baselines into exactBaselineP95Ms or timeout', () => {
    const baselines = new Map<string, CommandBaselineStats>([
      ['project-beta::script:plugin-cli.mjs:status', { sampleCount: 25, p50Ms: 3_000, p95Ms: 6_000 }],
      ['script:plugin-cli.mjs:status', { sampleCount: 50, p50Ms: 2_000, p95Ms: 5_000 }],
      ['node:script', { sampleCount: 200, p50Ms: 1_000, p95Ms: 4_000 }],
    ]);

    const sloA = evaluateCommandSlo('./plugin-cli.mjs status', CWD_A, baselines);
    expect(sloA.exactBaselineP95Ms).toBeUndefined();
    expect(sloA.historicalP95Ms).toBeUndefined();
    expect(sloA.effectiveTimeoutMs).toBe(60_000);

    const sloB = evaluateCommandSlo('./plugin-cli.mjs status', CWD_B, baselines);
    expect(sloB.exactBaselineP95Ms).toBe(6_000);
    expect(sloB.historicalP95Ms).toBe(6_000);
  });

  it('suppresses exactBaselineP95Ms and widens effectiveTimeoutMs on high-variance bimodal baselines', () => {
    const bimodal: CommandBaselineStats = {
      sampleCount: 30,
      p50Ms: 800,
      p95Ms: 17_000,
      maxMs: 90_000,
    };
    const reliability = computeBaselineReliability(bimodal);
    expect(reliability.dispersionRatio).toBeGreaterThan(3.5);
    expect(reliability.isReliableForDisplay).toBe(false);

    const baselines = new Map<string, CommandBaselineStats>([
      ['project-alpha::script:plugin-cli.mjs:status', bimodal],
    ]);
    const slo = evaluateCommandSlo('./plugin-cli.mjs status', CWD_A, baselines);
    expect(slo.exactBaselineP95Ms).toBeUndefined();
    expect(slo.effectiveTimeoutMs).toBe(Math.round(90_000 * 1.25));

    // Also verifies low sampleCount (< 12) and extreme maxMs (> 2.2 * p95Ms) are suppressed.
    expect(
      computeBaselineReliability({ sampleCount: 11, p50Ms: 5_000, p95Ms: 8_000 })
        .isReliableForDisplay,
    ).toBe(false);
    expect(
      computeBaselineReliability({ sampleCount: 20, p50Ms: 5_000, p95Ms: 8_000, maxMs: 25_000 })
        .isReliableForDisplay,
    ).toBe(false);
  });
});

describe('Invariant 4: multi-core & active progress immunity (plugin-cli.mjs 468% CPU)', () => {
  it('never escalates multi_core_active, >=125% subtree CPU, >=2 workers, pidChurn, or stdout growth', () => {
    const baselines = new Map<string, CommandBaselineStats>([
      [
        'project-alpha::script:plugin-cli.mjs:build',
        { sampleCount: 20, p50Ms: 12_000, p95Ms: 17_000, maxMs: 25_000 },
      ],
    ]);
    const slo = evaluateCommandSlo('./plugin-cli.mjs build --release', CWD_A, baselines);

    for (const sensitivity of ['strict_deadlock_only', 'balanced'] as const) {
      expect(
        evaluateCommandLivenessSeverity({
          slo,
          elapsedMs: 600_000,
          sensitivity,
          probe: {
            verdict: 'multi_core_active',
            cpuPercent: 468,
            totalSubtreeCpuPercent: 468,
            activeWorkersCount: 5,
            pid: 4242,
          },
        }),
      ).toBe('healthy');

      expect(
        evaluateCommandLivenessSeverity({
          slo,
          elapsedMs: 600_000,
          sensitivity,
          probe: { verdict: 'single_core_high_cpu', cpuPercent: 100, totalSubtreeCpuPercent: 140 },
        }),
      ).toBe('healthy');

      expect(
        evaluateCommandLivenessSeverity({
          slo,
          elapsedMs: 600_000,
          sensitivity,
          probe: { verdict: 'waiting_io_or_input', blockingKind: 'disk_or_sleep', pidChurn: true },
        }),
      ).toBe('healthy');

      expect(
        evaluateCommandLivenessSeverity({
          slo,
          elapsedMs: 600_000,
          sensitivity,
          probe: {
            verdict: 'waiting_io_or_input',
            blockingKind: 'disk_or_sleep',
            stdoutBytesDelta: 128,
          },
        }),
      ).toBe('healthy');
    }

    const diag = buildStalledCommandDiagnosis({
      command: './plugin-cli.mjs build --release',
      evaluation: slo,
      elapsedMs: 99_000,
      probe: {
        verdict: 'multi_core_active',
        cpuPercent: 468,
        totalSubtreeCpuPercent: 468,
        pid: 4242,
      },
    });
    expect(diag.severity).toBe('healthy');
    expect(diag.actionability).toBe('wait_for_timeout');
    expect(diag.pid).toBe(4242);
    expect(diag.projectScopedBaseline).toBe(true);
    expect(diag.diagnosisHeadline).toContain('正在多核并行计算 (CPU 468%)');
    expect(diag.diagnosisHeadline).not.toContain('持续空转');
    expect(diag.actionHint).not.toContain('疑似阻塞');
  });
});

describe('Invariant 5: 4-state liveness ladder & truthful copy', () => {
  it('baseline overrun alone only produces baseline_slow_info (never amber or red)', () => {
    const baselines = new Map<string, CommandBaselineStats>([
      [
        'project-alpha::script:plugin-cli.mjs:status',
        { sampleCount: 20, p50Ms: 10_000, p95Ms: 17_000, maxMs: 25_000 },
      ],
    ]);
    const slo = evaluateCommandSlo('./plugin-cli.mjs status', CWD_A, baselines);
    expect(
      evaluateCommandLivenessSeverity({
        slo,
        elapsedMs: 300_000,
        sensitivity: 'balanced',
      }),
    ).toBe('baseline_slow_info');
  });

  it('respects off sensitivity and detects stopped_or_zombie, stdin_or_tty, network_syn_or_halfclose, and zero-progress coma', () => {
    const slo = evaluateCommandSlo('./plugin-cli.mjs status', CWD_A);

    expect(
      evaluateCommandLivenessSeverity({
        slo,
        elapsedMs: 500_000,
        sensitivity: 'off',
        probe: { verdict: 'waiting_io_or_input', blockingKind: 'stopped_or_zombie' },
      }),
    ).toBe('healthy');

    const zombieDiag = buildStalledCommandDiagnosis({
      command: './plugin-cli.mjs status',
      evaluation: slo,
      elapsedMs: 40_000,
      probe: { verdict: 'waiting_io_or_input', blockingKind: 'stopped_or_zombie', pid: 9001 },
    });
    expect(zombieDiag.severity).toBe('hard_stuck_red');
    expect(zombieDiag.actionability).toBe('action_required');
    expect(zombieDiag.pid).toBe(9001);
    expect(zombieDiag.diagnosisHeadline).toContain('进程处于系统暂停/僵尸态 (SIGSTOP/Z)');
    expect(zombieDiag.actionHint).toBe('进程已挂起 · 切回终端恢复 (fg) 或终止');

    const stdinDiag = buildStalledCommandDiagnosis({
      command: 'python3',
      evaluation: evaluateCommandSlo('python3', CWD_A),
      elapsedMs: 15_000,
      probe: { verdict: 'waiting_io_or_input', cpuPercent: 0 },
    });
    expect(stdinDiag.severity).toBe('hard_stuck_red');
    expect(stdinDiag.diagnosisHeadline).toContain('阻塞在终端输入或交互确认 (CPU 0%)');
    expect(stdinDiag.actionHint).toBe('等待终端输入无法继续 · 切回窗口停止并改用非交互参数');

    expect(
      evaluateCommandLivenessSeverity({
        slo,
        elapsedMs: 30_000,
        probe: { verdict: 'waiting_io_or_input', blockingKind: 'network_syn_or_halfclose' },
      }),
    ).toBe('healthy');
    const synDiag = buildStalledCommandDiagnosis({
      command: './plugin-cli.mjs status',
      evaluation: slo,
      elapsedMs: 46_000,
      probe: { verdict: 'waiting_io_or_input', blockingKind: 'network_syn_or_halfclose' },
    });
    expect(synDiag.severity).toBe('hard_stuck_red');
    expect(synDiag.diagnosisHeadline).toContain('网络连接建立失败或半关闭挂起');
    expect(synDiag.actionHint).toBe('网络连接异常挂起 · 建议切回窗口检查或重跑');

    // Zero-progress disk/sleep coma respects T2 floor (240s)
    expect(
      evaluateCommandLivenessSeverity({
        slo,
        elapsedMs: 200_000,
        probe: {
          verdict: 'waiting_io_or_input',
          blockingKind: 'disk_or_sleep',
          cpuPercent: 0,
          cpuTimeDeltaMs: 0,
          stdoutBytesDelta: 0,
        },
      }),
    ).toBe('healthy');
    const comaDiag = buildStalledCommandDiagnosis({
      command: './plugin-cli.mjs status',
      evaluation: slo,
      elapsedMs: 245_000,
      probe: {
        verdict: 'waiting_io_or_input',
        blockingKind: 'disk_or_sleep',
        cpuPercent: 0,
        cpuTimeDeltaMs: 0,
        stdoutBytesDelta: 0,
      },
    });
    expect(comaDiag.severity).toBe('hard_stuck_red');
    expect(comaDiag.diagnosisHeadline).toContain('进程长时间零 CPU 且无输出推进');
    expect(comaDiag.actionHint).toBe('进程长时间无进展 · 可切回窗口检查或点「正常，别提醒」');
  });

  it('keeps single_core_high_cpu healthy in strict_deadlock_only and emits suspect_amber only in balanced after 4 probes & floor', () => {
    const slo = evaluateCommandSlo('./plugin-cli.mjs status', CWD_A);
    const probe = {
      verdict: 'single_core_high_cpu' as const,
      cpuPercent: 101,
      totalSubtreeCpuPercent: 101,
      stdoutBytesDelta: 0,
      pid: 7777,
    };

    expect(
      evaluateCommandLivenessSeverity({
        slo,
        elapsedMs: 400_000,
        probe,
        sensitivity: 'strict_deadlock_only',
        consecutiveHighCpuStagnantProbes: 6,
      }),
    ).toBe('healthy');

    expect(
      evaluateCommandLivenessSeverity({
        slo,
        elapsedMs: 400_000,
        probe,
        sensitivity: 'balanced',
        consecutiveHighCpuStagnantProbes: 3,
      }),
    ).toBe('healthy');

    expect(
      evaluateCommandLivenessSeverity({
        slo,
        elapsedMs: 200_000,
        probe,
        sensitivity: 'balanced',
        consecutiveHighCpuStagnantProbes: 4,
      }),
    ).toBe('healthy');

    const amberDiag = buildStalledCommandDiagnosis({
      command: './plugin-cli.mjs status',
      evaluation: slo,
      elapsedMs: 310_000,
      probe,
      sensitivity: 'balanced',
      consecutiveHighCpuStagnantProbes: 4,
    });
    expect(amberDiag.severity).toBe('suspect_amber');
    expect(amberDiag.actionability).toBe('wait_for_timeout');
    expect(amberDiag.diagnosisHeadline).toContain('CPU 101% 单核持续高占用，暂无新输出推进');
    expect(amberDiag.actionHint).toBe('单线程满载且无新输出 · 若属正常重计算可点「正常，别提醒」');
    expect(amberDiag.diagnosisHeadline).not.toContain('持续空转');
  });

  it('escalates H1 anti-pattern pinned on a single core >= 45s to hard_stuck_red', () => {
    const findSlo = evaluateCommandSlo('find . -name "*.ts"', CWD_A);
    expect(
      evaluateCommandLivenessSeverity({
        slo: findSlo,
        elapsedMs: 45_000,
        probe: { verdict: 'single_core_high_cpu', cpuPercent: 98, totalSubtreeCpuPercent: 98 },
      }),
    ).toBe('hard_stuck_red');
  });
});

describe('Invariant 6: work-wave.ts guardrail propagation for 4-state severities', () => {
  const baseDiag: StalledCommandDiagnosis = {
    commandKey: 'script:plugin-cli.mjs:status',
    tier: 'T2_script_net',
    elapsedMs: 310_000,
    effectiveTimeoutMs: 60_000,
    antiPatterns: [],
    diagnosisHeadline: 'plugin-cli.mjs 已运行 5m 10s · CPU 101% 单核持续高占用，暂无新输出推进',
    steeringPrompt: '请确认是否正常',
    actionability: 'wait_for_timeout',
    actionHint: '单线程满载且无新输出 · 若属正常重计算可点「正常，别提醒」',
    pid: 5150,
    projectScopedBaseline: false,
  };

  it('suppresses guardrail for healthy and baseline_slow_info diagnoses', () => {
    for (const severity of ['healthy', 'baseline_slow_info'] as const) {
      const session = makeSession({
        sessionId: `sess-${severity}`,
        liveState: 'executing_tool',
        stalledDiagnosis: { ...baseDiag, severity },
      });
      const wave = buildWorkspaceSummaries([session], { nowMs: TS + 320_000 })[0]!.waves[0]!;
      expect(wave.activeGuardrail).toBeUndefined();
      expect(wave.activeAlertBanner).toBeUndefined();
      expect(wave.health).toBe('healthy');
    }
  });

  it('surfaces quiet amber guardrail with commandKey/sessionId/pid while keeping liveState executing_tool', () => {
    const session = makeSession({
      sessionId: 'sess-amber',
      liveState: 'executing_tool',
      stalledDiagnosis: { ...baseDiag, severity: 'suspect_amber' },
    });
    const wave = buildWorkspaceSummaries([session], { nowMs: TS + 320_000 })[0]!.waves[0]!;
    expect(wave.activeGuardrail).toMatchObject({
      code: 'stalled',
      severity: 'amber',
      proactiveBanner: false,
      commandKey: 'script:plugin-cli.mjs:status',
      sessionId: 'sess-amber',
      pid: 5150,
    });
    expect(wave.activeAlertBanner).toBeUndefined();
    expect(wave.health).toBe('watch');
  });

  it('surfaces red guardrail with commandKey/sessionId/pid for hard_stuck_red', () => {
    const session = makeSession({
      sessionId: 'sess-red',
      liveState: 'stalled',
      stalledDiagnosis: {
        ...baseDiag,
        severity: 'hard_stuck_red',
        actionability: 'action_required',
        diagnosisHeadline: 'plugin-cli.mjs 已运行 45s · 阻塞在终端输入或交互确认 (CPU 0%)',
      },
      projection: makeProjection({ sessionId: 'sess-red', lifecycleState: 'stalled' }),
    });
    const wave = buildWorkspaceSummaries([session], { nowMs: TS + 50_000 })[0]!.waves[0]!;
    expect(wave.activeGuardrail).toMatchObject({
      code: 'stalled',
      severity: 'red',
      proactiveBanner: true,
      commandKey: 'script:plugin-cli.mjs:status',
      sessionId: 'sess-red',
      pid: 5150,
    });
    expect(wave.health).toBe('alert');
  });
});
